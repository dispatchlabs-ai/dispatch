import { isDeepStrictEqual } from "node:util";
import { threadKey } from "@dispatch/slack";
import { teamsThreadKey } from "@dispatch/teams";
import { googleThreadKey } from "@dispatch/google-chat";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, GenerationTask, ROOT_CONVERSATION_ID as root, type EntryId, type InboxState,
  type LiveState, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";
import { readDocument } from "@dispatch/backend/central";
import { chatStoreId, PostgresStorage, type PostgresConnectionOptions } from "@dispatch/postgres";
import { savedSelfMessage, type Chat } from "@dispatch/runner";
import { checkChatDelivery, schedulingCall } from "./chat-delivery.js";
import type { CloudThreadRecord } from "./cloud-store.js";

type Input = CloudThreadRecord["input"];
type Destination = { channel: string; thread: string; user: string; key?: string; runtimeWake?: boolean };

type ConfirmReport = (origin: Chat["origin"]) => Promise<boolean>;

type Index = {
  initializing?: string; layout?: number; next?: number; keys: Record<string, string>;
  byId: Record<string, Chat>; open?: Record<string, true>;
};

function refuse(): never {
  throw new Error("Cannot verify saved channel work. Reconcile the original route and senders.");
}

function routeKey(input: Input) {
  if (!("transport" in input)) return threadKey(input.team, input.channel, input.thread);
  return input.transport === "teams" ? teamsThreadKey(input) : googleThreadKey(input);
}

// The index itself can survive an interrupted first open. Only untransferred
// ingress can initialize a missing store. Never reopen a detached chat under
// a newly created index, even if its agent and numeric ID happen to match.
async function checkBinding(options: PostgresConnectionOptions, namespace: string, record: CloudThreadRecord,
  base: string, chatStore: string | undefined, incoming: boolean, unfinished: boolean, confirmReport: ConfirmReport) {
  const id = `${record.agentId}:1`;
  const index = await PostgresStorage.readSnapshot({ ...options, storeId: base }, async db =>
    await readDocument(db, `${namespace}.chats`) as Index | undefined);
  const chat = index?.byId?.[id];
  if (!index || !chat) {
    if (chatStore || index && (index.initializing !== undefined || index.next || Object.keys(index.keys).length || Object.keys(index.byId).length ||
        Object.keys(index.open ?? {}).length)) refuse();
    return;
  }
  if (index.layout !== 2 || index.next !== 1 || Object.keys(index.keys).length !== 1 ||
      Object.keys(index.byId).length !== 1 || index.keys[routeKey(record.input)] !== id ||
      Object.keys(index.open ?? {}).some(k => k !== id || index.open![k] !== true) ||
      chat.id !== id || chat.agent !== record.agentId || chat.conversationId !== root || chat.source !== record.transport ||
      chat.ownerUserId !== undefined || chat.participants !== undefined || !chat.origin || typeof chat.origin !== "object" || Array.isArray(chat.origin) ||
      (unfinished && !index.open?.[id])) refuse();
  const input = record.input;
  if (!("transport" in input)) {
    if (chat.visibility === undefined) {
      // Reports carry arbitrary application metadata. Matching copies alone
      // cannot distinguish a report from a chat with a lost Slack origin.
      if (!await confirmReport(chat.origin)) refuse();
    } else {
      const slack = { teamId: input.team, channelId: input.channel, threadTs: input.thread,
        ...(input.profile && { profile: input.profile }) };
      if (chat.visibility !== (input.direct ? "private" : "shared") || !isDeepStrictEqual(chat.origin, { slack })) refuse();
    }
  } else if (input.transport === "teams") {
    const target = chat.origin.teams as { appId: string; tenantId: string; channelId: string; conversationId: string } | undefined;
    if (target?.appId !== input.appId || target.tenantId !== input.tenantId || target.channelId !== input.channelId ||
        target.conversationId !== input.conversationId) refuse();
  } else {
    const target = chat.origin.googleChat as { project: string; space: string; thread: string } | undefined;
    if (target?.project !== input.project || target.space !== input.space || target.thread !== input.thread) refuse();
  }
  // Only the route's original initialization can explain an absent chat.
  // A later incoming task or a pending Stop alone is not that evidence.
  const initializing = index.initializing === id && index.open?.[id] === true && (incoming || record.needsCancel);
  if (index.initializing !== undefined && !initializing) refuse();
  if (!chatStore) {
    if (!initializing) refuse();
    return;
  }
  await PostgresStorage.readSnapshot({ ...options, storeId: chatStore }, async db => {
    const identity = await readDocument(db, `${namespace}.chat`);
    if (initializing) {
      const conversations = await db.scanConversations({}, 2, undefined, context);
      if (unfinished || conversations.items.some(item => item.id !== root) ||
          (await db.scanTasks({}, 1, undefined, context)).items.length ||
          (await db.scanSubmissions({}, 1, undefined, context)).items.length ||
          (conversations.items.length && (await db.scanEntries({ conversationId: root }, 1, undefined, context)).items.length)) refuse();
      if (!identity) return;
    }
    if (!identity || identity.id !== chat.id || identity.source !== chat.source || identity.ownerUserId !== chat.ownerUserId ||
        identity.visibility !== chat.visibility || !isDeepStrictEqual(identity.origin, chat.origin) ||
        !await db.conversation(root, context)) refuse();
    if (!index.open?.[id]) for (const status of ["queued", "placed"] as const) {
      if ((await db.scanSubmissions({ status }, 1, undefined, context)).items.length) refuse();
    }
  });
}

/** Under the thread lock, after fencing the previous owner and before any
 * startup notification. An acknowledged steer can hide another live input. */
export async function checkChannelWork(
  options: PostgresConnectionOptions, namespace: string, record: CloudThreadRecord,
  authorized: (input: Input) => boolean,
  confirmReport: ConfirmReport,
) {
  const base = `${record.storePrefix}:${record.agentId}`;
  const chat = chatStoreId(base, "1");
  const stores = await PostgresStorage.listStores(options, record.storePrefix);
  if (!stores.length) {
    if (!record.needsCancel && !record.deferredInputs?.length) refuse();
    return;
  }
  if (!stores.includes(base) || stores.some(id => id !== base && id !== chat)) refuse();
  const summary = await PostgresStorage.readBatchSummary(options, stores);
  const ingress = summary.get(base);
  if (!ingress || ingress.submissions.length) refuse();
  const prefix = `${namespace}.${record.transport}-`;
  function checkInput(input: Input) {
    if (!authorized(input)) refuse();
    if ("runtimeWake" in input && input.runtimeWake &&
        (!record.wakeSenders || record.wakeSenders[0] !== input.continuedUser || record.wakeSenders[1] !== input.user)) refuse();
  }
  for (const task of ingress.tasks) {
    if (task.kind !== `${prefix}incoming` || task.conversationId !== root || task.owner || !task.background) refuse();
    checkInput(task.input as Input);
  }
  await checkBinding(options, namespace, record, base, stores.includes(chat) ? chat : undefined,
    ingress.tasks.length > 0, !!summary.get(chat)?.tasks.length, confirmReport);
  const work = summary.get(chat);
  if (!work && stores.includes(chat)) refuse();
  if (record.transport !== "slack")
    return checkChatDelivery(options, namespace, record, authorized, base, ingress.tasks, chat, work);
  if (!work) return;
  const { tasks } = work;
  const liveKeys = new Map<string, Destination>();
  function checkDestination(destination: Destination) {
    if (destination.channel !== record.channelId || destination.thread !== record.threadTs || !destination.user ||
        !authorized({ ...record.input, user: destination.user })) refuse();
  }
  for (const task of tasks) {
    if (task.kind === "dispatch.wait-wake" && task.state.status !== "terminal" && task.state.status !== "completing") {
      const checkpoint = task.state.checkpoint as { destination?: Destination };
      if (checkpoint?.destination) checkDestination(checkpoint.destination);
    }
    if (!task.kind.startsWith(prefix)) continue;
    const input = task.input as Destination;
    if (task.kind === `${prefix}artifact`) {
      if ((task.input as { chat?: string }).chat !== `${record.agentId}:1` || input.channel !== record.channelId ||
          input.thread !== record.threadTs) refuse();
      continue;
    }
    checkDestination(input);
    if (task.kind === `${prefix}turn` && input.key) liveKeys.set(input.key, input);
  }

  // The latest submission alone misses queued and earlier placed input. A
  // placed steer may already have retired its own turn task. Use the original
  // immutable turn, not the inbox slot (which changes meaning at transfer).
  const wakes = new Map<string, string>();
  await PostgresStorage.readSnapshot({ ...options, storeId: chat }, async db => {
    async function read<T>(kind: string) {
      const address = await db.findDocument({ kind, scope: { kind: "conversation", conversationId: root } }, "current", context);
      if (address) return (await db.document(address.id, "current", context))?.value as T;
    }
    const admitted = await read<{ turns?: Record<string, TaskId> }>(`${prefix}admitted`);
    const queue = new Set<SubmissionId>();
    // Pi mints IDs in store order. A run owns each input from its placement
    // entry through the shared answer. A live generation is not an upper bound:
    // its tools, checkpoints and uploads can already have larger IDs.
    const placements: { id: SubmissionId; entry: EntryId; end: number }[] = [];
    async function readPlacements() {
      const live = await read<LiveState>("pi.live");
      let cursor;
      do {
        const page = await db.scanSubmissions({ conversationId: root }, 100, cursor, context);
        for (const item of page.items) {
          if (item.type !== "input" || !item.entry) continue;
          const end = item.status === "done" ? item.answer : item.status === "placed" ? Infinity
            : live?.runFailure?.inputs.includes(item.id) ? live.runFailure.taskId : undefined;
          if (end) placements.push({ id: item.id, entry: item.entry, end });
        }
        cursor = page.next;
      } while (cursor);
      // A queued steer can be admitted earlier but placed later.
      placements.sort((a, b) => a.entry - b.entry);
      const active = placements.filter(item => item.end === Infinity).map(item => item.id);
      if (!isDeepStrictEqual(active, live?.run?.inputs ?? [])) refuse();
    }
    async function inputsAt(point: number, saved?: SubmissionId[]) {
      if (!Number.isSafeInteger(point) || point < 1) refuse();
      if (!placements.length) await readPlacements();
      const ids = placements.filter(item => item.entry < point && point <= item.end).map(item => item.id);
      if (!ids.length || (saved !== undefined && !isDeepStrictEqual(saved, ids))) refuse();
      for (const id of ids) {
        if (!Number.isSafeInteger(id) || id < 1 || id >= point) refuse();
        queue.add(id);
      }
      return ids;
    }
    // Follow the scheduling call even when the watcher is a terminal
    // ancestor. A later steer can share its answer without scheduling it.
    async function fromWait(id: TaskId, issued?: SubmissionId) {
      const watcher = await db.task(id, context);
      if (watcher?.kind !== "dispatch.wait-wake" || watcher.version !== 1 || watcher.conversationId !== root ||
          watcher.owner !== undefined || !watcher.background) refuse();
      const input = watcher.input as { inputs?: SubmissionId[]; sourceInput?: SubmissionId; at: number; reason: string; checkId: number };
      if (!Number.isSafeInteger(input.checkId) || input.checkId < 1 || !Number.isSafeInteger(input.at) ||
          typeof input.reason !== "string") refuse();
      if (issued) {
        if (watcher.abortRequested || watcher.state.status !== "terminal" || watcher.state.outcome.status !== "completed") refuse();
        const outcome = watcher.state.outcome.result as { state?: string; submissionId?: number };
        if (outcome?.state !== "woken" || outcome.submissionId !== issued) refuse();
      }
      // Older writers saved neither field. Derive the whole run from the
      // owned tool or its result and the placement interval, never the last
      // sender. A partial modern receipt cannot use the legacy path.
      if (input.inputs === undefined && input.sourceInput !== undefined) refuse();
      const call = await schedulingCall(db, tasks, id, input.checkId, input.at, input.reason);
      const ids = await inputsAt(call, input.inputs);
      if (input.sourceInput !== undefined && (ids.length !== 1 || input.sourceInput !== ids[0])) refuse();
      return input;
    }
    // The outbox can outlive both the generation and its Slack turn. Recover
    // the generating inputs, not the recipient, the latest run or `after`.
    const owners = (await read<{ owners: Record<string, TaskId> }>(`${prefix}public-responses`))?.owners;
    const history = await read<{ cursor: number; destination?: Destination }>(`${prefix}history`);
    async function response(id: TaskId, entryId?: EntryId, saved?: SubmissionId[]) {
      const generation = await db.task(id, context);
      if (generation?.kind !== GenerationTask.definition.name || generation.conversationId !== root || generation.owner) refuse();
      if (entryId !== undefined) {
        const entry = (await db.entry(root, entryId, context))?.entry;
        if (!AssistantEntry.is(entry) || entry.conversationId !== root || entry.byTaskId !== id) refuse();
      }
      await inputsAt(id, saved);
    }
    async function progress(key: string, entryId?: EntryId, saved?: SubmissionId[]) {
      const write = await db.submissionByRequest(root, key, context);
      if (write?.type !== "write" || write.status !== "done" || (entryId && write.entry !== entryId)) refuse();
      const entry = (await db.entry(root, write.entry, context))?.entry;
      const note = entry?.data as { key?: string; progressInput?: SubmissionId } | undefined;
      if (entry?.kind !== `${namespace}.background-reply` || !entry.byTaskId || key !== `${namespace}.progress:${entry.byTaskId}` ||
          note?.key !== key || !note.progressInput) refuse();
      const ids = await inputsAt(entry.byTaskId, saved);
      if (ids.at(-1) !== note.progressInput) refuse();
    }
    for (const task of tasks) {
      if (task.conversationId !== root) continue;
      if (task.kind === "dispatch.wait-wake") await fromWait(task.id);
      if (!task.kind.startsWith(prefix)) continue;
      const input = task.input as { key: string; entry?: EntryId; generation?: TaskId; inputs?: SubmissionId[]; replyText?: string };
      if (task.kind === `${prefix}public-response`) {
        if (owners?.[input.key] !== task.id) refuse();
        if (input.generation !== undefined) {
          if (input.key !== `response:${input.generation}` || input.generation >= task.id) refuse();
          const checkpoint = task.state.checkpoint as { entry?: EntryId } | undefined;
          if (input.entry && checkpoint?.entry && input.entry !== checkpoint.entry) refuse();
          await response(input.generation, input.entry ?? checkpoint?.entry, input.inputs);
        } else if (input.key.startsWith(`${namespace}.progress:`)) {
          await progress(input.key, input.entry, input.inputs);
        } else {
          // Only run progress captures its origin at enqueue. Do not adopt
          // a response missing its generation under a later live run.
          if (!input.inputs) refuse();
          const ids = await inputsAt(task.id, input.inputs);
          if (!input.key.startsWith(`checkpoint:${ids.at(-1)}:`) &&
              !input.key.startsWith(`progress:run:${ids[0]}:${ids.at(-1)}:`)) refuse();
        }
      } else if (task.kind === `${prefix}artifact`) {
        await inputsAt(task.id, input.inputs);
      } else if (task.kind === `${prefix}turn` && input.replyText === undefined) {
        const turn = await db.submissionByRequest(root, input.key, context);
        if (turn?.type === "input" && turn.status === "done") await inputsAt(turn.answer);
      }
    }

    // A crash can precede outbox creation. Only the uncensused suffix can
    // still produce new replies. A stream already owns its history entry.
    let destination = history?.destination;
    let cursor;
    do {
      const page = await db.scanEntries({ conversationId: root, order: "ascending",
        minEntryId: ((history?.cursor ?? 0) + 1) as EntryId }, 100, cursor, context);
      for (const entry of page.items) {
        const data = entry.data as { source?: string; slack?: Destination; key?: string; progressInput?: SubmissionId } | undefined;
        if (entry.kind === `${namespace}.message` && data?.source === "slack") destination = data.slack;
        const message = entry.model?.[0];
        if (AssistantEntry.is(entry) && message?.role === "assistant" && !["error", "aborted", "pending", "deferred"].includes(message.stopReason)
            && message.content.some(part => part.type === "text" && part.text.trim()) && !owners?.[`response:${entry.byTaskId}`]) {
          if (!destination || !entry.byTaskId) refuse();
          checkDestination(destination);
          await response(entry.byTaskId, entry.id);
        } else if (entry.kind === `${namespace}.background-reply` && data?.progressInput && data.key?.startsWith(`${namespace}.progress:`)
            && !owners?.[data.key]) {
          const author = await db.submission(data.progressInput, context);
          const origin = author?.entry && (await db.entry(root, author.entry, context))?.entry;
          if (origin?.kind === `${namespace}.wait-until-wake` || (origin?.data as { actor?: string })?.actor === "runtime") continue;
          if (!destination) refuse();
          checkDestination(destination);
          await progress(data.key, entry.id);
        }
      }
      cursor = page.next;
    } while (cursor);

    for (const status of ["queued", "placed"] as const) {
      let cursor;
      do {
        const page = await db.scanSubmissions({ status, conversationId: root }, 100, cursor, context);
        for (const item of page.items) if (item.type === "input") queue.add(item.id);
        cursor = page.next;
      } while (cursor);
    }
    for (const id of queue) {
      const item = await db.submission(id, context);
      if (!item || item.type !== "input" || item.conversationId !== root || !item.requestId) refuse();
      if (await savedSelfMessage(db, namespace, `${record.agentId}:1`, item, context)) continue;
      const key = item.requestId;
      const entry = item.entry && (await db.entry(root, item.entry, context))?.entry;
      let kind = entry?.kind, data = entry?.data;
      if (item.status === "queued") {
        const inbox = await read<InboxState>("pi.inbox");
        const matches = inbox?.items.filter(slot => slot.id === item.id);
        if (!matches || matches.length !== 1 || matches[0].mode === "write" || matches[0].onAbort === "keep") refuse();
        kind = matches[0].entry?.kind;
        data = matches[0].entry?.data;
      } else if (!entry || entry.conversationId !== root) refuse();
      if (kind === `${namespace}.wait-until-wake`) {
        const wake = data as { taskId: TaskId; checkId: number; reason: string; until: string };
        if (!wake?.taskId || (entry && entry.byTaskId !== wake.taskId) ||
            key !== `dispatch.wait-until:${wake.taskId}:${wake.checkId}`) refuse();
        const source = await fromWait(wake.taskId, item.id);
        if (source.checkId !== wake.checkId || source.reason !== wake.reason || new Date(source.at).toISOString() !== wake.until) refuse();
        continue;
      }
      const turnId = admitted?.turns?.[key];
      if (!turnId) refuse();
      const turn = await db.task(turnId, context);
      if (!turn || turn.kind !== `${prefix}turn` || turn.conversationId !== root) refuse();
      const input = turn.input as Destination;
      if (input.key !== key) refuse();
      checkDestination(input);
      const author = data as { source?: string; actor?: string; slack?: Destination } | undefined;
      if (kind !== `${namespace}.message` || author?.source !== "slack" || author.slack?.user !== input.user ||
          author.slack.channel !== input.channel || author.slack.thread !== input.thread ||
          author.actor !== (input.runtimeWake ? "runtime" : "user")) refuse();
      liveKeys.set(key, input);
    }
    for (const [key, input] of liveKeys) if (input.runtimeWake) wakes.set(key, input.user);
  });
  if (!wakes.size) return;
  if (wakes.size !== 1 || !record.wakeSenders) refuse();
  const [key, user] = [...wakes][0];
  await PostgresStorage.readSnapshot({ ...options, storeId: base }, async db => {
    // The original ingress task retains both authorities even after placement.
    const inbox = await readDocument(db, `${namespace}.slack-inbox`);
    if (!inbox?.tasks || typeof inbox.tasks !== "object" || Array.isArray(inbox.tasks) || !Object.hasOwn(inbox.tasks, key)) refuse();
    let cursor, found = false;
    do {
      const page = await db.scanTasks({ conversationId: root, kind: `${prefix}incoming`, order: "descending" }, 64, cursor, context);
      for (const task of page.items) {
        const input = task.input as Input;
        if (input.key !== key) continue;
        if (found || !("runtimeWake" in input) || !input.runtimeWake || input.user !== user) refuse();
        checkInput(input);
        found = true;
      }
      cursor = page.next;
    } while (cursor);
    if (!found) refuse();
  });
}
