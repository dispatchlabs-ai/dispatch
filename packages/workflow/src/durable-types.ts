import type {
  ConversationHandle, ConversationId, ConversationIdle, defineDoc, defineExtension, defineSignal, defineTask,
  defineTool, EntryId, Extension, GenerationTask, Harness, hook, hookTask, InboxDoc, SessionDocToken,
  SubmissionSettled, TaskId, ToolTask, Tx, UserEntry,
} from "@earendil-works/pi-durable";
import type { ActionStep, AgentStep, Catalog, Json, WaitStep } from "./definition.js";
import type { Policy } from "./policy.js";
import type { Actor, Assignment, Effect, Event, Evidence, Limits, Outcome, Run } from "./run.js";

/** Context accepted by Pi Durable operations, derived without importing Chord. */
export type DurableContext = Parameters<ConversationHandle["waitForIdle"]>[0];
/** What `recover()` and `attach()` need of an open harness. */
export type WorkflowRecoverSession = Pick<Harness, "snapshot" | "getTask" | "commit">;
export type WorkflowAttachSession = WorkflowRecoverSession & Pick<Harness, "observeCommits">;

/** Pi Durable functions and tokens supplied by the host so only one copy of Pi Durable runs. */
export type DurableApi = {
  readonly defineDoc: typeof defineDoc;
  readonly defineTask: typeof defineTask;
  readonly defineSignal: typeof defineSignal;
  readonly defineTool: typeof defineTool;
  readonly defineExtension: typeof defineExtension;
  readonly hook: typeof hook;
  readonly hookTask: typeof hookTask;
  readonly GenerationTask: typeof GenerationTask;
  readonly ToolTask: typeof ToolTask;
  readonly SubmissionSettled: typeof SubmissionSettled;
  readonly InboxDoc: typeof InboxDoc;
  readonly UserEntry: typeof UserEntry;
  readonly ConversationIdle?: typeof ConversationIdle;
};

export type AgentPreparation = { readonly run: Run; readonly assignment: Assignment; readonly step: AgentStep; readonly role: string; readonly continuing: boolean; readonly context: DurableContext };
export type AgentConfiguration = { readonly tx: Tx; readonly run: Run; readonly assignment: Assignment; readonly step: AgentStep; readonly role: string; readonly conversationId: ConversationId; readonly cwd?: string; readonly continuing: boolean; readonly stepExtension: Extension };
export type ProducerHandoverInput = { readonly run: Run; readonly assignment: Assignment; readonly step: AgentStep; readonly artifact: string; readonly cwd?: string; readonly context: DurableContext };
export type ProducerHandover = { readonly revision: string } | { readonly problem: string };

export type ActionInput = { readonly run: Run; readonly assignment: Assignment; readonly step: ActionStep; readonly action: string; readonly revisions: Readonly<Record<string, string>>; readonly with?: Json };
export type ActionContext = {
  readonly runId: string; readonly turn: number; readonly revisions: Readonly<Record<string, string>>; readonly signal: AbortSignal;
  readonly jobId: string | undefined;
  saveJobId(jobId: string): Promise<void>;
};
export type ActionConfirmation = Outcome | "not_started" | "unknown";
export type ActionHandler = { run(input: ActionInput, ctx: ActionContext): Promise<Outcome>; confirm(input: ActionInput, ctx: ActionContext): Promise<ActionConfirmation> };

export type WaitInput = { readonly run: Run; readonly assignment: Assignment; readonly step: WaitStep; readonly wait: string; readonly revisions: Readonly<Record<string, string>>; readonly with?: Json };
export type WaitContext = { readonly runId: string; readonly turn: number; readonly revisions: Readonly<Record<string, string>>; readonly deadline: number; readonly now: number; readonly signal: AbortSignal };
export type WaitCheck = Outcome | { readonly type: "pending"; readonly pollAfterMs?: number };
export type WaitHandler = { check(input: WaitInput, ctx: WaitContext): Promise<WaitCheck> };

export type PolicyCheck = { readonly policy: Policy | undefined; readonly artifact: string; readonly verify?: (evidence: Evidence, revision: string) => string | undefined };
export type PostEffect = Extract<Effect, { type: "post" }>;
export type PostContext = { readonly tx: Tx; readonly conversationId: ConversationId; readonly key: string };
export type PausedRecord = { readonly turn: number; readonly entryId?: EntryId; readonly at: number };
export type VerifyPersonInput = { readonly tx: Tx; readonly conversationId: ConversationId; readonly run: Run; readonly pausedAt?: PausedRecord };
export type VerifiedPerson = {
  readonly by: Extract<Actor, { kind: "person" }>;
  /** Exact text of the person's message that the host accepted. */
  readonly words?: string;
  /** Entry id of the accepted person message, so the same message can only answer one pause. */
  readonly entryId?: EntryId;
};
export type ReleaseResult = { readonly report?: string } | void;

export type WorkflowHost = {
  readonly namespace: string;
  readonly catalog: Catalog;
  /** What runs of this host may change, such as `owner/name#main`. Saved with each run when it starts. */
  readonly target?: string;
  readonly workflows?: Readonly<Record<string, unknown>>;
  readonly limits?: Partial<Limits>;
  author?(conversationId: ConversationId, context: DurableContext): Actor | Promise<Actor>;
  prepareAgent?(input: AgentPreparation): Promise<{ readonly cwd?: string } | void>;
  configureAgent(input: AgentConfiguration): void | Promise<void>;
  /** Resolves once a step's conversation may get its first message. Must be idempotent. */
  readyAgent?(input: AgentPreparation & { readonly conversationId: ConversationId; readonly cwd?: string }): Promise<void>;
  handOver?(input: ProducerHandoverInput): Promise<ProducerHandover>;
  readonly actions?: Readonly<Record<string, ActionHandler>>;
  readonly waits?: Readonly<Record<string, WaitHandler>>;
  policy?(action: string, input: ActionInput): PolicyCheck | null | undefined | Promise<PolicyCheck | null | undefined>;
  post?(run: Run, effect: PostEffect, ctx: PostContext): EntryId | void | Promise<EntryId | void>;
  release?(run: Run, context: DurableContext): Promise<ReleaseResult>;
  verifyPerson(input: VerifyPersonInput): VerifiedPerson | undefined | Promise<VerifiedPerson | undefined>;
};

export type QueuedEffect = { readonly key: string; readonly effect: Effect };
export type ActiveStep =
  | { readonly kind: "agent"; readonly turn: number; readonly step: string; readonly conversationId: ConversationId; readonly admitted: boolean; readonly cwd?: string;
      /** The messages sent to this turn, by the signal that says they were answered. The step is open until each was. */
      readonly messages?: { readonly key: string; readonly text: string }[];
      /** Ends when a command comes while the run waits for the conversation to answer the messages. */
      readonly gateTaskId?: TaskId<null> }
  | { readonly kind: "action"; readonly turn: number; readonly step: string; readonly taskId: TaskId<Outcome>; readonly started: boolean; readonly jobId?: string; readonly gateTaskId?: TaskId<null> }
  | { readonly kind: "wait"; readonly turn: number; readonly step: string; readonly deadline: number; readonly checks: number; readonly wakeSeq: number };
export type ReportedStep = { readonly turn: number; readonly callTaskId: TaskId; readonly outcome: Outcome };
export type CommandEvent = Extract<Event, { type: "answered" | "replanned" | "stop" }>;
export type PendingCommand = { readonly callKey: string; readonly event: CommandEvent };
export type CommandReceipt = { readonly status: "pending" } | { readonly status: "done"; readonly message: string } | { readonly status: "refused"; readonly message: string };
export type HookErrorRecord = { readonly key: string; readonly attempts: number; readonly lastError: string; readonly nextRetryAt?: number };
export type ReleaseRecord = { readonly done: boolean; /** host.release has ended, because it succeeded or was given up. */ readonly cleaned?: boolean; readonly attempts: number; readonly lastError?: string; readonly nextRetryAt?: number; readonly report?: string };

export type SavedRun = {
  id: string; callTaskId: TaskId; taskId: TaskId<null>; wakeTarget: TaskId; originConversationId: ConversationId;
  name?: string; run: Run; effectSeq: number; pendingEffects: QueuedEffect[]; wakeSeq: number;
  inbox: PendingCommand[]; commands: Record<string, CommandReceipt>;
  conversations: Record<string, ConversationId>; allConversations: ConversationId[];
  activeStep?: ActiveStep; reported?: ReportedStep; posted: Record<string, true>;
  pausedAt?: PausedRecord; lastAnsweredEntryId?: EntryId; released?: ReleaseRecord; hookError?: HookErrorRecord; lastError?: string;
};
export type WorkflowDocState = { last: number; runs: Record<string, SavedRun> };

export type AnswerCommandInput = { readonly runId: string; readonly turn: number; readonly by: Extract<Actor, { kind: "person" }>; readonly message: string; readonly callKey: string };
export type StopCommandInput = { readonly runId: string; readonly callKey: string };

export type WorkflowBundle = {
  readonly doc: SessionDocToken<WorkflowDocState>;
  readonly extension: Extension;
  readonly stepExtension: Extension;
  wakeWait(tx: Tx, runId: string, turn: number): Promise<void>;
  /** Queue a verified person's answer directly (without going through an agent tool or `verifyPerson`), once per `callKey`. */
  answer(tx: Tx, input: AnswerCommandInput): Promise<CommandReceipt>;
  /** Queue a stop directly (without going through an agent tool), once per `callKey`, returning the run's task id and command receipt. */
  stop(tx: Tx, input: StopCommandInput): Promise<{ readonly taskId: TaskId<null>; readonly receipt: CommandReceipt } | undefined>;
  /**
   * Keep the runs of an open harness alive: now, and whenever Pi Durable ends a run's task while the run is not over.
   * A host calls it once per open harness. The result stops it, as closing the harness does.
   */
  attach(session: WorkflowAttachSession, context: DurableContext): Promise<() => void>;
  /** One look, for tests; hosts use `attach()`. Finds runs whose task Pi Durable ended while the run or cleanup was unfinished, and revive or pause them with the reason. */
  recover(session: WorkflowRecoverSession, context: DurableContext): Promise<string[]>;
};

export const MAX_HOOK_RETRIES = 2;
export const backoffMs = (attempt: number) => Math.min(300_000, 1_000 * 2 ** Math.min(attempt, 9));
/** Six tries of a cleanup, some two minutes in all. */
export const MAX_RELEASE_TRIES = 6;
export const releaseBackoffMs = (attempt: number) => 4_000 * 2 ** attempt;
/** How many tasks in a row may die at the same point of a run before `attach()` ends that point instead of trying on. */
export const MAX_REVIVALS = 5;
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

const str = (description: string) => ({ type: "string", minLength: 1, description }) as const;
const obj = <P extends Record<string, object>>(properties: P, required?: readonly (keyof P & string)[]) =>
  ({ type: "object", properties, ...(required ? { required } : {}), additionalProperties: false }) as const;

export const wakeSignalSchema = obj({ seq: { type: "integer", minimum: 1 } }, ["seq"]);
export const finishStepSchema = obj({
  result: { type: "string", enum: ["done", "changes", "blocked"], description: "done: complete/pass; changes: check findings; blocked: need a person." },
  summary: str("Outcome, evidence, and every finding for the next step (or what you need from a person if blocked)."),
}, ["result", "summary"]);
export const startWorkflowSchema = obj({
  workflow: str("Name of a predefined workflow."),
  definition: { type: "object", description: "A full workflow definition (description, workspace, artifacts, steps, replan)." },
  request: str("The complete request for the workflow run."),
}, ["request"]);
export const workflowStatusSchema = obj({ run: str("Run id to inspect. Omit to list runs in this session.") });
export const messageWorkflowSchema = obj({ run: str("The run id."), message: str("Message for a running step, or a verified person's answer to a paused run.") }, ["run", "message"]);
export const changePlanSchema = obj({
  run: str("The run id."), base: str("Digest of the current plan this change is based on."),
  definition: { type: "object", description: "The replacement workflow definition." }, reason: str("Why the plan is changing."),
}, ["run", "base", "definition", "reason"]);
export const stopWorkflowSchema = obj({ run: str("The run id.") }, ["run"]);
