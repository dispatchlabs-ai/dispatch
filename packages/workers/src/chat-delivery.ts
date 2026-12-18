import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID as root, AssistantEntry, InboxDoc, ToolResultEntry, ToolTask,
  type EntryId, type InboxState, type Storage, type SubmissionId, type TaskId,
  type TaskRecord, type ToolTaskInput, type ToolTaskResult } from "@earendil-works/pi-durable";
import { readDocument } from "@dispatch/backend/central";
import { PostgresStorage, type PostgresConnectionOptions } from "@dispatch/postgres";
import type { GoogleChatInput } from "@dispatch/google-chat";
import type { ReplyDestination } from "@dispatch/runner";
import type { TeamsInput } from "@dispatch/teams";
import type { CloudThreadRecord } from "./cloud-store.js";

type Task = TaskRecord<unknown, unknown, unknown>;
type Wake = { checkId: number; at: number; reason: string; inputs?: SubmissionId[]; sourceInput?: SubmissionId };
type Routing = Pick<TeamsInput, "tenantId" | "serviceUrl" | "conversationType" | "botId">;
type Turn = ReplyDestination & Partial<Routing> & { key: string; replyToId?: string; replyText?: string; continuation?: string };
type Message = { source: string; actor?: string; user: string; destination?: ReplyDestination;
  teams?: Pick<TeamsInput, "appId" | "channelId" | "conversationId" | "user"> & Routing;
  googleChat?: Pick<GoogleChatInput, "project" | "space" | "thread" | "user"> };

function refuse(): never { throw new Error("Cannot verify saved channel work. Reconcile the original route and senders."); }

async function document(db: Storage, kind: string, taskId?: TaskId) {
  const record = await db.findDocument({ kind, scope: taskId ? { kind: "task", taskId } :
    { kind: "conversation", conversationId: root } }, "current", context);
  return record && (await db.document(record.id, "current", context))?.value;
}

// Both adapters retain deliveries[key] in the chat and tasks[key] in the agent
// inbox. A newer input cannot vouch for an earlier one.
export async function checkChatDelivery(options: PostgresConnectionOptions, namespace: string, record: CloudThreadRecord,
  authorized: (input: CloudThreadRecord["input"]) => boolean, base: string, ingress: Task[], chat: string, work?: { tasks: Task[] }) {
  const route = "transport" in record.input ? record.input : refuse();
  const prefix = `${namespace}.${record.transport}-`;
  const inputs = new Map<string, Turn>();
  function checkRoute(value: Partial<Routing>) {
    if (route.transport !== "teams" || value.tenantId !== route.tenantId || value.conversationType !== route.conversationType ||
        !value.botId || value.botId !== route.botId || value.serviceUrl !== route.serviceUrl) refuse();
  }
  for (const task of ingress) {
    const input = task.input as TeamsInput | GoogleChatInput;
    if (input.transport === "teams") checkRoute(input);
  }
  if (work) await PostgresStorage.readSnapshot({ ...options, storeId: chat }, async db => {
    const { tasks } = work;
    const output = await document(db, `${prefix}output`) as { deliveries: Record<string, TaskId>; routing?: Routing } | undefined;
    const inbox = await document(db, InboxDoc.definition.kind) as InboxState | undefined;
    if (tasks.length) {
      const identity = await readDocument(db, `${namespace}.chat`);
      if (identity?.source !== route.transport || identity.id !== `${record.agentId}:1`) refuse();
      const origin = identity.origin as { teams?: TeamsInput; googleChat?: GoogleChatInput } | undefined;
      if (route.transport === "teams") {
        const saved = origin?.teams;
        if (saved?.appId !== route.appId || saved.tenantId !== route.tenantId || saved.channelId !== route.channelId ||
            saved.conversationId !== route.conversationId || saved.conversationType !== route.conversationType) refuse();
      } else {
        const saved = origin?.googleChat;
        if (saved?.project !== route.project || saved.space !== route.space || saved.thread !== route.thread) refuse();
      }
    }
    function destination(value: ReplyDestination & Partial<Routing>, user = value.user) {
      if (value.channel !== record.channelId || value.thread !== record.threadTs || !user || value.user !== user ||
          (value.transport !== undefined && value.transport !== record.transport) || !authorized({ ...route, user })) refuse();
      if (route.transport === "teams") {
        if (value.serviceUrl) checkRoute(value);
        else {
          if (!output?.routing) refuse();
          checkRoute(output.routing);
          checkRoute({ ...output.routing, ...value });
        }
      }
    }
    async function turn(key: string) {
      const cached = inputs.get(key);
      if (cached) return cached;
      const id = output?.deliveries?.[key];
      const task = id && await db.task(id, context);
      if (!task || task.conversationId !== root || task.kind !== `${prefix}turn` || !task.background || task.owner) refuse();
      const value = task.input as Turn;
      if (!key || value.key !== key || value.replyText !== undefined || value.continuation ||
          (route.transport === "teams" && (!value.serviceUrl || !value.replyToId))) refuse();
      destination(value);
      inputs.set(key, value);
      return value;
    }
    function message(entry: { kind?: unknown; data?: unknown }, user?: string) {
      const data = entry.data as Message;
      if (entry.kind !== `${namespace}.message` || data.source !== record.transport || "slack" in data || !data.user ||
          (user !== undefined && data.user !== user) || (data.actor !== undefined && data.actor !== "user")) refuse();
      if (route.transport === "teams") {
        const meta = data.teams;
        if (!meta || meta.appId !== route.appId || meta.channelId !== route.channelId || meta.conversationId !== route.conversationId ||
            meta.user !== data.user || !data.destination || data.googleChat) refuse();
        checkRoute(meta);
        destination(data.destination, data.user);
      } else {
        const meta = data.googleChat;
        if (!meta || meta.project !== route.project || meta.user !== data.user || data.teams) refuse();
        destination({ channel: meta.space, thread: meta.thread, user: meta.user }, data.user);
        if (data.destination) destination(data.destination, data.user);
      }
      return data.user;
    }
    const recipients = new Set<EntryId>();
    async function external(before?: EntryId) {
      let cursor;
      do {
        const page = await db.scanEntries({ conversationId: root, maxEntryId: before }, 64, cursor, context);
        for (const entry of page.items) if (entry.kind === `${namespace}.message`) {
          recipients.add(entry.id);
          return message(entry);
        }
        cursor = page.next;
      } while (cursor);
      refuse();
    }
    const checkedWakes = new Set<SubmissionId>();
    const answers = new Set<EntryId>();
    const pendingTurns = new Set<EntryId>();
    const pendingTimers = new Set<EntryId>();
    const queuedTimers = new Set<EntryId>();
    const channelAnswers = new Set<EntryId>();
    const scheduled = new Map<TaskId, { call: EntryId; input: Wake; placed: { entry: EntryId; id: SubmissionId }[] }>();
    async function wake(task: Task, reply?: Turn) {
      const input = task.input as Wake;
      const { checkId, at, reason } = input;
      if (task.kind !== "dispatch.wait-wake" || task.conversationId !== root || !task.background || task.owner || !checkId) refuse();
      const state = task.state;
      if (state.status === "completing") return;
      const checkpoint = state.status !== "terminal" && state.checkpoint as { phase: string; submissionId?: number; destination?: ReplyDestination };
      if (checkpoint && checkpoint.phase === "wake") {
        if (checkpoint.destination || checkpoint.submissionId) refuse();
        const doc = await document(db, "dispatch.wait-until-pending");
        if (!doc) refuse();
        const pending = doc.pending as { id: number; watcherTaskId: TaskId; at: number; reason: string } | null;
        // A cancelled or superseded watcher can only retire, never fire.
        if (!pending || pending.id !== checkId || pending.watcherTaskId !== task.id) return;
        if (pending.at !== at || pending.reason !== reason) refuse();
        // Runner selects the most recent external message at firing, not the
        // one that scheduled the check, nor necessarily the high-water input.
        await external();
      } else {
        const item = await db.submissionByRequest(root, `dispatch.wait-until:${task.id}:${checkId}`, context);
        if (!item || item.type !== "input" || item.notify?.taskId !== task.id || item.notify.key !== `settled:${checkId}`) refuse();
        const entry = item.entry && (await db.entry(root, item.entry, context))?.entry;
        const draft = entry ?? inbox?.items.find(i => i.id === item.id)?.entry;
        const data = draft?.data as { taskId: number; checkId: number };
        if (draft?.kind !== `${namespace}.wait-until-wake` || data.taskId !== task.id || data.checkId !== checkId ||
            (entry && entry.byTaskId !== task.id)) refuse();
        // Pi mints task, entry and submission IDs in one ordered space. A
        // queued wake may be placed only after another user has steered it.
        const user = await external(item.id as number as EntryId);
        checkedWakes.add(item.id);
        if (item.answer) {
          answers.add(item.answer);
          const key = `wait-until-reply:${task.id}:${checkId}`;
          if (output?.deliveries?.[key] !== undefined) queuedTimers.add(item.answer);
          if (reply) pendingTimers.add(item.answer);
        }
        if (checkpoint) {
          if (checkpoint.phase !== "settle" || checkpoint.submissionId !== item.id || !checkpoint.destination ||
              checkpoint.destination.transport !== route.transport) refuse();
          destination(checkpoint.destination, user);
        } else {
          if (state.status !== "terminal" || state.outcome.status !== "completed" || item.status !== "done") refuse();
          const result = state.outcome.result as { state: string; submissionId: number };
          if (result.state !== "woken" || result.submissionId !== item.id) refuse();
          if (reply) {
            if (reply.key !== `wait-until-reply:${task.id}:${checkId}` || reply.replyToId !== undefined) refuse();
            destination(reply, user);
          }
        }
      }
      // The scheduling tool's own document retires at completion. Its native
      // result keeps the watcher ID even when a steer detached it mid-run.
      if (!scheduled.has(task.id)) {
        const call = await schedulingCall(db, tasks, task.id, checkId, at, reason);
        scheduled.set(task.id, { call, input, placed: [] });
      }
    }
    async function delivery(key: string, effect: Turn, phase?: string) {
      const original = await turn(key);
      if (original.user !== effect.user || original.replyToId !== effect.replyToId) refuse();
      const receipt = await db.submissionByRequest(root, key, context);
      if (receipt?.type === "input" && receipt.answer) {
        answers.add(receipt.answer);
        if (phase === "deliver" || phase === "answer") pendingTurns.add(receipt.answer);
      } else if (phase === "deliver" && receipt?.status !== "unanswered") refuse();
    }
    const handoffs = tasks.filter(task => task.kind === `${namespace}.handoff-worker` && task.conversationId === root);
    if (handoffs.length) {
      const state = await document(db, `${namespace}.handoffs`);
      const jobs = state?.jobs as Record<string, { taskId: TaskId; destination?: ReplyDestination }>;
      for (const task of handoffs) {
        const job = jobs?.[(task.input as { call: string }).call];
        if (job?.taskId !== task.id || !job.destination) refuse();
        destination(job.destination);
      }
    }
    for (const task of tasks) {
      if (task.kind === "dispatch.wait-wake") await wake(task);
      if (!task.kind.startsWith(prefix)) continue;
      if (task.conversationId !== root || task.owner || !task.background) refuse();
      const value = task.input as Turn;
      destination(value);
      if (task.kind === `${prefix}status`) {
        if (!value.key.startsWith("turn:")) refuse();
        await delivery(value.key.slice(5), value);
      } else {
        if (task.kind !== `${prefix}turn` || output?.deliveries?.[value.key] !== task.id) refuse();
        const checkpoint = task.state.status !== "terminal" && task.state.status !== "completing"
          ? task.state.checkpoint as { phase: string; status?: { key: string } } : undefined;
        if (checkpoint?.status && checkpoint.status.key !== `turn:${value.key}`) refuse();
        if (value.replyText === undefined) await delivery(value.key, value, checkpoint?.phase);
        else if (value.key.startsWith("wait-until-reply:")) {
          const watcher = await db.task(Number(value.key.split(":")[1]) as TaskId, context);
          if (!watcher || watcher.state.status !== "terminal") refuse();
          await wake(watcher, value);
        }
      }
    }
    // A retired steer can share an undelivered answer. A check belongs to
    // inputs placed before its tool call but not yet answered at that point.
    // A later steer can share the answer without having scheduled the check.
    for (const status of ["queued", "placed", "done"] as const) {
      if (status === "done" && !answers.size && !scheduled.size && !recipients.size) break;
      let cursor;
      do {
        const page = await db.scanSubmissions({ conversationId: root, status, order: "descending" }, 100, cursor, context);
        for (const item of page.items) {
          if (item.type !== "input") continue;
          const start = item.entry;
          const owners = [...scheduled.values()].filter(({ call }) => start && start < call && (!item.answer || call < item.answer));
          if (item.status === "done" && !owners.length && !answers.has(item.answer) && !recipients.has(item.entry)) continue;
          if (!item.requestId) refuse();
          if (!checkedWakes.has(item.id)) {
            const entry = start ? (await db.entry(root, start, context))?.entry : inbox?.items.find(i => i.id === item.id)?.entry;
            if (!entry) refuse();
            // A timed check can schedule another. Follow its prior receipt
            // backwards; do not assign that chain to the most recent user.
            if (entry.kind === `${namespace}.wait-until-wake` && item.notify) {
              const watcher = await db.task(item.notify.taskId, context);
              if (!watcher || watcher.state.status !== "terminal") refuse();
              await wake(watcher);
              if (!checkedWakes.has(item.id)) refuse();
            } else {
              message(entry, (await turn(item.requestId)).user);
              if (item.answer) channelAnswers.add(item.answer);
              if (start) recipients.delete(start);
            }
          }
          if (start) for (const owner of owners) owner.placed.push({ entry: start, id: item.id });
        }
        cursor = page.next;
      } while (cursor);
    }
    if (recipients.size) refuse();
    // Older writers could queue a timed reply and an ordinary reply for one
    // answer. Even a terminal sibling might already have reached the thread.
    // Do not guess which copy to send. A verified Stop cancels both instead.
    if (!record.needsCancel) for (const answer of channelAnswers) {
      if (pendingTimers.has(answer) || (pendingTurns.has(answer) && queuedTimers.has(answer)))
        throw new Error("Conflicting timed and channel replies. Reconcile both deliveries before resuming.");
    }
    // Pi appends run inputs in placement order, not necessarily admission order.
    // Legacy watchers may lack both fields. Neither can replace the receipts.
    for (const { input, placed } of scheduled.values()) {
      const ids = placed.sort((a, b) => a.entry - b.entry).map(item => item.id);
      if (!ids.length || (input.inputs !== undefined && !isDeepStrictEqual(input.inputs, ids)) ||
          (input.sourceInput !== undefined && (ids.length !== 1 || input.sourceInput !== ids[0]))) refuse();
    }
  });
  if (!inputs.size && !ingress.length && !work?.tasks.length) return;
  // The worker relay is scoped to its assigned endpoint, including any
  // buffered Teams input that can supersede the last delivered context.
  if (!record.needsCancel) for (const input of record.deferredInputs ?? []) {
    if (input.timestamp > record.cancelledThrough && "transport" in input && input.transport === "teams") checkRoute(input);
  }
  if (!inputs.size) return;
  await PostgresStorage.readSnapshot({ ...options, storeId: base }, async db => {
    const inbox = await readDocument(db, `${prefix}inbox`);
    const ids = inbox?.tasks as Record<string, TaskId> | undefined;
    for (const [key, value] of inputs) {
      const id = ids?.[key];
      const task = id && await db.task(id, context);
      if (!task || task.conversationId !== root || task.kind !== `${prefix}incoming` || task.owner || !task.background) refuse();
      const input = task.input as GoogleChatInput | TeamsInput;
      if (input.key !== key || input.user !== value.user || (input.transport === "teams" && input.activityId !== value.replyToId)) refuse();
      if (!authorized(input)) refuse();
      if (input.transport === "teams") checkRoute(input);
    }
  });
}

export async function schedulingCall(db: Storage, tasks: Task[], watcher: TaskId, checkId: number, at: number, reason: string) {
  async function assistant(tool: Task) {
    const call = tool.input as ToolTaskInput;
    if (call.kind !== "model" || !call.assistant || call.assistant >= tool.id || tool.id >= watcher || !tool.owner) refuse();
    const entry = (await db.entry(root, call.assistant, context))?.entry;
    const message = entry?.model?.[0];
    if (!AssistantEntry.is(entry) || entry.byTaskId !== tool.owner || message?.role !== "assistant") refuse();
    const calls = message.content.filter(part => part.type === "toolCall" && part.id === call.callId);
    const part = calls[0];
    if (calls.length !== 1 || part?.type !== "toolCall" || part.name !== "wait_until" ||
        part.arguments.reason !== reason || typeof part.arguments.until !== "string" || Date.parse(part.arguments.until) !== at) refuse();
    return call.assistant;
  }
  for (const tool of tasks) if (tool.kind === ToolTask.definition.name && tool.conversationId === root) {
    const owned = await document(db, "dispatch.owned-wake", tool.id);
    if (owned?.watcherTaskId === watcher && owned.checkId === checkId) return assistant(tool);
  }
  let cursor;
  do {
    const page = await db.scanEntries({ conversationId: root, minEntryId: watcher as number as EntryId }, 64, cursor, context);
    for (const entry of page.items) {
      const output = entry.model?.[0];
      if (!ToolResultEntry.is(entry) || !entry.byTaskId || output?.role !== "toolResult" || output.isError || output.toolName !== "wait_until") continue;
      const details = output.details as { taskId: number; checkId: number; until: string; reason: string } | undefined;
      if (details?.taskId !== watcher) continue;
      const tool = await db.task(entry.byTaskId, context);
      if (!tool || tool.kind !== ToolTask.definition.name || tool.conversationId !== root || tool.state.status !== "terminal" ||
          tool.state.outcome.status !== "completed" || details.checkId !== checkId || details.reason !== reason || Date.parse(details.until) !== at) refuse();
      const call = tool.input as ToolTaskInput;
      const result = tool.state.outcome.result as ToolTaskResult;
      if (call.kind !== "model" || call.callId !== output.toolCallId || result.kind === "nested" || result.entryId !== entry.id) refuse();
      return assistant(tool);
    }
    cursor = page.next;
  } while (cursor);
  refuse();
}
