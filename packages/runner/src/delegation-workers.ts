import { inheritUsage } from "./gateway-usage.js";
import { Type } from "typebox";
import { withCancel, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry, GenerationTask, InboxDoc, LiveDoc, ToolTask, UserEntry, configure, defineDoc, defineTask, defineTool,
  type AgentChange, type ConversationId, type Cursor, type ModelRef, type SubmissionId, type SubmissionRecord,
  type TaskId, type TaskInspection, type ToolExecutionApi, type ToolExecutionResult, type ToolTaskInput, type Tx,
} from "@earendil-works/pi-durable";
import { delegationResult } from "./delegation-receipts.js";
import { recordRequestCancellation, toolOrigin } from "./request-completion.js";
import { WAIT_WAKE_TASK_KIND } from "./wait-until.js";

const WorkerCall = defineDoc<{ worker: number | null }>({
  kind: "dispatch.delegation-call", version: 1, scope: "task",
  checkpointWhen: () => false,
  initial: () => ({ worker: null }),
});
const WorkerState = defineDoc<{
  child: number; submission: SubmissionId | null; cancelled: boolean;
  correction: { requestId: string; content: string } | null;
}>({
  kind: "dispatch.delegation-worker", version: 1, scope: "task",
  checkpointWhen: () => false,
  initial: () => ({ child: 0, submission: null, cancelled: false, correction: null }),
});
type WorkerInput = {
  agent: string; task: string; sourceTool: TaskId; sourceInput?: SubmissionId; startedAt: number;
  fingerprint?: string; model?: ModelRef; thinking: string;
};

function workerKind(coordinator: string) {
  return `dispatch.delegation.${coordinator}.worker`;
}

/** Prove the assignment chain even when an earlier abort already ended a tool or worker. */
export async function exclusiveDelegations(tx: Tx, root: ConversationId, agent: string, input: SubmissionRecord,
  submissions: readonly SubmissionRecord[], tasks: readonly TaskInspection[]) {
  type Assignment = { agent: string; input: SubmissionRecord };
  const proven = new Map<ConversationId, Assignment>([[root, { agent, input }]]);

  async function workerJob(worker: TaskInspection["record"], parent: Assignment) {
    if (worker.kind !== workerKind(parent.agent) || !worker.background) return;
    const job = worker.input as WorkerInput;
    if (job.sourceInput !== parent.input.id) return;
    const tool = await tx.task(job.sourceTool);
    if (tool?.kind === ToolTask.definition.name && tool.conversationId === worker.conversationId) return job;
  }

  async function assignment(id: ConversationId): Promise<Assignment | undefined> {
    const known = proven.get(id);
    if (known) return known;
    const owner = (await tx.conversation(id))?.owner;
    if (!owner || owner.conversationId >= id) return;
    const parent = await assignment(owner.conversationId);
    const worker = await tx.task(owner.taskId);
    if (!parent || worker?.conversationId !== owner.conversationId) return;
    const job = await workerJob(worker, parent);
    if (!job) return;
    const child = await tx.submissionByRequest(id, `delegate:${job.sourceTool}`);
    if (child?.type !== "input" || !child.entry) return;
    const entry = await tx.entry(UserEntry, child.entry);
    // Either side can win admission. A matching request ID alone could be a manual submission.
    if (entry?.conversationId !== id || (entry.byTaskId !== job.sourceTool && entry.byTaskId !== worker.id)) return;
    const message = entry.model?.[0];
    if (message?.role !== "user" || message.content !== job.task) return;
    const result = { agent: job.agent, input: child };
    proven.set(id, result);
    return result;
  }

  // Every unsettled input needs a live generation. Never drain a held queue.
  if (submissions.some(item => item.status !== "placed")) return false;
  const placed = new Set(submissions.map(item => item.id));
  // Pi's task-owned work drains with its owner. Conversation-owned work (including
  // manual compaction and arbitrary background tasks) needs its own proof.
  const live = new Set<TaskId>(tasks.map(({ record }) => record.id));
  for (const { record } of tasks) {
    if (record.owner && live.has(record.owner)) continue;
    const parent = await assignment(record.conversationId);
    if (!parent) return false;
    if (record.kind === GenerationTask.definition.name) {
      const { run } = await tx.doc(LiveDoc, record.conversationId);
      if (run?.taskId !== record.id || run.first !== parent.input.entry) return false;
      if (run.afterRun) {
        if (parent.input.status !== "done") return false;
      } else if (run.inputs.length !== 1 || run.inputs[0] !== parent.input.id || !placed.delete(parent.input.id)) return false;
    } else if (record.kind === WAIT_WAKE_TASK_KIND) {
      const timer = record.input as { sourceInput?: SubmissionId; inputs?: SubmissionId[] };
      if (!record.background || timer.sourceInput !== parent.input.id || timer.inputs?.length !== 1 ||
          timer.inputs[0] !== timer.sourceInput) return false;
    } else if (!await workerJob(record, parent)) return false;
  }
  if (placed.size) return false;

  // A retry can find no live tasks at all. Recover aborted assignments by the
  // same proof, not by treating every owned conversation as this input's work.
  const requests = [input];
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanConversations({ order: "descending" }, 100, cursor);
    for (const child of page.items) {
      // Fresh delegates are created after the input that launched them.
      if (child.id <= input.id) return requests;
      const job = (await assignment(child.id))?.input;
      if (job && (job.status === "placed" || (job.status === "unanswered" && job.reason === "aborted")))
        requests.push(job);
    }
    cursor = page.next;
  } while (cursor);
  return requests;
}

/** Resolve an owned worker's original assignment and the application tool that issued it. */
export async function requireDelegatedTask(expected: { coordinator: string | readonly string[]; agent: string; tool: string },
  api: Pick<ToolExecutionApi, "conversationId" | "commit">, context: Context) {
  const assignment = await api.commit(async tx => {
    const owner = (await tx.conversation(api.conversationId))?.owner;
    const worker = owner && await tx.task(owner.taskId);
    const coordinators = typeof expected.coordinator === "string" ? [expected.coordinator] : expected.coordinator;
    if (!worker || !coordinators.some(name => worker.kind === workerKind(name))) return;
    const input = worker.input as WorkerInput;
    if (input.agent !== expected.agent || !input.sourceTool || typeof input.task !== "string") return;

    const delegate = await tx.task(input.sourceTool);
    if (delegate?.kind !== ToolTask.definition.name || delegate.conversationId !== worker.conversationId) return;
    const nested = delegate.input as ToolTaskInput;
    if (nested.kind !== "nested" || nested.call.name !== "delegate" || delegate.owner !== nested.parent) return;

    const caller = await tx.task(nested.parent);
    if (caller?.kind !== ToolTask.definition.name || caller.conversationId !== worker.conversationId) return;
    const invocation = caller.input as ToolTaskInput;
    if (invocation.kind !== "model") return;
    const message = (await tx.entry(AssistantEntry, invocation.assistant))?.model?.[0];
    if (message?.role !== "assistant" || !message.content.some(part =>
      part.type === "toolCall" && part.id === invocation.callId && part.name === expected.tool)) return;
    return { task: input.task, callerTaskId: caller.id };
  }, context);
  if (!assignment) throw new Error(`This operation requires ${expected.coordinator}'s ${expected.tool} tool to delegate to ${expected.agent}.`);
  return assignment;
}

function assignmentDraft(content: string, sourceTool: TaskId) {
  return { type: "input" as const, content, requestId: `delegate:${sourceTool}` };
}

export function createDelegationWorkers(owner: string) {
  /** A background ownership boundary lets the foreground tool yield without abandoning its child. */
  const DelegationWorker = defineTask<WorkerInput, { phase: "answer" }, ToolExecutionResult>({
    name: workerKind(owner), version: 1, initial: () => ({ phase: "answer" }),
    phases: {
      async answer(task, runtime, context) {
        const state = await runtime.snapshot(WorkerState, task.id, context);
        const child = state && await runtime.conversation(state.child as ConversationId, context);
        if (!child) throw new Error("Delegated conversation is missing.");
        const draft = assignmentDraft(task.input.task, task.input.sourceTool);
        await runtime.commit(async tx => {
          const id = await child.admit(tx, draft);
          (await tx.doc(WorkerState, task.id)).submission ??= id;
          return undefined;
        }, context);
        // Reattach for the wait; admission in the task commit gives the entry native byTaskId attribution.
        const initial = await child.submit(draft, context);
        while (true) {
          const correction = (await runtime.snapshot(WorkerState, task.id, context))?.correction;
          const pending = correction ? await child.submit({ type: "input", whenBusy: "steer", ...correction }, context) : initial;
          const submission = await pending.wait(context);
          await child.waitForIdle(context);
          const cancelled = (await runtime.snapshot(WorkerState, task.id, context))!.cancelled;
          const { sourceInput: _sourceInput, ...selection } = task.input;
          const result = await delegationResult(runtime, child.id, submission, selection, context, cancelled);
          let settled = false;
          await runtime.commit(async tx => {
            const current = await tx.doc(WorkerState, task.id);
            if (current.submission !== submission.id || current.cancelled !== cancelled) return undefined;
            settled = true;
            return { status: "terminal", outcome: { status: "completed", result } };
          }, context);
          if (settled) return;
        }
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  function settledResult(task: Awaited<ReturnType<ToolExecutionApi["getTask"]>>): ToolExecutionResult | undefined {
    if (!task || task.state.status !== "terminal") return undefined;
    const outcome = task.state.outcome;
    return outcome.status === "completed" ? outcome.result as ToolExecutionResult : {
      isError: true, output: [{ type: "text", text: `Delegated work ended ${outcome.status}; it was not completed.` }],
    };
  }

  async function waitForWorker(worker: TaskId, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
    const ready = settledResult(await api.getTask(worker, context));
    if (ready) return ready;
    const local = withCancel(context);
    const inbox = await api.watchDoc(InboxDoc, api.conversationId, local.context);
    if (!inbox) throw new Error("Parent inbox is missing.");
    let inputReady!: () => void;
    let inputFailed!: (error: unknown) => void;
    const input = new Promise<void>((resolve, reject) => { inputReady = resolve; inputFailed = reject; });
    const check = () => {
      if (inbox.value.items.some(item => item.mode !== "write")) inputReady();
    };
    inbox.start(async call => {
      if (call.kind === "failed") inputFailed(call.error);
      else check();
    });
    check();
    try {
      await Promise.race([
        api.waitForTask(worker, local.context), input,
        inbox.closed.then(end => { throw new Error(`Parent inbox watch ended: ${end.kind}`); }),
      ]);
      return await api.commit(async tx => {
        const result = settledResult(await tx.task(worker));
        if (result) return result;
        const state = await tx.doc(WorkerState, worker);
        return {
          output: [{ type: "text" as const, text: `New input is waiting. Child ${state.child} continues working; process the user's message now. Use steer_child for a correction or cancel_child when the user stops it. Keep the original request active and resume wait_for_child until its report is collected or its work is cancelled. A status question does not cancel the assignment; answer it briefly in commentary, then resume waiting. There is no automatic result notification.` }],
          details: { conversationId: state.child, workerTaskId: worker, state: "input_pending" },
        };
      }, context);
    } finally {
      local.cancel();
      await inbox.stop();
    }
  }

  async function runDelegationWorker(agent: string, task: string, configuration: AgentChange | undefined,
    api: ToolExecutionApi, context: Context, fingerprint?: string): Promise<ToolExecutionResult> {
    const parent = await api.agent(context);
    const cwd = configuration ? api.env?.cwd ?? parent.cwd : undefined;
    const worker = await api.commit(async tx => {
      const call = await tx.doc(WorkerCall, api.taskId);
      if (call.worker !== null) return call.worker as TaskId;
      const id = await tx.createTask(DelegationWorker, {
        agent, task, sourceTool: api.taskId, startedAt: api.now(), thinking: configuration?.thinkingLevel ?? parent.thinkingLevel,
        ...await toolOrigin(tx, api, configuration ? "delegate" : "clone_agent"),
        ...(configuration?.model ?? parent.model ? { model: configuration?.model ?? parent.model } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      }, { ownership: { kind: "conversation" }, background: true });
      const child = await tx.createConversation({ ownership: { kind: "task", taskId: id } });
      await inheritUsage(tx, parent, api.conversationId, child.id);
      if (configuration) await configure(tx, child.id, { ...configuration, cwd });
      (await tx.doc(WorkerState, id)).child = child.id;
      call.worker = id;
      return id;
    }, context);
    const ready = settledResult(await api.getTask(worker, context));
    if (ready) return ready;
    const childId = await api.commit(async tx =>
      (await tx.scanConversations({ ownerTaskId: worker }, 1)).items[0]?.id, context);
    const child = childId && await api.conversation(childId, context);
    if (!child) throw new Error("Delegated conversation is missing.");
    // Admit the assignment before a queued parent correction can release this tool.
    await api.commit(async tx => {
      if ((await tx.task(worker))?.state.status === "terminal") return;
      const id = await child.admit(tx, assignmentDraft(task, api.taskId));
      (await tx.doc(WorkerState, worker)).submission ??= id;
    }, context);
    await api.details({ agent, conversationId: child.id, workerTaskId: worker }, context);
    return waitForWorker(worker, api, context);
  }

  async function ownedWorker(childId: number, api: ToolExecutionApi, context: Context) {
    const worker = await api.commit(async tx => {
      const child = await tx.conversation(childId as ConversationId);
      const owner = child?.owner;
      const task = owner && await tx.task(owner.taskId);
      if (owner?.conversationId !== api.conversationId || task?.kind !== DelegationWorker.definition.name)
        throw new Error("This is not a child delegated by this conversation.");
      return task.id;
    }, context);
    const child = await api.conversation(childId as ConversationId, context);
    if (!child) throw new Error("Delegated conversation is missing.");
    return { worker, child };
  }

  const childParameter = Type.Integer({ minimum: 1, description: "Native child conversationId returned by delegate or clone_agent." });
  const delegationWorkerTools = [
    defineTool({
      name: "wait_for_child",
      description: "Resume waiting for your delegated child without polling or starting another assignment. New user input releases the wait; it does not stop the child. Completion is a worker report, not acceptance of its work.",
      parameters: Type.Object({ conversationId: childParameter }), replay: "safe",
      async execute({ conversationId }, api, context) {
        const { worker } = await ownedWorker(conversationId, api, context);
        return waitForWorker(worker, api, context);
      },
    }),
    defineTool({
      name: "steer_child",
      description: "Send a correction or additional context to your still-running delegated child. It reaches the child at its next native boundary. Admission does not prove the correction was applied. Wait for its final report; do not poll.",
      parameters: Type.Object({ conversationId: childParameter, message: Type.String({ minLength: 1 }) }), replay: "safe",
      async execute({ conversationId, message }, api, context) {
        const { worker, child } = await ownedWorker(conversationId, api, context);
        const submissionId = await api.commit(async tx => {
          const existing = await tx.submissionByRequest(child.id, `delegate-steer:${api.taskId}`);
          if (existing) return existing.id;
          const task = await tx.task(worker);
          if (task?.state.status === "terminal") throw new Error("This child has ended; delegate a new assignment.");
          const state = await tx.doc(WorkerState, worker);
          if (state.cancelled) throw new Error("This child has been cancelled; delegate a new assignment.");
          const id = await child.admit(tx, { type: "input", content: message, whenBusy: "steer", requestId: `delegate-steer:${api.taskId}` });
          state.submission = id;
          state.correction = { requestId: `delegate-steer:${api.taskId}`, content: message };
          return id;
        }, context);
        return { output: [{ type: "text", text: `Correction admitted to child ${conversationId} as submission ${submissionId}.` }] };
      },
    }),
    defineTool({
      name: "cancel_child",
      description: "Cancel your delegated child's work and its owned descendants when the user stops or replaces the assignment. Waits for native cancellation to drain; returns only after its work has stopped. Does not cancel sibling children.",
      parameters: Type.Object({ conversationId: childParameter }), replay: "safe",
      async execute({ conversationId }, api, context) {
        const { worker, child } = await ownedWorker(conversationId, api, context);
        await api.commit(async tx => {
          if ((await tx.task(worker))?.state.status !== "terminal")
            (await tx.doc(WorkerState, worker)).cancelled = true;
        }, context);
        await recordRequestCancellation(api, child.id, context);
        await child.abort(context, { background: true });
        await recordRequestCancellation(api, child.id, context);
        await api.waitForTask(worker, context);
        return { output: [{ type: "text", text: `Child ${conversationId} and its owned work have stopped. Remaining work was not completed.` }] };
      },
    }),
  ];
  return { task: DelegationWorker, tools: delegationWorkerTools, run: runDelegationWorker };
}
