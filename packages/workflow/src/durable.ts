import type { ConversationId, NextTaskState, SignalKey, TaskId, TaskOutcome, TaskRecord, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import { brief } from "./brief.js";
import type { ActionStep } from "./definition.js";
import { missing } from "./policy.js";
import { apply, over, stepOf, type Assignment, type Event, type Outcome, type Run } from "./run.js";
import { createStepExtension } from "./durable-step.js";
import { createCoordinatorTools, queueCommandInTx } from "./durable-tools.js";
import {
  backoffMs, errorText, MAX_HOOK_RETRIES, MAX_RELEASE_TRIES, MAX_REVIVALS, releaseBackoffMs, wakeSignalSchema,
  type ActionConfirmation, type ActionContext, type ActionInput, type AnswerCommandInput, type CommandEvent,
  type CommandReceipt, type DurableApi, type DurableContext, type PostEffect, type SavedRun,
  type StopCommandInput, type WaitInput, type WorkflowBundle, type WorkflowDocState, type WorkflowHost,
  type WorkflowAttachSession, type WorkflowRecoverSession,
} from "./durable-types.js";

export type * from "./durable-types.js";

type RunTaskInput = { runId: string };
type RunCheckpoint = { phase: "step"; seq: number } | { phase: "release"; attempt: number; postAttempt?: number; postSeq?: number };
type RunRuntime = TaskRuntime<RunTaskInput, RunCheckpoint, null, object>;
type ActionTaskInput = { runId: string; turn: number; stepName: string; action: string };
type ActionCheckpoint = { phase: "execute"; retry: number };

const DONE_TERMINAL = { status: "terminal" as const, outcome: { status: "completed" as const, result: null } };
const ABORT_TERMINAL = { status: "terminal" as const, outcome: { status: "aborted" as const } };
const isTerminalPost = (effect: PostEffect) => effect.kind === "finished" || effect.kind === "stopped";

/** Copy plain JSON out of a Chord Draft proxy (`structuredClone` cannot clone Proxies). */
function detach<T>(value: T): T {
  if (Array.isArray(value)) return value.map(detach) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = detach(v);
    return out as T;
  }
  return value;
}

const commandMessage = (event: CommandEvent, run: Run) =>
  event.type === "answered" ? `Run ${run.id} continues.`
    : event.type === "stop" ? `Stopping run ${run.id}.`
    : run.pending ? `Plan queued for run ${run.id}; it takes effect when the current step ends.`
    : `Plan updated for run ${run.id}.`;

const outcomeReason = (outcome: TaskOutcome<unknown>) =>
  outcome.status === "faulted" || outcome.status === "failed" ? `${outcome.status}: ${outcome.error.message}`
    : outcome.status === "orphaned" || outcome.status === "aborted" ? (outcome.reason ? `${outcome.status}: ${outcome.reason}` : outcome.status)
    : outcome.status;

const confirmToLost = (action: string, confirmed: ActionConfirmation, context: string): Outcome =>
  confirmed === "not_started" ? { type: "lost", summary: `Action ${action} ${context} before starting.` }
    : confirmed === "unknown" ? { type: "lost", summary: `Action ${action} ${context} and its outcome is unknown.` }
    : confirmed;

/** Thrown from inside a commit when host.post fails so Pi Durable rolls back any partial writes host.post made. */
class PostRollbackError extends Error {
  readonly postKey: string;
  constructor(postKey: string, cause: unknown) {
    super(errorText(cause));
    this.postKey = postKey;
  }
}

/**
 * Create the Pi Durable workflow layer for a host (Dispatch, a Pi Roam plugin, or tests).
 * Takes Pi Durable functions and tokens from the host so only one copy of Pi Durable runs.
 */
export function createWorkflows(durable: DurableApi, host: WorkflowHost): WorkflowBundle {
  const doc = durable.defineDoc<WorkflowDocState>({
    kind: `${host.namespace}.workflows`, version: 1, scope: "session", checkpointWhen: () => false, initial: () => ({ last: 0, runs: {} }),
  });
  const WakeSignal = durable.defineSignal({ name: `${host.namespace}.workflow-wake`, version: 1, schema: wakeSignalSchema });
  const stepExtension = createStepExtension(durable, host, doc);

  const sleepOnWake = (saved: SavedRun, taskId: TaskId, checkpoint: RunCheckpoint, extra: SignalKey<unknown>[] = [], until?: number) => {
    saved.wakeTarget = taskId;
    const wake = ++saved.wakeSeq;
    return { status: "sleeping" as const, checkpoint, ...(until !== undefined ? { until } : {}), signals: [...extra, WakeSignal.key(`wake:${wake}`)] };
  };

  type PostTracker = { done: boolean; deferError?: { key: string; message: string } };

  /** Run host.post inside tx. Throws PostRollbackError on failure so the entire commit rolls back with zero partial writes. */
  async function postInTx(tx: Tx, saved: SavedRun, effect: PostEffect, key: string, now: number): Promise<void> {
    if (saved.posted[key]) return;
    let entryId;
    try {
      entryId = await host.post?.(detach(saved.run), effect, { tx, conversationId: saved.originConversationId, key });
    } catch (error) {
      throw new PostRollbackError(key, error);
    }
    saved.posted[key] = true;
    if (effect.kind === "paused") saved.pausedAt = { turn: effect.turn, ...(entryId !== undefined ? { entryId } : {}), at: now };
  }

  /** Run a task commit with atomic inline post; if host.post throws, Pi Durable rolls back and we commit the state with the post queued for retry. */
  async function commitRun(
    runtime: RunRuntime,
    context: DurableContext,
    body: (tx: Tx, tracker: PostTracker) => Promise<NextTaskState<RunCheckpoint, null> | undefined>,
  ): Promise<void> {
    try {
      await runtime.commit(tx => body(tx, { done: false }), context);
    } catch (error) {
      if (!(error instanceof PostRollbackError)) throw error;
      await runtime.commit(tx => body(tx, { done: true, deferError: { key: error.postKey, message: error.message } }), context);
    }
  }

  async function applyEventInTx(tx: Tx, saved: SavedRun, event: Event, now: number, posted?: PostTracker): Promise<string | undefined> {
    const next = apply(detach(saved.run), detach(event));
    if (next.refused) return next.refused;
    saved.run = next.run;
    if (saved.run.status !== "paused") delete saved.pausedAt;
    const tracker: PostTracker = posted ?? { done: false };
    for (const effect of next.effects) {
      const key = `${saved.id}:e${++saved.effectSeq}`;
      // Run at most one host.post per commit (before any table writes) so a post that scans entries never hits ReadAfterWrite.
      if (effect.type === "post" && !isTerminalPost(effect) && !tracker.done) {
        tracker.done = true;
        await postInTx(tx, saved, effect, key, now);
      } else {
        saved.pendingEffects.push({ key, effect });
        if (effect.type === "post" && !isTerminalPost(effect) && tracker.deferError?.key === key) {
          saved.hookError = { key: `post:${key}`, attempts: 1, lastError: tracker.deferError.message };
        }
      }
    }
    return undefined;
  }

  async function drainInboxInTx(tx: Tx, saved: SavedRun, now: number, posted?: PostTracker) {
    const tracker: PostTracker = posted ?? { done: false };
    while (saved.inbox.length > 0) {
      const cmd = saved.inbox.shift()!;
      const refused = await applyEventInTx(tx, saved, cmd.event, now, tracker);
      saved.commands[cmd.callKey] = refused ? { status: "refused", message: refused } : { status: "done", message: commandMessage(cmd.event, saved.run) };
    }
  }

  async function settleInTx(tx: Tx, saved: SavedRun, turn: number, outcome: Outcome, now: number, posted?: PostTracker) {
    const tracker: PostTracker = posted ?? { done: false };
    // Always remove effects belonging to this turn even if the turn already settled earlier.
    saved.pendingEffects = saved.pendingEffects.filter(item =>
      !(item.effect.type === "cancel" && item.effect.turn === turn)
      && !(item.effect.type === "start" && item.effect.assignment.turn === turn),
    );
    await drainInboxInTx(tx, saved, now, tracker);
    if (saved.run.current?.turn !== turn) return;
    delete saved.activeStep;
    delete saved.reported;
    delete saved.hookError;
    await applyEventInTx(tx, saved, { type: "settled", turn, outcome }, now, tracker);
  }

  /** Drain queued commands and check that `turn` is still the live running assignment before starting work. */
  async function readyToStartInTx(tx: Tx, saved: SavedRun, startKey: string, turn: number, now: number, posted?: PostTracker): Promise<boolean> {
    if (saved.inbox.length > 0) await drainInboxInTx(tx, saved, now, posted);
    saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== startKey);
    if (saved.run.status === "running" && saved.run.current?.turn === turn) {
      delete saved.hookError;
      return true;
    }
    return false;
  }

  async function evaluatePolicy(action: string, input: ActionInput): Promise<string | undefined> {
    if (!host.policy) return undefined;
    const check = await host.policy(action, input);
    if (!check) return undefined;
    const reasons = missing(check.policy, input.run, action, check.artifact, (evidence, revision) =>
      evidence.data === undefined ? "missing receipt data." : !check.verify ? "no receipt verifier is configured." : check.verify(evidence, revision),
    );
    return reasons.length ? reasons.join("\n") : undefined;
  }

  const makeActionInput = (run: Run, assignment: Assignment, step: ActionStep): ActionInput =>
    ({ run, assignment, step, action: step.action, revisions: assignment.inputs, ...(step.with !== undefined ? { with: step.with } : {}) });

  function makeActionCtx(runId: string, turn: number, revisions: Readonly<Record<string, string>>, signal: AbortSignal, initialJobId: string | undefined, persistJobId: (id: string) => Promise<void>): ActionContext {
    let jobId = initialJobId;
    return { runId, turn, revisions, signal, get jobId() { return jobId; }, async saveJobId(id: string) { await persistJobId(id); jobId = id; } };
  }

  const WorkflowGateTask = durable.defineTask<{ wakeKey: string }, { phase: "wait" } | { phase: "done" }, null>({
    name: `${host.namespace}.workflow-gate`, version: 1, initial: () => ({ phase: "wait" }),
    phases: {
      wait: (task, runtime, context) => runtime.commit(() => ({ status: "sleeping", checkpoint: { phase: "done" }, signals: [WakeSignal.key(task.input.wakeKey)] }), context),
      done: (_task, runtime, context) => runtime.commit(() => DONE_TERMINAL, context),
    },
    abort: (_task, runtime, context) => runtime.commit(() => ABORT_TERMINAL, context),
  });

  const WorkflowActionTask = durable.defineTask<ActionTaskInput, ActionCheckpoint, Outcome>({
    name: `${host.namespace}.workflow-action`, version: 1, initial: () => ({ phase: "execute", retry: 0 }),
    phases: {
      async execute(task, runtime, context) {
        const { runId, turn, stepName, action } = task.input;
        const { retry } = task.state.checkpoint;
        const snap = (await runtime.snapshot(doc, context))?.runs[runId];
        const active = snap?.activeStep?.kind === "action" && snap.activeStep.turn === turn ? snap.activeStep : undefined;
        const assignment = snap?.run.current?.turn === turn ? snap.run.current : undefined;
        const step = snap ? stepOf(snap.run, stepName) : undefined;
        const handler = host.actions?.[action];
        const finish = (outcome: Outcome) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: outcome } }), context);

        if (!snap || !active || !assignment || !step || step.kind !== "action") return finish({ type: "lost", summary: `Action ${action} has no active assignment for turn ${turn}.` });
        if (!handler) return finish({ type: "lost", summary: `No action handler is registered for ${action}.` });

        const actionInput = makeActionInput(snap.run, assignment, step);
        const actionCtx = makeActionCtx(runId, turn, assignment.inputs, runtime.signal, active.jobId, async jobId => {
          await runtime.commit(async tx => {
            const saved = (await tx.doc(doc)).runs[runId];
            if (saved?.activeStep?.kind === "action" && saved.activeStep.turn === turn) saved.activeStep = { ...saved.activeStep, jobId };
            return undefined;
          }, context);
        });

        const retryOrLose = async (label: string, error: unknown) => {
          if (runtime.signal.aborted) throw error;
          if (retry < MAX_HOOK_RETRIES) {
            return runtime.commit(() => ({ status: "sleeping", checkpoint: { phase: "execute", retry: retry + 1 }, until: runtime.now() + backoffMs(retry) }), context);
          }
          return finish({ type: "lost", summary: `${label}: ${errorText(error)}` });
        };

        const runAfterPolicy = async () => {
          let denied: string | undefined;
          try { denied = await evaluatePolicy(action, actionInput); } catch (e) { return retryOrLose("policy failed", e); }
          if (denied) return finish({ type: "blocked", summary: denied });

          let stopped = false;
          await runtime.commit(async tx => {
            const saved = (await tx.doc(doc)).runs[runId];
            if (!saved || saved.run.status !== "running" || saved.inbox.some(c => c.event.type === "stop")) { stopped = true; return undefined; }
            if (saved.activeStep?.kind === "action" && saved.activeStep.turn === turn) saved.activeStep = { ...saved.activeStep, started: true };
            return undefined;
          }, context);
          if (stopped) return finish({ type: "lost", summary: `Action ${action} was stopped before starting.` });
          try { return await finish(await handler.run(actionInput, actionCtx)); } catch (e) { return retryOrLose("action.run failed", e); }
        };

        if (!active.started) return runAfterPolicy();
        let confirmed: ActionConfirmation;
        try { confirmed = await handler.confirm(actionInput, actionCtx); } catch (e) { return retryOrLose("action.confirm failed", e); }
        if (confirmed === "not_started") return runAfterPolicy();
        return finish(confirmToLost(action, confirmed, "after restart"));
      },
    },
    // Leave confirmation to WorkflowRunTask's single resolveEndedAction() path so transient confirm() throws are retried cleanly.
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  /** Single path turning any ended action task into an Outcome (used by normal settlement and stop/cancel). */
  async function resolveEndedAction(
    snap: Readonly<SavedRun>,
    active: Extract<NonNullable<SavedRun["activeStep"]>, { kind: "action" }>,
    rec: TaskRecord<unknown, unknown, Outcome> | undefined,
    runtime: RunRuntime,
    context: DurableContext,
    contextLabel: string,
  ): Promise<{ outcome: Outcome } | { confirmError: unknown }> {
    if (rec?.state.status === "terminal" && rec.state.outcome.result) {
      return { outcome: rec.state.outcome.result };
    }
    const step = stepOf(snap.run, active.step);
    const handler = step?.kind === "action" ? host.actions?.[step.action] : undefined;
    const why = rec?.state.status === "terminal" ? outcomeReason(rec.state.outcome) : "missing";
    if (active.started && handler && step?.kind === "action" && snap.run.current?.turn === active.turn) {
      const persistJobId = async (jobId: string) => {
        await runtime.commit(async tx => {
          const saved = (await tx.doc(doc)).runs[snap.id];
          if (saved?.activeStep?.kind === "action" && saved.activeStep.turn === active.turn) {
            saved.activeStep = { ...saved.activeStep, jobId };
          }
          return undefined;
        }, context);
      };
      try {
        const confirmed = await handler.confirm(
          makeActionInput(snap.run, snap.run.current, step),
          makeActionCtx(snap.id, active.turn, snap.run.current.inputs, runtime.signal, active.jobId, persistJobId),
        );
        return { outcome: confirmToLost(step.action, confirmed, `${contextLabel} (${why})`) };
      } catch (confirmError) {
        return { confirmError };
      }
    }
    return { outcome: { type: "lost", summary: `Action ${active.step} ${contextLabel} (${why}).` } };
  }

  async function endChildTask(taskId: TaskId, runtime: RunRuntime, context: DurableContext) {
    const rec = await runtime.getTask(taskId, context);
    if (!rec || rec.state.status === "terminal") return;
    if (rec.owner === runtime.taskId) await runtime.abortOwned(taskId, context);
    else await runtime.waitForTask(taskId, context);
  }

  async function abortOwnedWork(snap: Readonly<SavedRun>, runtime: Pick<RunRuntime, "conversation" | "ownedTasks" | "abortOwned">, context: DurableContext) {
    for (const convId of snap.allConversations) { const conv = await runtime.conversation(convId, context); if (conv) await conv.abort(context, { background: true }); }
    for (const owned of await runtime.ownedTasks(context)) await runtime.abortOwned(owned.id, context);
  }

  async function handleHookFailure(runId: string, hookName: string, turn: number, error: unknown, runtime: RunRuntime, context: DurableContext, seq: number, maxUntil?: number) {
    if (runtime.signal.aborted) throw error;
    const key = `${hookName}:${turn}`;
    const message = errorText(error);
    await commitRun(runtime, context, async (tx, tracker) => {
        const saved = (await tx.doc(doc)).runs[runId];
        if (!saved) return DONE_TERMINAL;
        const attempts = saved.hookError?.key === key ? saved.hookError.attempts + 1 : 1;
        const now = runtime.now();
        // Drain queued commands before sleeping so a stop or replan is never stalled behind hook backoff.
        if (saved.inbox.length > 0) await drainInboxInTx(tx, saved, now, tracker);
        const allowWhileStopping = hookName === "action.confirm";
        if ((saved.run.status !== "running" && !(allowWhileStopping && saved.run.status === "stopping")) || saved.run.current?.turn !== turn) {
          delete saved.hookError;
          return { status: "running", checkpoint: { phase: "step", seq: seq + 1 } };
        }
        const until = maxUntil !== undefined ? Math.min(maxUntil, now + backoffMs(attempts - 1)) : now + backoffMs(attempts - 1);
        if (attempts <= MAX_HOOK_RETRIES && (maxUntil === undefined || until > now)) {
          saved.hookError = { key, attempts, lastError: message, nextRetryAt: until };
          return sleepOnWake(saved, runtime.taskId, { phase: "step", seq: seq + 1 }, [], until);
        }
        await settleInTx(tx, saved, turn, { type: "lost", summary: `${hookName} failed: ${message}` }, now, tracker);
        return { status: "running", checkpoint: { phase: "step", seq: seq + 1 } };
      });
  }

  /** Wait for a task and for commands: a gate ends when a command comes, and either wakes the run. */
  async function waitOnTaskInTx(tx: Tx, saved: SavedRun, taskId: TaskId, runtime: RunRuntime, seq: number) {
    if (saved.inbox.length > 0) return { status: "running" as const, checkpoint: { phase: "step" as const, seq: seq + 1 } };
    const wake = ++saved.wakeSeq;
    const gateTaskId = await tx.createTask(WorkflowGateTask, { wakeKey: `wake:${wake}` }, { ownership: { kind: "task", taskId: runtime.taskId } });
    saved.wakeTarget = gateTaskId;
    if (saved.activeStep && saved.activeStep.kind !== "wait") saved.activeStep = { ...saved.activeStep, gateTaskId };
    return { status: "waiting" as const, checkpoint: { phase: "step" as const, seq: seq + 1 }, on: [taskId, gateTaskId], policy: "any" as const };
  }

  /** Post at most one unposted terminal effect or release report in this commit. Throws PostRollbackError on failure so the commit rolls back cleanly. */
  async function nextTerminalPostInTx(
    tx: Tx,
    saved: SavedRun,
    report: string | undefined,
    now: number,
  ): Promise<boolean> {
    const pendingPosts = saved.pendingEffects.filter((i): i is { key: string; effect: PostEffect } => i.effect.type === "post" && !saved.posted[i.key]);
    const releaseKey = `${saved.id}:release`;
    const needReport = Boolean(report && !saved.posted[releaseKey]);
    if (pendingPosts.length > 0) {
      const first = pendingPosts[0];
      await postInTx(tx, saved, first.effect, first.key, now);
      saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== first.key);
      return pendingPosts.length > 1 || needReport;
    }
    if (needReport && report) {
      await postInTx(tx, saved, {
        type: "post", turn: saved.run.turn, kind: saved.run.status === "finished" ? "finished" : "stopped", text: report,
      }, releaseKey, now);
    }
    return false;
  }

  function clearRunInTx(saved: SavedRun) {
    delete saved.activeStep;
    delete saved.reported;
    delete saved.hookError;
    while (saved.inbox.length > 0) {
      const cmd = saved.inbox.shift()!;
      saved.commands[cmd.callKey] = { status: "refused", message: `This run has already ${saved.run.status}.` };
    }
  }

  const WorkflowRunTask = durable.defineTask<RunTaskInput, RunCheckpoint, null>({
    name: `${host.namespace}.workflow-run`, version: 1, initial: () => ({ phase: "step", seq: 0 }),
    phases: {
      async step(task, runtime, context) {
        const { runId } = task.input;
        const { seq } = task.state.checkpoint;
        const nextStep = { status: "running" as const, checkpoint: { phase: "step" as const, seq: seq + 1 } };
        const snap = (await runtime.snapshot(doc, context))?.runs[runId];
        if (!snap) return runtime.commit(() => DONE_TERMINAL, context);

        // A task that replaces a dead one first ends what the dead one's agents were still doing. Their results belong to no turn.
        if (seq === 0) for (const id of snap.allConversations) await (await runtime.conversation(id, context))?.abort(context);

        // 1. Drain queued commands atomically.
        if (snap.inbox.length > 0) {
          return commitRun(runtime, context, async (tx, tracker) => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (!saved) return DONE_TERMINAL;
              await drainInboxInTx(tx, saved, runtime.now(), tracker);
              return nextStep;
            });
        }

        // 2. Retry failed non-terminal posts in their own commit so a throw rolls back all writes.
        const postItem = snap.pendingEffects.find(i => i.effect.type === "post" && !isTerminalPost(i.effect));
        if (postItem && postItem.effect.type === "post") {
          const postEffect = postItem.effect;
          const key = `post:${postItem.key}`;
          if (snap.hookError?.key === key && snap.hookError.nextRetryAt === undefined) {
            return runtime.commit(async tx => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (saved.inbox.length > 0) return nextStep;
              const until = runtime.now() + backoffMs((saved.hookError?.attempts ?? 1) - 1);
              if (saved.hookError) saved.hookError = { ...saved.hookError, nextRetryAt: until };
              return sleepOnWake(saved, runtime.taskId, { phase: "step", seq: seq + 1 }, [], until);
            }, context);
          }
          try {
            return await runtime.commit(async tx => {
              const saved = (await tx.doc(doc)).runs[runId];
              await postInTx(tx, saved, postEffect, postItem.key, runtime.now());
              saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== postItem.key);
              if (saved.hookError?.key === key) delete saved.hookError;
              return nextStep;
            }, context);
          } catch (error) {
            if (!(error instanceof PostRollbackError)) throw error;
            return runtime.commit(async tx => {
              const saved = (await tx.doc(doc)).runs[runId];
              const now = runtime.now();
              const attempts = (saved.hookError?.key === key ? saved.hookError.attempts : 0) + 1;
              if (attempts <= MAX_HOOK_RETRIES) {
                const until = now + backoffMs(attempts - 1);
                saved.hookError = { key, attempts, lastError: error.message, nextRetryAt: until };
                if (saved.inbox.length > 0) return nextStep;
                return sleepOnWake(saved, runtime.taskId, { phase: "step", seq: seq + 1 }, [], until);
              }
              saved.lastError = `post failed: ${error.message}`;
              if (postEffect.kind === "paused") saved.pausedAt = { turn: postEffect.turn, at: now };
              saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== postItem.key);
              if (saved.hookError?.key === key) delete saved.hookError;
              return nextStep;
            }, context);
          }
        }

        // 3. Cancel active step on stop (always drop stale cancel effects whose turn is no longer current).
        const cancelItem = snap.pendingEffects.find(i => i.effect.type === "cancel");
        if (cancelItem && cancelItem.effect.type === "cancel") {
          const { turn } = cancelItem.effect;
          if (snap.run.current?.turn !== turn) {
            return runtime.commit(async tx => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (!saved) return DONE_TERMINAL;
              saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== cancelItem.key);
              return nextStep;
            }, context);
          }
          const active = snap.activeStep;
          let outcome: Outcome = { type: "lost", summary: `Stopped at turn ${turn}.` };
          if (active?.kind === "agent" && active.turn === turn) {
            const conv = await runtime.conversation(active.conversationId, context);
            if (conv) await conv.abort(context, { background: true });
            const after = (await runtime.snapshot(doc, context))?.runs[runId];
            outcome = after?.reported?.turn === turn ? after.reported.outcome : { type: "lost", summary: `Stopped while ${active.step} was running.` };
          } else if (active?.kind === "action" && active.turn === turn) {
            if (active.gateTaskId !== undefined) await endChildTask(active.gateTaskId, runtime, context);
            await endChildTask(active.taskId, runtime, context);
            const rec = await runtime.getTask(active.taskId, context);
            const resolved = await resolveEndedAction(snap, active, rec, runtime, context, "stopped");
            if ("confirmError" in resolved) {
              return handleHookFailure(runId, "action.confirm", turn, resolved.confirmError, runtime, context, seq);
            }
            outcome = resolved.outcome;
          } else if (active) {
            outcome = { type: "lost", summary: `Stopped while ${active.step} was waiting.` };
          }
          return commitRun(runtime, context, async (tx, tracker) => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (!saved) return DONE_TERMINAL;
              saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== cancelItem.key);
              await settleInTx(tx, saved, turn, outcome, runtime.now(), tracker);
              return nextStep;
            });
        }

        // 4. Release once run is over.
        if (over(snap.run) || snap.pendingEffects.some(i => i.effect.type === "release")) {
          return runtime.commit(() => ({ status: "running", checkpoint: { phase: "release", attempt: snap.released?.attempts ?? 0 } }), context);
        }

        // 5. Drive active step (send/wait agent, wait/recover action, check wait condition).
        const active = snap.activeStep;
        if (active && snap.run.current?.turn === active.turn) {
          if (active.kind === "agent") {
            if (!active.admitted) {
              const child = await runtime.conversation(active.conversationId, context);
              if (!child) return handleHookFailure(runId, "readyAgent", active.turn, new Error(`Conversation ${active.conversationId} is missing.`), runtime, context, seq);
              const step = stepOf(snap.run, snap.run.current.step);
              if (step?.kind === "agent" && host.readyAgent) {
                try {
                  await host.readyAgent({
                    run: snap.run, assignment: snap.run.current, step, role: step.agent,
                    continuing: !!snap.run.current.continues, context, conversationId: active.conversationId,
                    ...(active.cwd ? { cwd: active.cwd } : {}),
                  });
                } catch (e) { return handleHookFailure(runId, "readyAgent", active.turn, e, runtime, context, seq); }
              }
              const prompt = brief(snap.run, snap.run.current);
              return commitRun(runtime, context, async (tx, tracker) => {
                  const saved = (await tx.doc(doc)).runs[runId];
                  if (!saved || saved.inbox.length > 0 || saved.run.status !== "running" || saved.run.current?.turn !== active.turn) {
                    if (saved && saved.inbox.length > 0) await drainInboxInTx(tx, saved, runtime.now(), tracker);
                    return nextStep;
                  }
                  await child.admit(tx, { type: "input", content: prompt, whenBusy: "followUp", requestId: `workflow:${runId}:turn:${active.turn}`, notify: { taskId: runtime.taskId, key: `turn:${active.turn}` } });
                  delete saved.hookError;
                  if (saved.activeStep?.kind === "agent" && saved.activeStep.turn === active.turn) saved.activeStep = { ...saved.activeStep, admitted: true };
                  return sleepOnWake(saved, runtime.taskId, { phase: "step", seq: seq + 1 }, [durable.SubmissionSettled.key(`turn:${active.turn}`)]);
                });
            }
            if (active.gateTaskId !== undefined) await endChildTask(active.gateTaskId, runtime, context);
            // A message that arrived as the agent ended its turn starts another run, and the step is open until that has ended too.
            let settled = await runtime.readSignal(durable.SubmissionSettled, `turn:${active.turn}`, context);
            const open: string[] = [];
            const unanswered: string[] = [];
            if (settled !== undefined) for (const { key, text } of active.messages ?? []) {
              const answered = await runtime.readSignal(durable.SubmissionSettled, key, context);
              if (answered === undefined) { open.push(text); continue; }
              settled = answered;
              if (answered.kind === "value" && answered.value.status === "unanswered") unanswered.push(text);
            }
            const child = open.length ? await runtime.conversation(active.conversationId, context) : undefined;
            if (settled !== undefined && child && snap.reported?.turn !== active.turn) {
              let waits = true;
              await runtime.commit(async tx => {
                const saved = (await tx.doc(doc)).runs[runId];
                if (saved.inbox.length > 0) return nextStep;
                // A run of the conversation is one model task after another, so the newest one says whether it is at work.
                const [newest] = (await tx.scanTasks({ conversationId: active.conversationId, kind: durable.GenerationTask.definition.name, order: "descending" }, 1)).items;
                if (newest && newest.state.status !== "terminal") return waitOnTaskInTx(tx, saved, newest.id, runtime, seq);
                if ((await tx.doc(durable.InboxDoc, active.conversationId)).items.some(item => item.mode !== "write")) {
                  // An idle conversation reads what is queued only when told to go on. Each time it takes at least the oldest
                  // input, whoever sent it, so this comes to an end.
                  await child.admit(tx, { type: "continue" });
                  return nextStep;
                }
                // Idle, with nothing left that could answer.
                waits = false;
                return undefined;
              }, context);
              if (waits) return;
            }
            unanswered.push(...open);
            if (settled !== undefined) {
              const ending = settled;
              return commitRun(runtime, context, async (tx, tracker) => {
                  const saved = (await tx.doc(doc)).runs[runId];
                  // Sent since the signals were read.
                  if (saved.activeStep?.kind === "agent" && saved.reported?.turn !== active.turn && (saved.activeStep.messages?.length ?? 0) !== (active.messages?.length ?? 0)) return nextStep;
                  const outcome: Outcome = saved.reported?.turn === active.turn ? detach(saved.reported.outcome)
                    : ending.kind === "value" && ending.value.status === "unanswered"
                      ? { type: "lost", summary: `${active.step} ended without a result (${ending.value.reason}${typeof ending.value.detail === "string" ? `: ${ending.value.detail}` : ""}).` }
                      : { type: "lost", summary: `${active.step} ended without calling finish_step.` };
                  if (outcome.type === "lost" && unanswered.length) outcome.summary += ` Nobody answered: ${unanswered.map(text => JSON.stringify(text)).join(", ")}`;
                  await settleInTx(tx, saved, active.turn, outcome, runtime.now(), tracker);
                  return nextStep;
                });
            }
            return runtime.commit(async tx => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (saved.inbox.length > 0) return nextStep;
              return sleepOnWake(saved, runtime.taskId, { phase: "step", seq: seq + 1 }, [durable.SubmissionSettled.key(`turn:${active.turn}`)]);
            }, context);
          }

          if (active.kind === "action") {
            const rec = await runtime.getTask(active.taskId, context);
            if (!rec || rec.state.status === "terminal") {
              if (active.gateTaskId !== undefined) await endChildTask(active.gateTaskId, runtime, context);
              const resolved = await resolveEndedAction(snap, active, rec, runtime, context, "task ended");
              if ("confirmError" in resolved) {
                return handleHookFailure(runId, "action.confirm", active.turn, resolved.confirmError, runtime, context, seq);
              }
              return commitRun(runtime, context, async (tx, tracker) => {
                  await settleInTx(tx, (await tx.doc(doc)).runs[runId], active.turn, resolved.outcome, runtime.now(), tracker);
                  return nextStep;
                });
            }
            if (active.gateTaskId !== undefined) await endChildTask(active.gateTaskId, runtime, context);
            return runtime.commit(async tx => waitOnTaskInTx(tx, (await tx.doc(doc)).runs[runId], active.taskId, runtime, seq), context);
          }

          // active.kind === "wait"
          const step = stepOf(snap.run, active.step);
          const handler = step?.kind === "wait" ? host.waits?.[step.wait] : undefined;
          let outcome: Outcome | undefined;
          let pollAfterMs: number | undefined;
          if (!step || step.kind !== "wait" || !handler) {
            outcome = { type: "lost", summary: `No wait verifier is registered for ${step?.kind === "wait" ? step.wait : active.step}.` };
          } else {
            const waitInput: WaitInput = { run: snap.run, assignment: snap.run.current, step, wait: step.wait, revisions: snap.run.current.inputs, ...(step.with !== undefined ? { with: step.with } : {}) };
            try {
              const res = await handler.check(waitInput, { runId, turn: active.turn, revisions: snap.run.current.inputs, deadline: active.deadline, now: runtime.now(), signal: runtime.signal });
              if (res.type === "pending") pollAfterMs = res.pollAfterMs;
              else outcome = res;
            } catch (e) {
              return handleHookFailure(runId, "wait.check", active.turn, e, runtime, context, seq, active.deadline);
            }
          }
          if (!outcome && runtime.now() >= active.deadline) outcome = { type: "returned", cause: "timeout", summary: `Wait ${step?.kind === "wait" ? step.wait : active.step} timed out.` };
          if (outcome) {
            const settled = outcome;
            return commitRun(runtime, context, async (tx, tracker) => { await settleInTx(tx, (await tx.doc(doc)).runs[runId], active.turn, settled, runtime.now(), tracker); return nextStep; });
          }
          const until = pollAfterMs !== undefined && pollAfterMs > 0 ? Math.min(active.deadline, runtime.now() + pollAfterMs) : active.deadline;
          return runtime.commit(async tx => {
            const saved = (await tx.doc(doc)).runs[runId];
            if (!saved) return DONE_TERMINAL;
            delete saved.hookError;
            if (saved.inbox.length > 0 || saved.run.status !== "running" || saved.run.current?.turn !== active.turn) return nextStep;
            if (saved.activeStep?.kind === "wait" && saved.activeStep.turn === active.turn) {
              saved.activeStep = { ...saved.activeStep, checks: active.checks + 1 };
              if (saved.activeStep.wakeSeq > active.wakeSeq) return nextStep;
            }
            return sleepOnWake(saved, runtime.taskId, { phase: "step", seq: seq + 1 }, [], until);
          }, context);
        }

        // 6. Start a queued step assignment.
        const startItem = snap.pendingEffects.find(i => i.effect.type === "start");
        if (startItem && startItem.effect.type === "start") {
          const { assignment } = startItem.effect;
          if (snap.run.status !== "running" || snap.run.current?.turn !== assignment.turn) {
            return runtime.commit(async tx => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (saved) saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== startItem.key);
              return nextStep;
            }, context);
          }
          const step = stepOf(snap.run, assignment.step);
          if (!step) {
            return commitRun(runtime, context, async (tx, tracker) => {
                const saved = (await tx.doc(doc)).runs[runId];
                saved.pendingEffects = saved.pendingEffects.filter(i => i.key !== startItem.key);
                await settleInTx(tx, saved, assignment.turn, { type: "lost", summary: `Unknown step ${assignment.step}.` }, runtime.now(), tracker);
                return nextStep;
              });
          }

          if (step.kind === "agent") {
            const existingConv = assignment.continues === true && snap.conversations[step.name] !== undefined
              ? await runtime.conversation(snap.conversations[step.name], context) : undefined;
            const continuing = existingConv !== undefined;
            if (!continuing && step.checks && snap.conversations[step.name] !== undefined) {
              const prev = await runtime.conversation(snap.conversations[step.name], context);
              if (prev) await prev.abort(context, { background: true });
            }
            let prepared;
            try { prepared = await host.prepareAgent?.({ run: snap.run, assignment, step, role: step.agent, continuing, context }); }
            catch (e) { return handleHookFailure(runId, "prepareAgent", assignment.turn, e, runtime, context, seq); }

            try {
              return await commitRun(runtime, context, async (tx, tracker) => {
                  const saved = (await tx.doc(doc)).runs[runId];
                  if (!await readyToStartInTx(tx, saved, startItem.key, assignment.turn, runtime.now(), tracker)) return nextStep;
                  if (!(saved.activeStep?.kind === "agent" && saved.activeStep.turn === assignment.turn)) {
                    const conversationId = existingConv?.id ?? (await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } })).id;
                    saved.conversations[step.name] = conversationId;
                    if (!saved.allConversations.includes(conversationId)) saved.allConversations.push(conversationId);
                    await host.configureAgent({ tx, run: snap.run, assignment, step, role: step.agent, conversationId, ...(prepared?.cwd ? { cwd: prepared.cwd } : {}), continuing, stepExtension });
                    saved.activeStep = { kind: "agent", turn: assignment.turn, step: step.name, conversationId, admitted: false, ...(prepared?.cwd ? { cwd: prepared.cwd } : {}) };
                    delete saved.reported;
                  }
                  return nextStep;
                });
            } catch (e) {
              return handleHookFailure(runId, "configureAgent", assignment.turn, e, runtime, context, seq);
            }
          }

          if (step.kind === "action") {
            return commitRun(runtime, context, async (tx, tracker) => {
                const saved = (await tx.doc(doc)).runs[runId];
                if (!await readyToStartInTx(tx, saved, startItem.key, assignment.turn, runtime.now(), tracker)) return nextStep;
                const existing = saved.activeStep?.kind === "action" && saved.activeStep.turn === assignment.turn ? saved.activeStep : undefined;
                const actionTaskId = existing?.taskId ?? await tx.createTask(WorkflowActionTask, { runId, turn: assignment.turn, stepName: step.name, action: step.action }, { ownership: { kind: "task", taskId: runtime.taskId } });
                if (!existing) saved.activeStep = { kind: "action", turn: assignment.turn, step: step.name, taskId: actionTaskId, started: false };
                return waitOnTaskInTx(tx, saved, actionTaskId, runtime, seq);
              });
          }

          return commitRun(runtime, context, async (tx, tracker) => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (!await readyToStartInTx(tx, saved, startItem.key, assignment.turn, runtime.now(), tracker)) return nextStep;
              const prev = saved.activeStep?.kind === "wait" && saved.activeStep.turn === assignment.turn ? saved.activeStep : undefined;
              saved.activeStep = { kind: "wait", turn: assignment.turn, step: step.name, deadline: prev?.deadline ?? runtime.now() + step.timeoutMs, checks: prev?.checks ?? 0, wakeSeq: prev?.wakeSeq ?? 0 };
              return nextStep;
            });
        }

        // 7. Paused: sleep on WakeSignal.
        return runtime.commit(async tx => {
          const saved = (await tx.doc(doc)).runs[runId];
          if (!saved) return DONE_TERMINAL;
          if (saved.inbox.length > 0 || saved.pendingEffects.length > 0) return nextStep;
          return sleepOnWake(saved, runtime.taskId, { phase: "step", seq: seq + 1 });
        }, context);
      },

      async release(task, runtime, context) {
        const { runId } = task.input;
        const { attempt, postAttempt = 0, postSeq = 0 } = task.state.checkpoint;
        const snap = (await runtime.snapshot(doc, context))?.runs[runId];
        if (!snap) return runtime.commit(() => DONE_TERMINAL, context);

        await abortOwnedWork(snap, runtime, context);

        let report = snap.released?.report;
        const alreadyCleaned = snap.released?.cleaned === true || snap.released?.done === true;
        if (!alreadyCleaned && host.release) {
          try {
            const released = await host.release(snap.run, context);
            if (released?.report) report = released.report;
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            const nextAttempt = attempt + 1;
            const until = runtime.now() + releaseBackoffMs(attempt);
            // After that the run ends all the same. A person has to look, and nobody would while it is only "cleaning up".
            if (nextAttempt >= MAX_RELEASE_TRIES) report = `The run's files were not cleaned up after ${nextAttempt} tries, and it will not be tried again. Last error: ${errorText(error)}`;
            else return runtime.commit(async tx => {
              const saved = (await tx.doc(doc)).runs[runId];
              if (!saved) return DONE_TERMINAL;
              saved.released = { done: false, attempts: nextAttempt, lastError: errorText(error), nextRetryAt: until };
              return { status: "sleeping", checkpoint: { phase: "release", attempt: nextAttempt }, until };
            }, context);
          }
        }
        const cleanedAttempts = alreadyCleaned ? (snap.released?.attempts ?? attempt) : attempt + 1;

        try {
          await runtime.commit(async tx => {
            const saved = (await tx.doc(doc)).runs[runId];
            if (!saved) return DONE_TERMINAL;
            // Mark cleaned in the doc BEFORE host.post (doc write, not table write) so observers see cleanup completed.
            saved.released = { done: false, cleaned: true, attempts: cleanedAttempts, ...(report ? { report } : {}) };
            const more = await nextTerminalPostInTx(tx, saved, report, runtime.now());
            if (more) {
              return { status: "running", checkpoint: { phase: "release", attempt: cleanedAttempts, postAttempt: 0, postSeq: postSeq + 1 } };
            }
            saved.released = { done: true, cleaned: true, attempts: cleanedAttempts, ...(report ? { report } : {}) };
            saved.pendingEffects = [];
            clearRunInTx(saved);
            return DONE_TERMINAL;
          }, context);
        } catch (error) {
          if (!(error instanceof PostRollbackError)) throw error;
          await runtime.commit(async tx => {
            const saved = (await tx.doc(doc)).runs[runId];
            if (!saved) return DONE_TERMINAL;
            const now = runtime.now();
            saved.lastError = `post failed: ${error.message}`;
            if (postAttempt < MAX_HOOK_RETRIES) {
              saved.released = { done: false, cleaned: true, attempts: cleanedAttempts, ...(report ? { report } : {}) };
              return { status: "sleeping", checkpoint: { phase: "release", attempt: cleanedAttempts, postAttempt: postAttempt + 1, postSeq }, until: now + backoffMs(postAttempt) };
            }
            saved.released = { done: true, cleaned: true, attempts: cleanedAttempts, ...(report ? { report } : {}) };
            saved.pendingEffects = [];
            clearRunInTx(saved);
            return DONE_TERMINAL;
          }, context);
        }
      },
    },
    // Native abort ends owned work and queues a stop for recover() so there is only ONE implementation of ending, cleanup and posting.
    async abort(task, runtime, context) {
      const { runId } = task.input;
      const snap = (await runtime.snapshot(doc, context))?.runs[runId];
      if (!snap) return runtime.commit(() => ABORT_TERMINAL, context);
      await abortOwnedWork(snap, runtime, context);
      await runtime.commit(async tx => {
        const saved = (await tx.doc(doc)).runs[runId];
        if (!saved) return ABORT_TERMINAL;
        if (!over(saved.run) && saved.run.status !== "stopping" && !saved.inbox.some(c => c.event.type === "stop")) {
          const callKey = `abort:${runtime.taskId}`;
          if (!saved.commands[callKey]) {
            saved.inbox.push({ callKey, event: { type: "stop" } });
            saved.commands[callKey] = { status: "pending" };
          }
        }
        return ABORT_TERMINAL;
      }, context);
    },
  });

  const { tools, section } = createCoordinatorTools({ durable, host, doc, runTask: WorkflowRunTask, wakeSignal: WakeSignal });
  const extension = durable.defineExtension({
    name: `${host.namespace}.workflows`, tasks: [WorkflowRunTask, WorkflowActionTask, WorkflowGateTask], tools, sections: [section],
  });

  async function wakeWait(tx: Tx, runId: string, turn: number) {
    const saved = (await tx.doc(doc)).runs[runId];
    if (saved?.run.status === "running" && saved.activeStep?.kind === "wait" && saved.activeStep.turn === turn) {
      saved.activeStep = { ...saved.activeStep, wakeSeq: saved.activeStep.wakeSeq + 1 };
      await tx.signal(saved.wakeTarget, WakeSignal, `wake:${saved.wakeSeq}`, { seq: saved.wakeSeq });
    }
  }

  async function answer(tx: Tx, input: AnswerCommandInput): Promise<CommandReceipt> {
    if (input.by?.kind !== "person" || !input.by.id) return { status: "refused", message: "Only a verified person can answer a paused run." };
    const queued = await queueCommandInTx(tx, doc, WakeSignal, input.runId, input.callKey, {
      type: "answered", turn: input.turn, by: input.by, message: input.message,
    });
    return queued ? queued.receipt : { status: "refused", message: `Unknown run: ${input.runId}` };
  }

  async function stop(tx: Tx, input: StopCommandInput) {
    return queueCommandInTx(tx, doc, WakeSignal, input.runId, input.callKey, { type: "stop" });
  }

  async function recover(session: WorkflowRecoverSession, context: DurableContext, only?: string, last = false): Promise<string[]> {
    const state = await session.snapshot(doc, context);
    const recovered: string[] = [];
    for (const saved of Object.values(state?.runs ?? {})) {
      if ((only !== undefined && saved.id !== only) || (over(saved.run) && saved.released?.done === true)) continue;
      const rec = await session.getTask(saved.taskId, context);
      // A task that Pi Durable ended stays `completing` while its wake gate sleeps. It runs no more code, so it is dead too.
      if (rec && rec.state.status !== "terminal" && rec.state.status !== "completing") continue;
      const reason = rec && (rec.state.status === "terminal" || rec.state.status === "completing")
        ? outcomeReason(rec.state.outcome) : "task missing";
      const giveUp = `Workflow tasks ended ${MAX_REVIVALS + 1} times here, so this is not tried again. Last error: ${reason}`;
      const stopping = saved.run.status === "stopping" || saved.inbox.some(c => c.event.type === "stop");
      let settledOutcome: Outcome | undefined;
      if (last) settledOutcome = { type: "lost", summary: giveUp };
      else if (!over(saved.run) && saved.run.current && !stopping) {
        const active = saved.activeStep;
        if (active?.kind === "action" && active.turn === saved.run.current.turn) {
          // Leave active action step intact so the recreated WorkflowRunTask drives it (or resolves & retries confirm() if ended).
        } else if (active?.kind === "agent" && saved.reported?.turn === saved.run.current.turn) {
          settledOutcome = saved.reported.outcome;
        } else {
          settledOutcome = { type: "lost", summary: `Workflow task ended unexpectedly (${reason}).` };
        }
      }
      // Retired before the task is replaced, so a crash in between leaves nothing that nobody looks for.
      await session.commit(async tx => { await tx.signal(saved.wakeTarget, WakeSignal, `wake:${saved.wakeSeq}`, { seq: saved.wakeSeq }); }, context);
      const runRecoverTx = (tracker: PostTracker) => session.commit(async tx => {
        const live = (await tx.doc(doc)).runs[saved.id];
        if (!live || live.taskId !== saved.taskId || (over(live.run) && live.released?.done === true)) return false;
        delete live.hookError;
        // Settle (and run host.post) BEFORE any table writes so a post that scans entries never hits ReadAfterWrite.
        if (settledOutcome && !over(live.run) && live.run.current) {
          await settleInTx(tx, live, live.run.current.turn, settledOutcome, Date.now(), tracker);
        } else if (last && over(live.run) && !live.released?.cleaned) {
          live.released = { done: false, cleaned: true, attempts: live.released?.attempts ?? 0, report: `The run's files were not cleaned up. ${giveUp}` };
        }
        const newTaskId = await tx.createTask(WorkflowRunTask, { runId: live.id }, { ownership: { kind: "conversation" }, conversationId: live.originConversationId, background: true });
        live.taskId = newTaskId;
        live.wakeTarget = newTaskId;
        return true;
      }, context);
      let did: boolean;
      try { did = await runRecoverTx({ done: false }); }
      catch (error) {
        if (!(error instanceof PostRollbackError)) throw error;
        did = await runRecoverTx({ done: true, deferError: { key: error.postKey, message: error.message } });
      }
      if (did) recovered.push(saved.id);
    }
    return recovered;
  }

  async function attach(session: WorkflowAttachSession, context: DurableContext): Promise<() => void> {
    let attached = true;
    let looking: Promise<void> | undefined;
    let again = false;
    /** Where each run was last revived, and how often in a row. */
    const revived = new Map<string, { at: string; times: number }>();

    async function look() {
      try {
        do {
          again = false;
          const runs = (await session.snapshot(doc, context))?.runs ?? {};
          for (const { id, run } of Object.values(runs)) {
            if (!attached) return;
            const at = `${run.turn} ${run.status}`;
            const before = revived.get(id);
            const times = before?.at === at ? before.times : 0;
            // The last time does not try the same again but settles it: a step is lost, a cleanup given up. The run goes on from there.
            if (times <= MAX_REVIVALS && (await recover(session, context, id, times === MAX_REVIVALS)).length) revived.set(id, { at, times: times + 1 });
          }
        } while (again && attached);
      } finally {
        // In the same step as the last check of `again`, so that nothing is asked for in between.
        looking = undefined;
      }
    }
    const start = () => {
      if (looking) { again = true; return looking; }
      return looking = look();
    };

    // First, so that no task can end between the first look and the watch.
    const observation = session.observeCommits({
      advance(publication) {
        const ended = publication.changes.some(change => change.type === "task" && change.value.kind === WorkflowRunTask.definition.name
          && (change.value.state.status === "terminal" || change.value.state.status === "completing"));
        // Only a session that has closed or failed rejects here, and it reports that itself.
        if (ended && attached) void Promise.resolve().then(start).catch(() => {});
      },
      end() { attached = false; },
    });
    const detach = () => { attached = false; observation.detach(); };
    try { await start(); } catch (error) { detach(); throw error; }
    return detach;
  }

  return { doc, extension, stepExtension, wakeWait, answer, stop, attach, recover };
}
