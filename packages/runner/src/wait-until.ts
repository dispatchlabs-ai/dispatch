import { withCancel, type Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import {
  defineDoc,
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  InboxDoc,
  LiveDoc,
  SubmissionSettled,
  type ConversationId,
  type Cursor,
  type Extension,
  type JsonObject,
  type Storage,
  type SubmissionId,
  type SubmissionRecord,
  type TaskId,
  type TaskRuntime,
  type ToolExecutionResult,
  type Tx,
} from "@earendil-works/pi-durable";
import type { ReplyDestination, ReplySink } from "./replies.js";
import { requestReply, toolOrigin } from "./request-completion.js";

const ISO_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PRESERVED_NOTE =
  "Returned early for new user input. This timed check remains scheduled and will wake this conversation when due unless canceled with cancel_wait, replaced with wait_until, or stopped.";

export const WAIT_WAKE_TASK_KIND = "dispatch.wait-wake";

type WaitInput = { at: number; reason: string };
type WaitResult = { state: "timed_out" | "input_pending"; until: string; reason: string };

type PendingWaitRecord = {
  id: number;
  at: number;
  reason: string;
  watcherTaskId: number;
  foregroundTaskId: number | null;
  signalKey: string | null;
};

type PendingWaitState = {
  nextId: number;
  pending: PendingWaitRecord | null;
};

type WakeInput = {
  // Immutable run inputs at the time the check was scheduled. A later
  // steer can detach the check without taking over the original grant.
  inputs?: number[];
  sourceInput?: SubmissionId;
  checkId: number;
  at: number;
  reason: string;
};

type WakeCheckpoint =
  | { phase: "wake"; seq: number }
  | { phase: "settle"; submissionId: number; destination: ReplyDestination };

type WakeResult =
  | { state: "timed_out" }
  | { state: "woken"; submissionId: number }
  | { state: "canceled" };

type CancelOutcome =
  | { state: "none" }
  | { state: "canceled"; until: string; reason: string; cancelReason?: string };

// Legacy task-scoped doc kept so any in-flight pre-upgrade wait_until call recovers cleanly.
const OwnedWait = defineDoc<{ task: number | null }>({
  kind: "dispatch.owned-wait",
  version: 1,
  scope: "task",
  initial: () => ({ task: null }),
  checkpointWhen: () => false,
});

const OwnedWake = defineDoc<{ checkId: number | null; watcherTaskId: number | null; detached: boolean }>({
  kind: "dispatch.owned-wake",
  version: 1,
  scope: "task",
  initial: () => ({ checkId: null, watcherTaskId: null, detached: false }),
  checkpointWhen: () => false,
});

const OwnedCancel = defineDoc<{ outcome: CancelOutcome | null }>({
  kind: "dispatch.owned-cancel",
  version: 1,
  scope: "task",
  initial: () => ({ outcome: null }),
  checkpointWhen: () => false,
});

const PendingWaitDoc = defineDoc<PendingWaitState>({
  kind: "dispatch.wait-until-pending",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ nextId: 1, pending: null }),
  checkpointWhen: () => false,
});

const WaitControlSignal = defineSignal({
  name: "dispatch.wait-control",
  version: 1,
  schema: Type.Object({ action: Type.Literal("cancel") }),
});

const completed = <T>(result: T) => ({ status: "terminal", outcome: { status: "completed", result } } as const);

function sleepCheck(pending: PendingWaitRecord, checkId: number, seq: number, until: number) {
  const nextSeq = seq + 1;
  const key = `control:${checkId}:${nextSeq}`;
  pending.signalKey = key;
  return {
    status: "sleeping" as const,
    until,
    signals: [WaitControlSignal.key(key)],
    checkpoint: { phase: "wake" as const, seq: nextSeq },
  };
}

function waitToolOutput(
  state: "timed_out" | "input_pending" | "canceled",
  until: string,
  reason: string,
  taskId: number,
  checkId: number,
): ToolExecutionResult {
  const result: JsonObject =
    state === "input_pending"
      ? { state, until, reason, preserved: true, note: PRESERVED_NOTE }
      : { state, until, reason };
  return {
    output: [{ type: "text", text: JSON.stringify(result) }],
    details: { ...result, taskId, checkId },
  };
}

function wakePrompt(untilIso: string, reason: string): string {
  return [
    `Scheduled timed check is now due (scheduled for ${untilIso}).`,
    `Reason: ${reason}`,
    `This is an automatic durable wake-up for the previously scheduled check in this conversation, not a new user request or additional authorization.`,
    `Check the stated outcome and report the result. The timer proves only that time passed. Finish when the outcome is established. Repeat only for requested monitoring or a specific expected change.`,
  ].join("\n");
}

async function resolveExternalDestination(
  tx: Tx,
  conversationId: ConversationId,
  namespace: string,
): Promise<ReplyDestination | undefined> {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId, order: "descending" }, 100, cursor);
    for (const entry of page.items) {
      if (entry.kind !== `${namespace}.message`) continue;
      const data = entry.data as {
        source?: string;
        destination?: ReplyDestination;
        slack?: ReplyDestination;
        googleChat?: { space: string; thread: string; user: string };
      } | undefined;
      // Slack syncs completed AssistantEntry records natively via history sync;
      // invoking replySink for Slack would double-post.
      if (data?.source === "slack" || data?.slack || data?.destination?.transport === "slack") {
        return undefined;
      }
      if (data?.destination) return data.destination;
      if (data?.googleChat) {
        return {
          channel: data.googleChat.space,
          thread: data.googleChat.thread,
          user: data.googleChat.user,
          transport: "google-chat",
        };
      }
      return undefined;
    }
    cursor = page.next;
  } while (cursor);
  return undefined;
}

// Legacy tasks retained in the extension registry so in-flight pre-upgrade waits finish without blocking.
const Timer = defineTask<{ at: number }, { phase: "sleep" } | { phase: "done" }, null>({
  name: "dispatch.wait-timer",
  version: 1,
  initial: () => ({ phase: "sleep" }),
  phases: {
    async sleep(task, runtime, ctx) {
      await runtime.sleepUntil(task.input.at, { phase: "done" }, ctx);
    },
    async done(_task, runtime, ctx) {
      await runtime.commit(() => completed(null), ctx);
    },
  },
  async abort(_task, runtime, ctx) {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
  },
});

const Wait = defineTask<WaitInput, { phase: "wait" }, WaitResult>({
  name: "dispatch.wait-until",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    async wait(task, runtime, ctx) {
      let timer!: TaskId<null>;
      await runtime.commit(async tx => {
        const owned = await tx.doc(OwnedWait, runtime.taskId);
        if (owned.task === null) {
          owned.task = await tx.createTask(
            Timer,
            { at: task.input.at },
            { ownership: { kind: "task", taskId: runtime.taskId } },
          );
        }
        timer = owned.task as TaskId<null>;
        return undefined;
      }, ctx);
      const inbox = await runtime.watchDoc(InboxDoc, runtime.conversationId, ctx);
      if (!inbox) throw new Error("The waiting conversation has no native inbox.");
      let signalInput!: () => void;
      const input = new Promise<"input_pending">(resolve => {
        signalInput = () => resolve("input_pending");
      });
      const inspectInput = () => {
        if (inbox.value.items.some(item => item.mode === "steer")) signalInput();
      };
      inbox.start(async () => {
        inspectInput();
      });
      inspectInput();
      let state: WaitResult["state"];
      try {
        state = await Promise.race([
          input,
          runtime.waitForTask(timer, ctx).then(receipt => {
            if (receipt.state.outcome.status !== "completed") throw new Error("The durable timer did not complete.");
            return "timed_out" as const;
          }),
          inbox.closed.then(() => {
            ctx.abortSignal?.throwIfAborted();
            throw new Error("The native inbox closed during a durable wait.");
          }),
        ]);
        if ((await runtime.snapshot(InboxDoc, runtime.conversationId, ctx))?.items.some(item => item.mode === "steer")) {
          state = "input_pending";
        }
        if (state === "input_pending") await runtime.abortOwned(timer, ctx);
      } finally {
        await inbox.stop();
      }
      await runtime.commit(
        () =>
          completed({
            state,
            until: new Date(task.input.at).toISOString(),
            reason: task.input.reason,
          }),
        ctx,
      );
    },
  },
  async abort(_task, runtime, ctx) {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
  },
});

type WaitUntilBindings = {
  namespace?: string;
  replySink?: ReplySink;
  receipts?: () => Pick<Storage, "scanSubmissions">;
};

// Pi settles every input that contributed to the same answer together. The
// original channel turn owns that answer, even if its delivery already ended.
// A newer reply in the same thread with a different answer is not a match.
async function sharedChannelAnswer(
  db: Pick<Storage, "scanSubmissions">,
  receipt: Extract<SubmissionRecord, { type: "input"; status: "done" }>,
  transport: string,
  namespace: string,
  runtime: Pick<TaskRuntime<unknown, unknown, unknown, object>, "entry">,
  ctx: Context,
) {
  let cursor: Cursor | undefined;
  do {
    const page = await db.scanSubmissions({ conversationId: receipt.conversationId, status: "done", order: "descending" }, 100, cursor, ctx);
    for (const item of page.items) {
      if (item.type !== "input" || item.status !== "done" || item.id === receipt.id || item.answer !== receipt.answer) continue;
      const entry = await runtime.entry(item.entry, ctx);
      if (entry?.kind === `${namespace}.message` && (entry.data as { source?: string })?.source === transport) return true;
    }
    cursor = page.next;
  } while (cursor);
  return false;
}

/** Recover the answer behind an indexed timed delivery after its watcher retired.
 * A channel input can already own the answer before its send task exists. */
export async function savedTimedReply(
  db: Pick<Storage, "submissionByRequest" | "task" | "scanSubmissions">,
  namespace: string,
  runtime: Pick<TaskRuntime<unknown, unknown, unknown, object>, "entry" | "conversationId">,
  key: string, transport: string, ctx: Context,
) {
  const match = /^wait-until-reply:([1-9]\d*):([1-9]\d*)$/.exec(key);
  if (!match) return;
  const { conversationId } = runtime;
  const id = Number(match[1]) as TaskId, checkId = Number(match[2]);
  const item = await db.submissionByRequest(conversationId, `dispatch.wait-until:${id}:${checkId}`, ctx);
  if (item?.type !== "input" || item.status !== "done" || item.notify?.taskId !== id || item.notify.key !== `settled:${checkId}`) return;
  const task = await db.task(id, ctx);
  if (task?.kind !== WAIT_WAKE_TASK_KIND || task.conversationId !== conversationId || !task.background || task.owner ||
      (task.input as WakeInput)?.checkId !== checkId || task.state.status !== "terminal" || task.state.outcome.status !== "completed") return;
  const result = task.state.outcome.result as WakeResult;
  const entry = await runtime.entry(item.entry, ctx);
  const wake = entry?.data as { taskId: number; checkId: number } | undefined;
  if (result?.state !== "woken" || result.submissionId !== item.id || entry?.kind !== `${namespace}.wait-until-wake` ||
      entry.byTaskId !== id || wake?.taskId !== id || wake.checkId !== checkId) return;
  return { answer: item.answer, shared: await sharedChannelAnswer(db, item, transport, namespace, runtime, ctx) };
}

const WAIT_UNTIL_MARKER = Symbol("dispatch.wait-until-extension");

function buildWaitUntil(bindings: WaitUntilBindings = {}): Extension {
  const namespace = bindings.namespace ?? "dispatch";
  const replySink = bindings.replySink;

  const ScheduledWake = defineTask<WakeInput, WakeCheckpoint, WakeResult>({
    name: WAIT_WAKE_TASK_KIND,
    version: 1,
    initial: () => ({ phase: "wake", seq: 0 }),
    phases: {
      async wake(task, runtime, ctx) {
        const conversation = await runtime.conversation(runtime.conversationId, ctx);
        if (!conversation) throw new Error("The waiting conversation disappeared.");
        await runtime.commit(async tx => {
          const doc = await tx.doc(PendingWaitDoc, runtime.conversationId);
          if (!doc.pending || doc.pending.id !== task.input.checkId || doc.pending.watcherTaskId !== runtime.taskId) {
            return completed<WakeResult>({ state: "canceled" });
          }
          if (runtime.now() < task.input.at) {
            return sleepCheck(doc.pending, task.input.checkId, task.state.checkpoint.seq, task.input.at);
          }
          const live = await tx.doc(LiveDoc, runtime.conversationId);
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          const hasSteer = inbox.items.some(item => item.mode === "steer");

          if (doc.pending.foregroundTaskId !== null) {
            const fg = await tx.task(doc.pending.foregroundTaskId as TaskId);
            if (fg?.abortRequested || (fg?.state.status === "terminal" && fg.state.outcome.status === "aborted")) {
              doc.pending = null;
              return completed<WakeResult>({ state: "canceled" });
            }
            if (fg !== undefined && fg.state.status !== "terminal") {
              if (hasSteer) {
                // Steering is already queued; let the foreground wait_until tool detach and process it first.
                return sleepCheck(doc.pending, task.input.checkId, task.state.checkpoint.seq, runtime.now() + 250);
              }
              doc.pending = null;
              return completed<WakeResult>({ state: "timed_out" });
            }
            doc.pending.foregroundTaskId = null;
          }

          if (live.run !== undefined) {
            const runTask = await tx.task(live.run.taskId);
            if (runTask !== undefined && runTask.state.status !== "terminal") {
              doc.pending.signalKey = null;
              return {
                status: "waiting",
                on: [live.run.taskId],
                policy: "allSettled",
                checkpoint: { phase: "wake", seq: task.state.checkpoint.seq },
              };
            }
          }

          const destination = replySink ? await resolveExternalDestination(tx, runtime.conversationId, namespace) : undefined;
          const settledKey = `settled:${task.input.checkId}`;
          const untilIso = new Date(task.input.at).toISOString();
          const submissionId = await conversation.admit(tx, {
            type: "input",
            requestId: `dispatch.wait-until:${runtime.taskId}:${task.input.checkId}`,
            whenBusy: "followUp",
            content: wakePrompt(untilIso, task.input.reason),
            entry: {
              kind: `${namespace}.wait-until-wake`,
              data: { checkId: task.input.checkId, until: untilIso, reason: task.input.reason, taskId: runtime.taskId },
            },
            ...(destination ? { notify: { taskId: runtime.taskId, key: settledKey } } : {}),
          });
          doc.pending = null;
          if (destination) {
            return {
              status: "sleeping",
              signals: [SubmissionSettled.key(settledKey)],
              checkpoint: { phase: "settle", submissionId, destination },
            };
          }
          return completed<WakeResult>({ state: "woken", submissionId });
        }, ctx);
      },
      async settle(task, runtime, ctx) {
        const { submissionId, destination } = task.state.checkpoint;
        const signal = await runtime.readSignal(SubmissionSettled, `settled:${task.input.checkId}`, ctx);
        let text = "";
        if (signal?.kind === "value" && signal.value.type === "input" && signal.value.status === "done") {
          const { transport } = destination;
          const receipt = signal.value;
          if (receipt.id !== submissionId || receipt.conversationId !== runtime.conversationId) throw new Error("Unexpected timed check receipt.");
          const shared = transport && ["teams", "google-chat", "imsg"].includes(transport) && bindings.receipts &&
            await sharedChannelAnswer(bindings.receipts(), receipt, transport, namespace, runtime, ctx);
          if (!shared) text = await requestReply(runtime, receipt, ctx);
        }
        await runtime.commit(async tx => {
          if (replySink && text.trim()) {
            await replySink(tx, runtime.conversationId, destination, text, `wait-until-reply:${runtime.taskId}:${task.input.checkId}`);
          }
          return completed<WakeResult>({ state: "woken", submissionId });
        }, ctx);
      },
    },
    async abort(task, runtime, ctx) {
      await runtime.commit(async tx => {
        const doc = await tx.doc(PendingWaitDoc, runtime.conversationId);
        if (doc.pending?.id === task.input.checkId && doc.pending.watcherTaskId === runtime.taskId) {
          doc.pending = null;
        }
        return { status: "terminal", outcome: { status: "aborted" } };
      }, ctx);
    },
  });

  const extension = defineExtension({
    name: "dispatch.wait-until",
    tasks: [Timer, Wait, ScheduledWake],
    sections: [
      {
        key: "wait-until",
        async render({ conversationId, read }, ctx) {
          const state = await read.snapshot(PendingWaitDoc, conversationId, ctx);
          if (!state?.pending) return undefined;
          const until = new Date(state.pending.at).toISOString();
          return [
            "Pending durable timed check in this conversation:",
            `- Scheduled for: ${until}`,
            `- Reason: ${state.pending.reason}`,
            "This check remains active across turns and restarts and will wake this conversation automatically when due.",
            "Call wait_until again only to resume blocking now or to reschedule/replace this check's time and reason.",
            "Call cancel_wait if the user cancels this check or you have already verified the promised outcome.",
          ].join("\n");
        },
      },
    ],
    tools: [
      defineTool({
        name: "wait_until",
        description:
          "Wait in this durable conversation until an absolute ISO timestamp, or return early for a new user steering message. " +
          "Use for a specific future event or requested monitoring. Reuse a pending check. Unchanged status alone is no reason to schedule another. " +
          "If a user message interrupts this wait early, the scheduled timed check stays active across turns and restarts and will wake this conversation when due unless canceled with cancel_wait, replaced by another wait_until call, or stopped with Stop. " +
          "The conversation and timer survive worker replacement. Background processes and unsynced local files are lost on replacement. " +
          "Before waiting, put any completed work the reader needs in ordinary reply text. When the check becomes due, inspect the external state and report what changed. " +
          "A timer alone cannot confirm the outcome. Never replace this with shell sleep.",
        parameters: Type.Object({
          until: Type.String({ description: "Absolute ISO 8601 timestamp including Z or a numeric timezone offset." }),
          reason: Type.String({ minLength: 1, description: "What change is expected then and what result ends the check." }),
        }),
        replay: "safe",
        async execute({ until, reason }, api, ctx) {
          const at = Date.parse(until);
          if (!ISO_WITH_TZ.test(until) || !Number.isFinite(at)) {
            throw new Error("until must be an absolute ISO timestamp with its timezone.");
          }
          const iso = new Date(at).toISOString();

          const legacy = await api.snapshot(OwnedWait, api.taskId, ctx);
          if (legacy?.task != null) {
            const legacyTaskId = legacy.task as TaskId<WaitResult>;
            const receipt = await api.waitForTask(legacyTaskId, ctx);
            if (receipt.state.outcome.status !== "completed") throw new Error("The durable wait did not complete.");
            const result = receipt.state.outcome.result;
            return { output: [{ type: "text", text: JSON.stringify(result) }], details: { ...result, taskId: legacyTaskId } };
          }

          const initial = await api.commit(async tx => {
            const owned = await tx.doc(OwnedWake, api.taskId);
            if (owned.watcherTaskId !== null && owned.checkId !== null) {
              return {
                alreadyDetached: owned.detached,
                checkId: owned.checkId,
                watcherTaskId: owned.watcherTaskId as TaskId<WakeResult>,
              };
            }
            const doc = await tx.doc(PendingWaitDoc, api.conversationId);
            const previous = doc.pending;
            if (previous?.signalKey) {
              await tx.signal(previous.watcherTaskId as TaskId, WaitControlSignal, previous.signalKey, { action: "cancel" });
            }
            const checkId = doc.nextId++;
            const inputs = (await tx.doc(LiveDoc, api.conversationId)).run?.inputs;
            const watcherTaskId = await tx.createTask(
              ScheduledWake,
              { checkId, at, reason, ...(inputs?.length && { inputs: [...inputs] }), ...await toolOrigin(tx, api, "wait_until") },
              { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true },
            );
            doc.pending = {
              id: checkId,
              at,
              reason,
              watcherTaskId,
              foregroundTaskId: api.taskId,
              signalKey: null,
            };
            owned.checkId = checkId;
            owned.watcherTaskId = watcherTaskId;
            owned.detached = false;
            return { alreadyDetached: false, checkId, watcherTaskId };
          }, ctx);

          await api.details({ taskId: initial.watcherTaskId, checkId: initial.checkId, until: iso, reason }, ctx);

          if (initial.alreadyDetached) {
            return waitToolOutput("input_pending", iso, reason, initial.watcherTaskId, initial.checkId);
          }

          const local = withCancel(ctx);
          const inbox = await api.watchDoc(InboxDoc, api.conversationId, local.context);
          if (!inbox) {
            local.cancel();
            throw new Error("The waiting conversation has no native inbox.");
          }
          let signalInput!: () => void;
          const input = new Promise<"steer">(resolve => {
            signalInput = () => resolve("steer");
          });
          const inspectInput = () => {
            if (inbox.value.items.some(item => item.mode === "steer")) signalInput();
          };
          inbox.start(async () => {
            inspectInput();
          });
          inspectInput();
          const waitPromise = api.waitForTask(initial.watcherTaskId, local.context).then(receipt => {
            if (receipt.state.outcome.status !== "completed") throw new Error("The durable wait did not complete.");
            return receipt.state.outcome.result;
          });
          try {
            await Promise.race([
              input,
              waitPromise,
              inbox.closed.then(() => {
                ctx.abortSignal?.throwIfAborted();
                throw new Error("The native inbox closed during a durable wait.");
              }),
            ]);
          } finally {
            local.cancel();
            void waitPromise.catch(() => {});
            await inbox.stop();
          }

          const finalState = await api.commit(async tx => {
            const watcher = await tx.task(initial.watcherTaskId);
            if (watcher?.state.status === "terminal") {
              if (watcher.state.outcome.status !== "completed") {
                throw new Error("The durable wait did not complete.");
              }
              const outcome = watcher.state.outcome.result as WakeResult;
              return outcome.state === "canceled" ? ("canceled" as const) : ("timed_out" as const);
            }
            const doc = await tx.doc(PendingWaitDoc, api.conversationId);
            if (doc.pending?.id === initial.checkId && doc.pending.foregroundTaskId === api.taskId) {
              doc.pending.foregroundTaskId = null;
            }
            const owned = await tx.doc(OwnedWake, api.taskId);
            owned.detached = true;
            return "input_pending" as const;
          }, ctx);

          return waitToolOutput(finalState, iso, reason, initial.watcherTaskId, initial.checkId);
        },
      }),
      defineTool({
        name: "cancel_wait",
        description:
          "Cancel the outstanding timed check scheduled by wait_until in this conversation. " +
          "Use when the user cancels the check or you have already verified the promised outcome.",
        parameters: Type.Object({
          reason: Type.Optional(Type.String({ minLength: 1, description: "Why the pending timed check is being canceled." })),
        }),
        replay: "safe",
        async execute({ reason }, api, ctx) {
          const outcome = await api.commit(async tx => {
            const owned = await tx.doc(OwnedCancel, api.taskId);
            if (owned.outcome !== null) return owned.outcome;
            const doc = await tx.doc(PendingWaitDoc, api.conversationId);
            const current = doc.pending;
            if (!current) {
              const result: CancelOutcome = { state: "none" };
              owned.outcome = result;
              return result;
            }
            if (current.signalKey) {
              await tx.signal(current.watcherTaskId as TaskId, WaitControlSignal, current.signalKey, { action: "cancel" });
            }
            doc.pending = null;
            const result: CancelOutcome = {
              state: "canceled",
              until: new Date(current.at).toISOString(),
              reason: current.reason,
              ...(reason ? { cancelReason: reason } : {}),
            };
            owned.outcome = result;
            return result;
          }, ctx);
          return { output: [{ type: "text", text: JSON.stringify(outcome) }], details: outcome };
        },
      }),
    ],
  });
  return Object.assign(extension, { [WAIT_UNTIL_MARKER]: true });
}

export function bindWaitUntil(extension: Extension, bindings: WaitUntilBindings): Extension {
  return WAIT_UNTIL_MARKER in extension ? buildWaitUntil(bindings) : extension;
}

/** Durable wait_until extension that preserves scheduled timed checks across steering, turns, and restarts. */
export const WaitUntil = buildWaitUntil();
