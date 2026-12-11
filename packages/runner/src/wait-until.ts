import { Type } from "typebox";
import {
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  InboxDoc,
  type TaskId,
} from "@earendil-works/pi-durable";

type WaitInput = { at: number; reason: string };
type WaitResult = { state: "timed_out" | "input_pending"; until: string; reason: string };

const OwnedWait = defineDoc<{ task: number | null }>({
  kind: "dispatch.owned-wait",
  version: 1,
  scope: "task",
  initial: () => ({ task: null }),
  checkpointWhen: () => false,
});

const Timer = defineTask<{ at: number }, { phase: "sleep" } | { phase: "done" }, null>({
  name: "dispatch.wait-timer",
  version: 1,
  initial: () => ({ phase: "sleep" }),
  phases: {
    async sleep(task, runtime, ctx) {
      await runtime.sleepUntil(task.input.at, { phase: "done" }, ctx);
    },
    async done(_task, runtime, ctx) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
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
        () => ({
          status: "terminal",
          outcome: {
            status: "completed",
            result: {
              state,
              until: new Date(task.input.at).toISOString(),
              reason: task.input.reason,
            },
          },
        }),
        ctx,
      );
    },
  },
  async abort(_task, runtime, ctx) {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
  },
});

/** Durable wait_until tool that survives worker restarts and wakes early on user steering input. */
export const WaitUntil = defineExtension({
  name: "dispatch.wait-until",
  tasks: [Timer, Wait],
  tools: [
    defineTool({
      name: "wait_until",
      description:
        "Wait in this durable conversation until an absolute ISO timestamp, or return early for a new user correction. " +
        "Use for an actual future check (for example, waiting for a deployment, build, or scheduled window); the wait survives restarts and Stop cancels it. " +
        "Only the conversation and wait timer survive worker restarts or replacement: background shell processes and unsynced local workspace files do not. Never leave a live mutation runner or sole recovery state only in local worker files or background shells across a wait. " +
        "Before waiting, put any completed work the reader needs in ordinary reply text. When you return, report what changed. " +
        "A timed-out wait does not establish the external work's result: inspect it afterward. Never replace this with shell sleep.",
      parameters: Type.Object({
        until: Type.String({ description: "Absolute ISO 8601 timestamp including Z or a numeric timezone offset." }),
        reason: Type.String({ minLength: 1, description: "What is being awaited and what to check afterward." }),
      }),
      replay: "safe",
      async execute({ until, reason }, api, ctx) {
        const at = Date.parse(until);
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(until) || !Number.isFinite(at)) {
          throw new Error("until must be an absolute ISO timestamp with its timezone.");
        }
        const taskId = await api.commit(async tx => {
          const owned = await tx.doc(OwnedWait, api.taskId);
          if (owned.task === null) {
            owned.task = await tx.createTask(
              Wait,
              { at, reason },
              { ownership: { kind: "task", taskId: api.taskId } },
            );
          }
          return owned.task as TaskId<WaitResult>;
        }, ctx);
        await api.details({ taskId, until: new Date(at).toISOString(), reason }, ctx);
        const receipt = await api.waitForTask(taskId, ctx);
        if (receipt.state.outcome.status !== "completed") throw new Error("The durable wait did not complete.");
        const result = receipt.state.outcome.result;
        return { output: [{ type: "text", text: JSON.stringify(result) }], details: { ...result, taskId } };
      },
    }),
  ],
});
