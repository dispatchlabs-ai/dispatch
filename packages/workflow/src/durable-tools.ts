import { randomUUID } from "node:crypto";
import type { ConversationHandle, SessionDocToken, SignalToken, Task, TaskId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { DefinitionError, readDefinition, type Definition } from "./definition.js";
import { over, planOf, start } from "./run.js";
import { findActiveAgentRun } from "./durable-step.js";
import {
  changePlanSchema, messageWorkflowSchema, startWorkflowSchema, stopWorkflowSchema, workflowStatusSchema,
  type CommandEvent, type CommandReceipt, type DurableApi, type DurableContext, type QueuedEffect,
  type SavedRun, type WorkflowDocState, type WorkflowHost,
} from "./durable-types.js";

type SettledReceipt = Exclude<CommandReceipt, { status: "pending" }>;

const asRecord = (raw: unknown, what: string): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Invalid ${what} arguments.`);
  return raw as Record<string, unknown>;
};
const asString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be non-empty text.`);
  return value;
};
const reply = (text: string, isError = false, details?: Record<string, string>) =>
  ({ output: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}), ...(details ? { details } : {}) });
const isIdleError = (durable: DurableApi, error: unknown) =>
  Boolean((durable.ConversationIdle && error instanceof durable.ConversationIdle) || (error instanceof Error && error.name === "ConversationIdle"));

function formatRunStatus(saved: SavedRun): string {
  const { run } = saved;
  const plan = planOf(run);
  const artifacts = Object.entries(run.artifacts);
  return [
    `Run ${saved.id}${saved.name ? ` (${saved.name})` : ""}: ${run.status}`,
    `Plan digest: ${plan.digest}`,
    `Description: ${plan.definition.description}`,
    run.current && `Current step: ${run.current.step} (turn ${run.current.turn}, attempt ${run.current.attempt})`,
    run.paused && `Paused at ${run.paused.step} (${run.paused.cause}): ${run.paused.reason}`,
    run.pending && `Pending plan (${run.pending.digest}): ${run.pending.reason ?? "queued"}`,
    artifacts.length && `Artifacts: ${artifacts.map(([k, v]) => `${k}=${v.revision} (by ${v.step})`).join(", ")}`,
    "Steps:",
    ...plan.definition.steps.map(step => {
      const res = run.results[step.name];
      const state = run.current?.step === step.name ? "running" : res ? `done (turn ${res.turn})` : "pending";
      return `- ${step.name} [${step.kind}]: ${state}${res ? ` — ${res.summary}` : ""}`;
    }),
    saved.hookError && `Retrying ${saved.hookError.key} (attempt ${saved.hookError.attempts}): ${saved.hookError.lastError}`,
    saved.released && !saved.released.done && saved.released.lastError && `Cleanup pending (attempt ${saved.released.attempts}): ${saved.released.lastError}`,
    saved.released?.done && saved.released.report && `Release: ${saved.released.report}`,
    saved.lastError && `Last error: ${saved.lastError}`,
  ].filter(Boolean).join("\n");
}

async function waitForCommand(
  api: ToolExecutionApi, doc: SessionDocToken<WorkflowDocState>, runId: string, callKey: string, taskId: TaskId<null>, context: DurableContext,
): Promise<SettledReceipt> {
  const read = (state: Readonly<WorkflowDocState> | undefined): SettledReceipt | undefined => {
    const r = state?.runs[runId]?.commands[callKey];
    return r && r.status !== "pending" ? r : undefined;
  };
  const immediate = read(await api.snapshot(doc, context));
  if (immediate) return immediate;
  const watch = await api.watchDoc(doc, context);
  if (!watch) return read(await api.snapshot(doc, context)) ?? { status: "refused", message: `Unknown run: ${runId}` };
  try {
    const initial = read(watch.value);
    if (initial) return initial;
    return await new Promise<SettledReceipt>((resolve, reject) => {
      let settled = false;
      const done = (r: SettledReceipt) => { if (!settled) { settled = true; resolve(r); } };
      const fail = (e: unknown) => { if (!settled) { settled = true; reject(e); } };
      watch.start(async call => { if (call.kind === "value") { const r = read(call.value); if (r) done(r); } });
      void watch.closed.then(async () => {
        if (!settled) try { done(read(await api.snapshot(doc, context)) ?? { status: "refused", message: "The workflow run ended before answering." }); } catch (e) { fail(e); }
      });
      void api.waitForTask(taskId, context).then(async () => {
        if (settled) return;
        try {
          const snap = await api.snapshot(doc, context);
          const r = read(snap);
          if (r) return done(r);
          const saved = snap?.runs[runId];
          if (!saved) return done({ status: "refused", message: `Unknown run: ${runId}` });
          if (saved.taskId !== taskId) return;
          // The task died with the command still queued. recover() gives the run a new one, which applies it.
          done({ status: "done", message: `Saved for run ${runId}, which was interrupted. It takes effect when the run is recovered.` });
        } catch (e) { fail(e); }
      }, () => {});
    });
  } finally {
    await watch.stop();
  }
}

export async function queueCommandInTx(
  tx: Parameters<WorkflowHost["verifyPerson"]>[0]["tx"],
  doc: SessionDocToken<WorkflowDocState>,
  wakeSignal: SignalToken<unknown>,
  runId: string,
  callKey: string,
  event: CommandEvent,
): Promise<{ readonly taskId: TaskId<null>; readonly receipt: CommandReceipt } | undefined> {
  const saved = (await tx.doc(doc)).runs[runId];
  if (!saved) return undefined;
  const existing = saved.commands[callKey];
  if (existing) return { taskId: saved.taskId, receipt: { ...existing } };
  if (over(saved.run)) {
    const receipt: SettledReceipt = event.type === "stop"
      ? { status: "done", message: `This run has already ${saved.run.status}.` }
      : { status: "refused", message: `This run has already ${saved.run.status}.` };
    saved.commands[callKey] = receipt;
    return { taskId: saved.taskId, receipt };
  }
  saved.inbox.push({ callKey, event });
  saved.commands[callKey] = { status: "pending" };
  await tx.signal(saved.wakeTarget, wakeSignal, `wake:${saved.wakeSeq}`, { seq: saved.wakeSeq });
  return { taskId: saved.taskId, receipt: { status: "pending" } };
}

export function createCoordinatorTools<S extends { phase: string }>(options: {
  durable: DurableApi; host: WorkflowHost; doc: SessionDocToken<WorkflowDocState>;
  runTask: Task<{ runId: string }, S, null, object>; wakeSignal: SignalToken<unknown>;
}) {
  const { durable, host, doc, runTask, wakeSignal } = options;
  const resolveAuthor = async (api: ToolExecutionApi, context: DurableContext) =>
    (await host.author?.(api.conversationId, context)) ?? { kind: "agent" as const, role: "coordinator" };

  async function enqueueCommand(api: ToolExecutionApi, runId: string, callKey: string, event: CommandEvent, context: DurableContext): Promise<SettledReceipt> {
    const queued = await api.commit(tx => queueCommandInTx(tx, doc, wakeSignal, runId, callKey, event), context);
    if (!queued) return { status: "refused", message: `Unknown run: ${runId}` };
    return queued.receipt.status === "pending"
      ? waitForCommand(api, doc, runId, callKey, queued.taskId, context)
      : queued.receipt;
  }

  const startWorkflow = durable.defineTool({
    name: "start_workflow",
    description: "Start a workflow run from either a predefined workflow name or a full workflow definition.",
    parameters: startWorkflowSchema,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const args = asRecord(rawArgs, "start_workflow");
      const request = asString(args.request, "request");
      const workflowName = args.workflow === undefined ? undefined : asString(args.workflow, "workflow");
      if ((workflowName === undefined) === (args.definition === undefined)) {
        return reply("Provide either workflow (a predefined name) or definition (a full workflow definition), not both.", true);
      }
      let rawDef: unknown = args.definition;
      if (workflowName !== undefined) {
        if (!host.workflows || !Object.hasOwn(host.workflows, workflowName)) {
          const available = Object.keys(host.workflows ?? {});
          return reply(`Unknown workflow: ${workflowName}.${available.length ? ` Available: ${available.join(", ")}.` : ""}`, true);
        }
        rawDef = host.workflows[workflowName];
      }
      let definition: Definition;
      try { definition = readDefinition(rawDef, host.catalog); }
      catch (error) { if (error instanceof DefinitionError) return reply(error.message, true); throw error; }

      const author = await resolveAuthor(api, context);
      const created = await api.commit(async tx => {
        const state = await tx.doc(doc);
        const existing = Object.values(state.runs).find(item => item.callTaskId === api.taskId);
        if (existing) return { runId: existing.id, digest: planOf(existing.run).digest };
        const runId = `r${++state.last}`;
        const initial = start({ id: runId, key: randomUUID(), ...(host.target ? { target: host.target } : {}), request, definition, author, ...(host.limits ? { limits: host.limits } : {}) });
        const taskId = await tx.createTask(runTask, { runId }, { ownership: { kind: "conversation" }, background: true });
        let effectSeq = 0;
        const pendingEffects: QueuedEffect[] = initial.effects.map(effect => ({ key: `${runId}:e${++effectSeq}`, effect }));
        state.runs[runId] = {
          id: runId, callTaskId: api.taskId, taskId, wakeTarget: taskId, originConversationId: api.conversationId,
          ...(workflowName ? { name: workflowName } : {}),
          run: initial.run, effectSeq, pendingEffects, wakeSeq: 1, inbox: [], commands: {}, conversations: {}, allConversations: [], posted: {},
        };
        return { runId, digest: planOf(initial.run).digest };
      }, context);

      return reply(`Started ${workflowName ?? "workflow"} as run ${created.runId} (plan ${created.digest}). Progress and results will be posted here.`, false, { run: created.runId, digest: created.digest });
    },
  });

  const workflowStatus = durable.defineTool({
    name: "workflow_status",
    description: "Read the current status, plan digest, steps, artifacts and pause reason of a workflow run (or list runs).",
    parameters: workflowStatusSchema,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const runId = asRecord(rawArgs ?? {}, "workflow_status").run;
      const state = await api.snapshot(doc, context);
      if (runId !== undefined) {
        const saved = state?.runs[asString(runId, "run")];
        if (!saved) return reply(`Unknown run: ${String(runId)}`, true);
        return reply(formatRunStatus(saved), false, { run: saved.id, status: saved.run.status, digest: planOf(saved.run).digest });
      }
      const runs = Object.values(state?.runs ?? {});
      if (!runs.length) return reply("No workflow runs in this session.");
      return reply(runs.map(s => {
        const detail = s.run.paused ? `paused at ${s.run.paused.step} (${s.run.paused.cause})`
          : s.run.current ? `running ${s.run.current.step} (turn ${s.run.current.turn})` : s.run.status;
        return `- ${s.id}${s.name ? ` (${s.name})` : ""}: ${detail} [plan ${planOf(s.run).digest}]`;
      }).join("\n"));
    },
  });

  const messageWorkflow = durable.defineTool({
    name: "message_workflow",
    description: "Send a message to a running agent step, or pass a verified person's answer to a paused workflow run.",
    parameters: messageWorkflowSchema,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const args = asRecord(rawArgs, "message_workflow");
      const runId = asString(args.run, "run");
      const message = asString(args.message, "message");
      const callKey = String(api.taskId);

      for (let attempt = 0; attempt < 4; attempt++) {
        const snap = (await api.snapshot(doc, context))?.runs[runId];
        const stepConv: ConversationHandle | undefined = snap?.run.status === "running" && snap.activeStep?.kind === "agent"
          ? await api.conversation(snap.activeStep.conversationId, context) : undefined;

        const result = await api.commit(async tx => {
          const saved = (await tx.doc(doc)).runs[runId];
          if (!saved) return { kind: "immediate" as const, receipt: { status: "refused" as const, message: `Unknown run: ${runId}` } };
          const existing = saved.commands[callKey];
          if (existing) return existing.status === "pending" ? { kind: "wait" as const, taskId: saved.taskId } : { kind: "immediate" as const, receipt: { ...existing } };

          const finish = (status: "done" | "refused", text: string) => {
            const receipt: SettledReceipt = { status, message: text };
            saved.commands[callKey] = receipt;
            return { kind: "immediate" as const, receipt };
          };

          if (saved.run.status === "paused" && saved.run.paused) {
            const floorEntryId = saved.pausedAt?.entryId !== undefined && saved.lastAnsweredEntryId !== undefined
              ? (saved.pausedAt.entryId > saved.lastAnsweredEntryId ? saved.pausedAt.entryId : saved.lastAnsweredEntryId)
              : (saved.pausedAt?.entryId ?? saved.lastAnsweredEntryId);
            const pausedAt = saved.pausedAt
              ? { ...saved.pausedAt, ...(floorEntryId !== undefined ? { entryId: floorEntryId } : {}) }
              : floorEntryId !== undefined ? { turn: saved.run.paused.turn, entryId: floorEntryId, at: 0 } : undefined;
            const verified = await host.verifyPerson({ tx, conversationId: api.conversationId, run: saved.run, ...(pausedAt ? { pausedAt } : {}) });
            if (!verified || verified.by?.kind !== "person" || !verified.by.id) {
              return { kind: "immediate" as const, receipt: { status: "refused" as const, message: "This run waits for a verified person's answer." } };
            }
            if (verified.entryId !== undefined && saved.lastAnsweredEntryId !== undefined && verified.entryId <= saved.lastAnsweredEntryId) {
              return { kind: "immediate" as const, receipt: { status: "refused" as const, message: "That person message was already used for an earlier pause. A newer message from a person is required." } };
            }
            if (verified.entryId !== undefined) saved.lastAnsweredEntryId = verified.entryId;
            const words = verified.words?.trim();
            const combined = words ? `Person's message:\n${words}\n\nAgent's note:\n${message}` : message;
            saved.inbox.push({ callKey, event: { type: "answered", turn: saved.run.paused.turn, by: verified.by, message: combined } });
            saved.commands[callKey] = { status: "pending" };
            await tx.signal(saved.wakeTarget, wakeSignal, `wake:${saved.wakeSeq}`, { seq: saved.wakeSeq });
            return { kind: "wait" as const, taskId: saved.taskId };
          }

          if (saved.run.status === "running") {
            const active = saved.activeStep;
            if (!active || !saved.run.current || active.turn !== saved.run.current.turn) return { kind: "retry" as const };
            if (active.kind !== "agent") return finish("refused", `Step ${active.step} is not an agent step and cannot receive messages.`);
            if (!active.admitted) return { kind: "immediate" as const, receipt: { status: "refused" as const, message: `Step ${active.step} is still starting.` } };
            if (saved.reported?.turn === active.turn) return finish("refused", `Too late: ${active.step} has already finished.`);
            if (!stepConv || stepConv.id !== active.conversationId) return { kind: "retry" as const };
            const key = `message:${api.taskId}`;
            try {
              // Kept when a dead task's agent is ended, so that the step still reads it when it goes on.
              await stepConv.admit(tx, { type: "input", content: `Message:\n${message}`, whenBusy: "steer", whenIdle: "reject", onAbort: "keep",
                requestId: `workflow-msg:${saved.id}:${api.taskId}`, notify: { taskId: saved.taskId, key } });
            } catch (error) {
              if (isIdleError(durable, error)) return finish("refused", `Too late: ${active.step} has already finished.`);
              throw error;
            }
            saved.activeStep = { ...active, messages: [...active.messages ?? [], { key, text: message }] };
            return finish("done", `Sent to ${active.step}.`);
          }
          return finish("refused", `Too late: run ${saved.id} is ${saved.run.status}.`);
        }, context);

        if (result.kind === "retry") continue;
        const receipt = result.kind === "wait" ? await waitForCommand(api, doc, runId, callKey, result.taskId, context) : result.receipt;
        return reply(receipt.message, receipt.status === "refused");
      }
      return reply(`Too late: run ${runId} changed state before the message could be delivered.`, true);
    },
  });

  const changePlan = durable.defineTool({
    name: "change_plan",
    description: "Replace the unfinished steps of a workflow run, based on its current plan digest.",
    parameters: changePlanSchema,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const args = asRecord(rawArgs, "change_plan");
      const runId = asString(args.run, "run");
      const base = asString(args.base, "base");
      const reason = asString(args.reason, "reason");
      let definition: Definition;
      try { definition = readDefinition(args.definition, host.catalog); }
      catch (error) { if (error instanceof DefinitionError) return reply(error.message, true); throw error; }
      const author = await resolveAuthor(api, context);
      const receipt = await enqueueCommand(api, runId, String(api.taskId), { type: "replanned", base, definition, by: author, reason }, context);
      return reply(receipt.message, receipt.status === "refused");
    },
  });

  const stopWorkflow = durable.defineTool({
    name: "stop_workflow",
    description: "Stop a workflow run, end every conversation and task it owns, and clean up its workspace.",
    parameters: stopWorkflowSchema,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const runId = asString(asRecord(rawArgs, "stop_workflow").run, "run");
      const callKey = String(api.taskId);
      const queued = await api.commit(tx => queueCommandInTx(tx, doc, wakeSignal, runId, callKey, { type: "stop" }), context);
      if (!queued) return reply(`Unknown run: ${runId}`, true);
      let { taskId } = queued;
      let settled = await api.waitForTask(taskId, context);
      let final = (await api.snapshot(doc, context))?.runs[runId];
      // recover() may have replaced the task meanwhile.
      while (final && final.released?.done !== true && final.taskId !== taskId) {
        taskId = final.taskId;
        settled = await api.waitForTask(taskId, context);
        final = (await api.snapshot(doc, context))?.runs[runId];
      }
      if (!final) return reply(`Unknown run: ${runId}`, true);
      if (final.released?.done !== true) {
        const reason = final.released?.lastError
          ?? (settled.state.outcome.status === "faulted" ? settled.state.outcome.error.message : "Cleanup has not completed.");
        return reply(`Run ${runId} cleanup has not completed: ${reason}`, true);
      }
      if (final.run.status === "finished") return reply(`Run ${runId} had already finished.`);
      return reply(`Run ${runId} stopped.${final.released.report ? ` ${final.released.report}` : ""}`);
    },
  });

  const section = {
    key: "workflows",
    async render({ conversationId, read }: { conversationId: number; read: { snapshot: ToolExecutionApi["snapshot"] } }, context: DurableContext) {
      const state = await read.snapshot(doc, context);
      if (findActiveAgentRun(state, conversationId as never)) return;
      const predefined = Object.keys(host.workflows ?? {});
      const active = Object.values(state?.runs ?? {}).filter(s => !over(s.run) || s.released?.done !== true);
      return [
        "Use start_workflow, workflow_status, message_workflow, change_plan, and stop_workflow to run and control workflows.",
        predefined.length && `Available workflows: ${predefined.join(", ")}.`,
        active.length && "Active runs:",
        ...active.map(s => {
          const detail = s.run.paused ? `paused at ${s.run.paused.step} (${s.run.paused.cause}): ${s.run.paused.reason}`
            : s.run.current ? `${s.run.status} on ${s.run.current.step} (turn ${s.run.current.turn})`
            : s.released?.lastError ? `cleanup pending: ${s.released.lastError}` : s.run.status;
          return `- ${s.id}${s.name ? ` (${s.name})` : ""}: ${detail} [plan ${planOf(s.run).digest}]`;
        }),
      ].filter(Boolean).join("\n");
    },
  };

  return { tools: [startWorkflow, workflowStatus, messageWorkflow, changePlan, stopWorkflow], section };
}
