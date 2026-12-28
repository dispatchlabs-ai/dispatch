import type { AfterToolsDecision, ConversationId, SessionDocToken } from "@earendil-works/pi-durable";
import { stepOf, type Outcome } from "./run.js";
import {
  backoffMs,
  errorText,
  finishStepSchema,
  MAX_HOOK_RETRIES,
  type ActiveStep,
  type DurableApi,
  type SavedRun,
  type WorkflowDocState,
  type WorkflowHost,
} from "./durable-types.js";

export const STEP_REMINDER = "Finish this step by calling finish_step. If you cannot finish it, use result: blocked and say what you need.";

type ActiveAgentStep = Extract<ActiveStep, { kind: "agent" }>;

export function findActiveAgentRun(
  state: Readonly<WorkflowDocState> | undefined,
  conversationId: ConversationId,
): { saved: SavedRun; active: ActiveAgentStep } | undefined {
  for (const saved of Object.values(state?.runs ?? {})) {
    if (saved.run.status !== "running" && saved.run.status !== "stopping") continue;
    const active = saved.activeStep;
    if (active?.kind === "agent" && active.conversationId === conversationId && saved.run.current?.turn === active.turn) {
      return { saved, active };
    }
  }
  return undefined;
}

function readFinishArgs(raw: unknown): { result: "done" | "changes" | "blocked"; summary: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid finish_step arguments.");
  const { result, summary } = raw as Record<string, unknown>;
  if (result !== "done" && result !== "changes" && result !== "blocked") throw new Error("result must be done, changes, or blocked.");
  if (typeof summary !== "string" || !summary.trim()) throw new Error("summary must be non-empty text.");
  return { result, summary };
}

/** Only what the agent can still read this turn. A follow-up comes after the turn, so waiting for one would never end. */
const hasUnread = (items: readonly { mode: string }[] | undefined) => (items ?? []).some(item => item.mode === "steer");

const err = (text: string, terminate = false) => ({
  output: [{ type: "text" as const, text }],
  isError: true,
  ...(terminate ? { control: { terminate: true } } : {}),
});

export function createStepExtension(durable: DurableApi, host: WorkflowHost, doc: SessionDocToken<WorkflowDocState>) {
  const TerminateStepTask = durable.defineTask<Record<string, never>, { phase: "done" }, AfterToolsDecision>({
    name: `${host.namespace}.workflow-terminate`,
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      async done(_task, runtime, context) {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }), context);
      },
    },
    async abort(_task, runtime, context) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  const finishStep = durable.defineTool<typeof finishStepSchema, never, { attempts: number }>({
    name: "finish_step",
    description: "Hand back the result of your workflow step. Call it once when your work on this step has ended.",
    parameters: finishStepSchema,
    executionMode: "sequential",
    replay: "safe",
    async execute(rawArgs, api, context) {
      const { result, summary } = readFinishArgs(rawArgs);
      const found = findActiveAgentRun(await api.snapshot(doc, context), api.conversationId);
      // It ends the turn too: nothing the agent could do here would open the step again.
      if (!found) return err("This conversation has no open workflow step.", true);

      const { saved, active } = found;
      if (saved.reported?.turn === active.turn) {
        return saved.reported.callTaskId === api.taskId
          ? { output: [{ type: "text", text: "Recorded." }], control: { terminate: true } }
          : err("This step already has an accepted result.", true);
      }

      const step = stepOf(saved.run, active.step);
      if (!step || step.kind !== "agent") return err("This conversation has no open agent step.");
      if (result === "changes" && !step.checks) {
        return err("This step does not check an artifact and cannot return changes. Use done or blocked.");
      }
      // Whatever this step saw since the settings changed, it did not see the run's own repository.
      if (result !== "blocked" && saved.run.target && host.target !== saved.run.target) {
        return err(`This run works on ${saved.run.target}, but ${host.target ? `the settings are now for ${host.target}` : "this host's settings name no repository"}. Call finish_step with result: blocked and say so.`);
      }
      if (hasUnread((await api.snapshot(durable.InboxDoc, api.conversationId, context))?.items)) {
        return err("A message is waiting for you. Read and address it before calling finish_step.");
      }

      let outcome: Outcome;
      if (result === "done" && step.produces) {
        if (!host.handOver) return err(`Cannot hand over ${step.produces}: the host has no handOver handler.`);
        const attempts = api.checkpoint?.attempts ?? 0;
        let handover;
        try {
          handover = await host.handOver({
            run: saved.run, assignment: saved.run.current!, step, artifact: step.produces,
            ...(active.cwd ? { cwd: active.cwd } : {}), context,
          });
        } catch (error) {
          if (context.abortSignal?.aborted) throw error;
          if (attempts < MAX_HOOK_RETRIES) {
            return { kind: "sleep", until: api.now() + backoffMs(attempts), checkpoint: { attempts: attempts + 1 } };
          }
          outcome = { type: "lost", summary: `handOver failed: ${errorText(error)}` };
        }
        if (handover) {
          if ("problem" in handover) return err(`Cannot hand over ${step.produces}: ${handover.problem}\n\nFix this and call finish_step again.`);
          if (!handover.revision) return err(`Cannot hand over ${step.produces}: empty revision.`);
          outcome = { type: "done", summary, revision: handover.revision };
        }
      } else {
        outcome = result === "done" ? { type: "done", summary }
          : result === "changes" ? { type: "returned", cause: "changes", summary }
          : { type: "blocked", summary };
      }

      const status = await api.commit(async tx => {
        const live = findActiveAgentRun(await tx.doc(doc), api.conversationId);
        if (!live) return "closed" as const;
        if (live.saved.reported?.turn === live.active.turn) {
          return live.saved.reported.callTaskId === api.taskId ? ("replayed" as const) : ("already" as const);
        }
        if (hasUnread((await tx.doc(durable.InboxDoc, api.conversationId)).items)) return "unread" as const;
        live.saved.reported = { turn: live.active.turn, callTaskId: api.taskId, outcome: outcome! };
        return "accepted" as const;
      }, context);

      if (status === "accepted" || status === "replayed") return { output: [{ type: "text", text: "Recorded." }], control: { terminate: true } };
      if (status === "already") return err("This step already has an accepted result.", true);
      if (status === "unread") return err("A message is waiting for you. Read and address it before calling finish_step.");
      return err("This conversation has no open workflow step.", true);
    },
  });

  return durable.defineExtension({
    name: `${host.namespace}.workflow-step`,
    tasks: [TerminateStepTask],
    tools: [finishStep],
    hooks: [
      durable.hook(durable.ToolTask, {
        async beforeTool(_call, api, context) {
          const found = findActiveAgentRun(await api.snapshot(doc, context), api.conversationId);
          if (found && found.saved.reported?.turn === found.active.turn && found.saved.reported.callTaskId !== api.taskId) {
            return { block: "This step already has an accepted result. No further tool calls run." };
          }
        },
      }),
      durable.hook(durable.GenerationTask, {
        async afterTools(_assistant, _results, api, context) {
          const found = findActiveAgentRun(await api.snapshot(doc, context), api.conversationId);
          if (found && found.saved.reported?.turn === found.active.turn) {
            return { tasks: [durable.hookTask(TerminateStepTask, {})] };
          }
        },
        async onYield(_answer, api, context) {
          const found = findActiveAgentRun(await api.snapshot(doc, context), api.conversationId);
          if (!found || found.saved.run.status !== "running" || found.saved.reported?.turn === found.active.turn) return;
          const { items } = await api.entries({ order: "descending" }, 20, undefined, context);
          let reminded = 0;
          for (const entry of items) {
            if (!durable.UserEntry.is(entry)) continue;
            const first = entry.model?.[0];
            if (first?.role === "user" && first.content === STEP_REMINDER) reminded++;
            else break;
          }
          if (reminded < 2) return { kind: "continue", continue: STEP_REMINDER };
        },
      }),
    ],
  });
}
