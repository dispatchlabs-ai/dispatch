export type OpenOptions = {
  agent: LoadedAgent;
  directory: string;
  /** The chat this store holds. Absent for the agent's own store. */
  chat?: string;
  /** Trusted local checkout. Tools run with the host user's filesystem access. */
  cwd?: string;
  /** A trusted host supplies remote execution before any local environment is considered. */
  env?: HarnessOptions["env"];
  /** Gives each chat of a `workspace: "chat"` agent its own disposable workspace. A host that supplies `env` cannot open such an agent. */
  workspace?: ChatWorkspaceSettings;
  /** Validated host repository settings for shared workflows. */
  repository?: PreparedRepository;
  /** Read-only packaged references, shared with this agent's native children. */
  definitionResources?: boolean;
  models: Models;
  execution?: "live" | "demo";
  settings?: HarnessOptions["settings"];
  now?: () => number;
  onStatus?: (state: RunnerState) => void;
  reviewActions?: import("./review-actions.js").RunReviewActions;
  /** Host adapters, shared by every conversation of this agent. */
  extensions?: Extension[];
  /** A parked owner binds discovered tools before resuming and stops on owner loss. */
  parked?: { bind(registry: ReturnType<typeof createRegistry>): void; lost(error: Error): void };
  /** Available to domain-created conversations without granting root-agent tools. */
  registryExtensions?: Extension[];
  replySink?: ReplySink;
  /** "when-idle" defers a changed definition while saved work is unfinished: that work
   * continues with its stored conversation configuration and the update applies at the next idle start. */
  updateDefinitions?: boolean | "when-idle" | "live";
  /** Return true after preserving or migrating an application-owned configuration. */
  updateConversation?: (tx: import("@earendil-works/pi-durable").Tx, id: ConversationId, setup: AgentSetup) => Promise<boolean>;
  /** The factory transfers ownership to this host. Keep each logical store single-owner. */
  storage?: StorageFactory;
  /** Maintain local state directory, .owner.lock and status.json (default: true for local SQLite, false for custom storage). */
  localState?: boolean;
  artifacts?: ArtifactOptions;
};

/** Agents opened in this process whose changed definition waits for their saved work to finish. */
export const deferredDefinitionUpdates = new Set<string>();

/** `chat` names a chat's own store. Return a different store for each chat and for the agent's own.
 * A host that cannot do that sets `refusesChats` to the reason, and a chat is then refused before anything is saved. */
export type StorageFactory = ((agent: LoadedAgent, chat?: string) => Promise<Storage>) & { refusesChats?: string };
export type StatusFile = {
  agent: string; pid: number; hostRunning: boolean; updatedAt: string;
  conversationId: number; state: RunnerState;
};

import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { Type } from "typebox";
import {
  AgentDoc, AssistantEntry, configure, createRegistry, DEFAULT_RETRY_POLICY, defineDoc, defineExtension, defineTask, defineTool, Harness,
  type AgentChange, type Conversation, type ConversationId, type Cursor, type EnvTarget, type Extension, type HarnessOptions, type Storage, type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import lockfile from "proper-lockfile";
import { nextDeadline, type LoadedAgent, type Trigger } from "./definition.js";
import { createConfiguration, definitionExtension, validateRoleExtensions, type AgentSetup } from "./configuration.js";
import { createHandoffs } from "./handoff.js";
import { createCoding } from "./coding.js";
import type { ReplySink } from "./replies.js";
import { privateStateDirectory, privateStateFiles } from "./private-state.js";
import type { Chat } from "./chat.js";
import { verifyChatIdentity } from "./store-status.js";
import { reportError, terminalText } from "./terminal-output.js";
import { evaluationEnabled, runReviewExtension } from "./run-review.js";
import { sleepingReminder } from "./reminders.js";
import { scheduleTaskKind } from "./schedules.js";
import { ArtifactStore, type ArtifactBackend, type ArtifactOptions, type createArtifacts } from "./artifacts.js";
import { compactionExtension } from "./compaction.js";
import { definitionResourcesExtension } from "./definition-resources.js";
import { selectMessageTools } from "./messages.js";
import { createChatWorkspaces, type ChatWorkspaceSettings } from "./workspace.js";
import type { PreparedRepository } from "./workflow-repository.js";
import { runAtWork, sharedWorkflowDoc, wrongTarget } from "./shared-workflows.js";
import { refusingEnvironment } from "./refusing-environment.js";

const context = BACKGROUND_CONTEXT;
let sharedImages: Promise<Awaited<ReturnType<typeof createNodePiImages>>> | undefined;
const nodeImages = () => sharedImages ??= createNodePiImages({ worker: true, idleMs: 30_000 });
export type RunnerState = {
  fingerprint: string;
  execution: string;
  hostExtensions?: string[];
  artifactVersion?: number;
  liveDefinitions?: "active" | "previous";
  cwd?: string | null;
  loopId: number | null;
  conversationId?: number;
  completed: number;
  phase: "idle" | "waiting" | "running" | "paused" | "done" | "failed" | "aborted";
  nextAt: number | null;
  last: { at: number; submissionId: number; answer: string } | null;
  error: string | null;
  pauseReason?: string | null;
};

export type StartOptions = { conversationId?: ConversationId; input?: string };

/** The first agent among this one, its delegates and its handoff target that asks for a workspace per chat. */
function workspaceAgent(agent: LoadedAgent): string | undefined {
  if (agent.workspace) return agent.id;
  for (const child of [...(agent.delegateAgents ?? []), ...(agent.handoffAgent ? [agent.handoffAgent] : [])]) {
    const found = workspaceAgent(child);
    if (found) return found;
  }
}

/** The first agent in the tree that can run a git workflow (requiring local host worktrees). */
function gitWorkflowAgent(agent: LoadedAgent): string | undefined {
  if (agent.workflowPlans || agent.sharedWorkflowDefinitions?.some(wf => wf.raw.workspace === "git")) return agent.id;
  for (const child of [...(agent.delegateAgents ?? []), ...(agent.handoffAgent ? [agent.handoffAgent] : [])]) {
    const found = gitWorkflowAgent(child);
    if (found) return found;
  }
}

export function createRuntime(namespace: string, agentConfiguration: ReturnType<typeof createConfiguration>["agentConfiguration"], Handoffs: ReturnType<typeof createHandoffs>["Handoffs"], codingEnvironment: ReturnType<typeof createCoding>["codingEnvironment"], artifacts: ReturnType<typeof createArtifacts>, progressTools: Extension) {
  const RunnerDoc = defineDoc<RunnerState>({
    kind: `${namespace}.runner`, version: 1, scope: "session",
    checkpointWhen: () => false,
    initial: () => ({
      fingerprint: "", execution: "", loopId: null, completed: 0,
      phase: "idle", nextAt: null, last: null, error: null,
    }),
  });

  const LoopControl = defineDoc<{ reason: string | null }>({
    kind: `${namespace}.loop-control`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    checkpointWhen: () => false,
    initial: () => ({ reason: null }),
  });
  const pauseLoop = defineTool({
    name: "pause_loop",
    description: "Pause continuous work after your final response only when a missing decision or access prevents all useful progress, or the user asks you to stop. Explain the concrete blocker and needed input. A completed work pass is not a reason to pause.",
    parameters: Type.Object({ reason: Type.String({ minLength: 1 }) }),
    replay: "safe",
    async execute({ reason }, api, ctx) {
      const paused = await api.commit(async tx => {
        const state = await tx.doc(RunnerDoc);
        const task = state.loopId ? await tx.task(state.loopId as TaskId) : undefined;
        if (!task || task.state.status === "terminal" || task.conversationId !== api.conversationId) return false;
        (await tx.doc(LoopControl, api.conversationId)).reason = reason;
        return true;
      }, ctx);
      return { output: [{ type: "text", text: paused ? "The loop will pause after your final response. State what input is needed." : "This conversation has no active loop." }] };
    },
  });

  type LoopInput = { trigger: Trigger; input: string; initialInput?: string; once: boolean; firstAt: number };
  type Checkpoint =
    | { phase: "sleep"; iteration: number; at: number }
    | { phase: "run"; iteration: number; at: number };

  // Keep the existing checkpoint shape so suspended 1.3 work can resume.
  // A future deadline ends this phase asleep; re-entry continues when it is due.
  const AgentLoop = defineTask<LoopInput, Checkpoint, null>({
    name: `${namespace}.agent-loop`, version: 1,
    initial: (input) => ({ phase: "sleep", iteration: 0, at: input.firstAt }),
    phases: {
      async sleep(task, runtime, ctx) {
        const checkpoint = task.state.checkpoint;
        if (checkpoint.at > runtime.now()) {
          return runtime.sleepUntil(checkpoint.at, checkpoint, ctx);
        }
        await runtime.commit(async (tx) => {
          const state = await tx.doc(RunnerDoc);
          state.phase = "running";
          state.nextAt = null;
          return { status: "running", checkpoint: { ...checkpoint, phase: "run" } };
        }, ctx);
      },
      async run(task, runtime, ctx) {
        const checkpoint = task.state.checkpoint;
        const conversation = await runtime.conversation(runtime.conversationId, ctx);
        if (!conversation) throw new Error("Agent conversation disappeared.");
        // Replaying this phase after a crash retrieves the already-admitted input.
        const submission = await conversation.submit({
          type: "input", content: checkpoint.iteration === 0 ? task.input.initialInput ?? task.input.input : task.input.input,
          requestId: `loop:${task.id}:${checkpoint.iteration}`,
          whenBusy: "followUp",
        }, ctx);
        const settled = await submission.wait(ctx);
        if (settled.status !== "done" || settled.type !== "input") {
          const message = `Agent input did not complete: ${JSON.stringify(settled)}`;
          await runtime.commit(async (tx) => {
            const state = await tx.doc(RunnerDoc);
            state.phase = "failed";
            state.error = message;
            state.nextAt = null;
            return { status: "terminal", outcome: { status: "failed", error: { message } } };
          }, ctx);
          return;
        }
        const entry = await runtime.entry(AssistantEntry, settled.answer, ctx);
        const answer = entry?.model?.[0];
        if (!answer || answer.role !== "assistant") throw new Error("Completed input has no assistant answer.");
        const text = answer.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
        const now = runtime.now();
        await runtime.commit(async (tx) => {
          const pauseReason = (await tx.doc(LoopControl, runtime.conversationId)).reason;
          const finished = task.input.once || !!pauseReason;
          const nextAt = finished ? null : nextDeadline(task.input.trigger, checkpoint.at, now);
          const state = await tx.doc(RunnerDoc);
          state.completed++;
          state.last = { at: now, submissionId: submission.id, answer: text };
          state.phase = pauseReason ? "paused" : task.input.once ? "done" : "waiting";
          state.pauseReason = pauseReason;
          state.nextAt = nextAt;
          state.error = null;
          return finished
            ? { status: "terminal", outcome: { status: "completed", result: null } }
            : { status: "running", checkpoint: { phase: "sleep", iteration: checkpoint.iteration + 1, at: nextAt! } };
        }, ctx);
      },
    },
    async abort(_task, runtime, ctx) {
      await runtime.commit(async (tx) => {
        const state = await tx.doc(RunnerDoc);
        state.phase = "aborted";
        state.nextAt = null;
        return { status: "terminal", outcome: { status: "aborted" } };
      }, ctx);
    },
  });

  const chatWorkspaces = createChatWorkspaces(namespace);
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

  async function readStatus(directory: string): Promise<StatusFile | null> {
    try {
      return JSON.parse(await readFile(join(directory, "status.json"), "utf8")) as StatusFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function openAgent(options: OpenOptions, indexedChat?: Chat): Promise<AgentHost> {
    const { agent, models } = options;
    if (agent.messages?.length && !options.extensions?.some(extension => extension.name === `${namespace}.instance-messages.${agent.id}`)) {
      throw new Error(`${agent.id} needs instance messaging. Open it through ChatService, or supply instanceMessagingExtension with the owning service.`);
    }
    // Delegated and handed-off work runs in this agent's store, with this agent's execution environment.
    const isolated = workspaceAgent(agent);
    const gitFlow = options.repository && gitWorkflowAgent(agent);
    if (gitFlow && options.env) {
      throw new Error(`${gitFlow} uses git workflows, which require local worktrees from repository.worktrees and cannot run with a custom host env.`);
    }
    if (gitFlow && isolated) {
      throw new Error(`${gitFlow} combines workspace: "chat" (on ${isolated}) with git workflows. Git workflows require local host worktrees and cannot run inside a chat workspace.`);
    }
    if (isolated && options.env) {
      throw new Error(`${isolated} selects workspace: "chat", but this host supplies its own execution environment. Remove env or the agent's workspace option.`);
    }
    if (isolated && !agent.workspace) {
      throw new Error(`${isolated} selects workspace: "chat". ${agent.id} gives it work, so ${agent.id} must select workspace: "chat" too.`);
    }
    if (isolated && !options.workspace) {
      throw new Error(`${agent.id} selects workspace: "chat". Add workspace to the host settings.`);
    }
    validateRoleExtensions(agent);
    const directory = resolve(options.directory);
    const localState = options.localState ?? options.storage === undefined;
    const cwd = options.cwd ? (options.env ? options.cwd : await realpath(resolve(options.cwd))) : undefined;
    const execution = options.execution ?? "live";
    const evaluate = evaluationEnabled();
    if (evaluate && options.storage) throw new Error("DISPATCH_EVAL=1 requires the native SQLite store.");
    const now = options.now ?? Date.now;
    let compromised: Error | undefined;
    let harness: Harness | undefined;
    let storage: Storage | undefined;
    let release: () => Promise<void> = async () => {};
    if (localState) {
      await privateStateDirectory(directory);
      // Pi's SQLite storage is single-owner. This lock protects that contract,
      // and does not limit independent agents or their native task concurrency.
      release = await lockfile.lock(directory, {
        lockfilePath: join(directory, ".owner.lock"),
        onCompromised(error) {
          compromised = error;
          options.parked?.lost(error);
          void harness?.close(context);
        },
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ELOCKED") throw new Error(`${agent.id} already has a runner owning ${directory}.`);
        throw error;
      });
    }
    let stopWatch: (() => Promise<void>) | undefined;
    let detachWorkflows: (() => void) | undefined;
    let projection = Promise.resolve();
    let projectionError: unknown;
    let closing: Promise<void> | undefined;
    let root: Conversation;
    const project = (state: RunnerState, hostRunning: boolean) => {
      const snapshot: StatusFile = {
        agent: agent.id, pid: process.pid, hostRunning,
        updatedAt: new Date().toISOString(), conversationId: state.conversationId ?? root.id, state: copy(state),
      };
      projection = projection.then(async () => {
        if (localState) {
          const temp = join(directory, "status.json.tmp");
          await writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
          await rename(temp, join(directory, "status.json"));
        }
        options.onStatus?.(snapshot.state);
      }).catch((error: unknown) => {
        if (!projectionError) reportError(`[${agent.id}] Could not publish a status snapshot:`, error);
        projectionError = error;
      });
    };
    try {
      if (localState) await privateStateFiles(directory, !options.storage);
      const registry = createRegistry();
      const loopExtension = defineExtension({ name: `${namespace}.runner`, tasks: [AgentLoop],
        tools: agent.trigger.mode === "continuous" ? [pauseLoop] : [], });
      const artifactStore: ArtifactBackend = options.artifacts?.backend?.(agent, options.chat) ?? new ArtifactStore(join(directory, "artifacts"));
      const artifactExtension = artifacts.artifactExtension(artifactStore, options.artifacts);
      const compaction = compactionExtension(namespace, () => harness!);
      const reviews = runReviewExtension({ directory, agent: agent.id, models, settings: options.settings, actions: options.reviewActions,
        model: execution === "demo" ? { provider: "faux", id: "faux-1", thinking: "off" } : agent.model }, evaluate);
      const resources = options.definitionResources ? [await definitionResourcesExtension(agent.root)] : [];
      const images = await nodeImages();
      const fitImages = createFitImagesExtension(images);
      const policy = [compaction, fitImages, ...resources, ...(evaluate ? [reviews] : [])];
      const setup = await agentConfiguration(
        agent, directory, execution === "demo", [loopExtension, ...(options.extensions ?? [])], options.replySink, cwd, [artifactExtension, ...policy], models, () => storage!,
        options.repository,
      );
      const live = options.updateDefinitions === "live";
      const role = definitionExtension(agent);
      const inherited = [...setup.configuration.extensions, role];
      const configuration = live ? { ...setup.configuration, extensions: null, instructions: null } : setup.configuration;
      const installed = setup.installed;
      let scoped = live;
      if (live) registry.install(role);
      for (const extension of new Map([...installed, reviews, ...(options.registryExtensions ?? [])].map(extension => [extension.name, extension])).values()) registry.install(extension);
      options.parked?.bind(registry);
      storage = options.storage ? await options.storage(agent, options.chat) : await openNodeSqliteStorage(join(directory, "session.sqlite"));
      if (indexedChat) {
        // Harness.open itself can rewrite interrupted tasks. Check the owned store first,
        // letting SQLite recover its WAL and a first open proceed without an identity.
        const record = await storage.findDocument({ kind: `${namespace}.chat`, scope: { kind: "session" } }, "current", context);
        if (record) verifyChatIdentity(indexedChat, await storage.document(record.id, "current", context));
        else {
          // A first open may have saved the workspace and Runner state before chat initialization.
          const docs = await storage.scanDocuments({ scope: { kind: "session" }, at: "current" }, 2, undefined, context);
          if (docs.next || docs.items.some(doc => doc.kind !== `${namespace}.runner` && doc.kind !== `${namespace}.chat-workspaces`) ||
            (await storage.scanTasks({}, 1, undefined, context)).items.length ||
            (await storage.scanSubmissions({}, 1, undefined, context)).items.length)
            throw new Error("Missing chat identity in a populated store.");
        }
      }
      const chatWorkspace = agent.workspace && options.workspace
        ? chatWorkspaces.environment(options.workspace, agent, () => harness!) : undefined;
      harness = await Harness.open(storage, {
        models, registry, now, settings: () => {
          const settings = typeof options.settings === "function" ? options.settings() : options.settings;
          // Native retry also owns interrupted requests. Keep this default here so
          // custom hosts (including remote stores) need no installation policy.
          return {
            ...settings, retry: { ...DEFAULT_RETRY_POLICY, maxRetries: Number.MAX_SAFE_INTEGER, ...settings?.retry },
            ...(scoped ? { extensions: live ? inherited : settings?.extensions ?? setup.configuration.extensions } : {}),
          };
        },
        env: async (target, ctx) => {
          // A workflow step's own folder (worktree or detached review checkout) wins over everything else that could supply one.
          const work = runAtWork(await target.read.snapshot(sharedWorkflowDoc(namespace), ctx), target.conversationId);
          if (work?.cwd) {
            const problem = wrongTarget(work.run, options.repository?.host.target);
            const env = new NodeExecutionEnv({ cwd: work.cwd });
            return problem ? refusingEnvironment(env, problem) : env;
          }
          const supplied = options.env ?? chatWorkspace;
          if (supplied) return supplied(target, ctx);
          return await codingEnvironment(target, ctx)
            ?? ((target.cwd ?? cwd) ? new NodeExecutionEnv({ cwd: (target.cwd ?? cwd)! }) : undefined);
        },
        onReport: (report) => reportError(`[${agent.id}] Pi Durable (${report.kind}):`, report.error),
      }, context);
      if (chatWorkspace) await chatWorkspaces.identify(harness, context);
      root = await harness.root(context, {
        agent: configuration, init: (tx, id) => selectMessageTools(tx, id, agent),
      });
      const existing = await harness.snapshot(RunnerDoc, context);
      if (!live && existing?.liveDefinitions) {
        // Previously configured workers can still name the live role. Keep implicit selections scoped.
        registry.install(role);
        scoped = true;
      }
      let deferred = false;
      if (existing?.fingerprint && (existing.cwd ?? null) !== (cwd ?? null)) {
        throw new Error("The saved agent belongs to a different working directory. Use the original --cwd or a separate --state-dir.");
      }
      const hostExtensions = [...(options.extensions ?? []), ...(options.registryExtensions ?? []), ...resources].map(extension => extension.name);
      const missing = existing?.hostExtensions?.filter(name => !hostExtensions.includes(name)) ?? [];
      if (missing.length) {
        throw new Error(`${agent.id}'s saved state requires ${missing.join(", ")}. Restart its host with the same adapters, then connect the client. Pending work has been preserved.`);
      }
      if (existing?.fingerprint && existing.execution !== execution) {
        throw new Error(`${agent.id}'s demo/live mode changed. Preserve this state and choose a new --state-dir.`);
      }
      if (!live && existing?.fingerprint && (existing.fingerprint !== agent.fingerprint || existing.artifactVersion !== 1)) {
        if (!options.updateDefinitions) {
          throw new Error(`${agent.id}'s definition changed. Set updateDefinitions in the host configuration when its saved work is idle, or use a new stateRoot.`);
        }
        const inspection = await harness.inspect(context);
        deferred = inspection.tasks.some(task => !sleepingReminder(namespace, task) && (task.record.kind !== scheduleTaskKind(namespace)
          || (task.record.state.status !== "terminal"
            && (task.record.state.checkpoint as { phase?: string }).phase !== "wait"))) || inspection.submissions.length > 0;
        if (deferred && options.updateDefinitions !== "when-idle") {
          throw new Error(`${agent.id} has pending work. Finish or stop that work with its previous definition before updating.`);
        }
        if (deferred) {
          deferredDefinitionUpdates.add(agent.id);
          console.warn(terminalText(`[${agent.id}] Definition changed while saved work is unfinished. Existing conversations keep their saved definition; new conversations use the updated one. Restart the host after that work finishes to update existing conversations.`));
        }
        else await harness.commit(async tx => {
          let cursor: Cursor | undefined;
          const conversations = [];
          do {
            const page = await tx.scanConversations({}, 250, cursor);
            conversations.push(...page.items);
            cursor = page.next;
          } while (cursor);
          const update = async (id: ConversationId, next: AgentSetup) => {
            if (await options.updateConversation?.(tx, id, next)) return;
            await configure(tx, id, next.configuration);
            if (next.delegate) {
              const state = await tx.doc(Handoffs, id);
              if (state.child) await update(state.child as ConversationId, next.delegate);
            }
          };
          // Keep each private child's configured agent and complete history.
          for (const conversation of conversations) {
            if (!conversation.owner) {
              await update(conversation.id, setup);
              await selectMessageTools(tx, conversation.id, agent);
            }
          }
        }, context);
      }
      // Install conversation-wide policies before scheduling resumes, preserving every
      // conversation's model, instructions, tools and existing extension order.
      await harness.commit(async tx => {
        let cursor: Cursor | undefined;
        const conversations = [];
        do {
          const page = await tx.scanConversations({}, 250, cursor);
          conversations.push(...page.items);
          cursor = page.next;
        } while (cursor);
        const policies = policy.map(extension => extension.name);
        const progressPrefix = `${progressTools.name}.`;
        const roles = new Set(installed.map(extension => extension.name).filter(name => name.startsWith(progressPrefix)));
        for (const conversation of conversations) {
          if ((live || existing?.liveDefinitions === "active") && conversation.id === root!.id) {
            if (!await options.updateConversation?.(tx, conversation.id, setup)) {
              await configure(tx, conversation.id, configuration);
              await selectMessageTools(tx, conversation.id, agent);
            }
            continue;
          }
          const state = await tx.doc(AgentDoc, conversation.id);
          const selected = state.extensions;
          const names = Array.isArray(selected) ? selected : selected?.add ?? [];
          let role = names.find(name => roles.has(name));
          if (!role) {
            // Older conversations predate role-specific progress. Named workers retain their assignment.
            const owner = conversation.owner && await tx.task(conversation.owner.taskId);
            const assigned = owner?.kind.startsWith("dispatch.delegation.") ? (owner.input as { agent?: string }).agent :
              owner?.kind === `${namespace}.handoff-anchor` ? agent.handoff?.target : undefined;
            role = assigned && roles.has(progressPrefix + assigned) ? progressPrefix + assigned : progressPrefix + agent.id;
          }
          const added = [...policies, role];
          // configure's object form replaces the selection; it does not patch it.
          state.extensions = Array.isArray(selected)
            ? [...new Set([...selected, ...added])]
            : { ...selected, add: [...new Set([...(selected?.add ?? []), ...added])],
                ...(selected?.remove ? { remove: selected.remove.filter(name => !added.includes(name)) } : {}) };
        }
      }, context);
      await root.commit(async (tx) => {
        const state = await tx.doc(RunnerDoc);
        if (!deferred) state.fingerprint = agent.fingerprint;
        state.execution = execution;
        state.cwd = cwd ?? null;
        state.hostExtensions = hostExtensions;
        state.artifactVersion = 1;
        if (scoped) state.liveDefinitions = live ? "active" : "previous";
      }, context);
      detachWorkflows = await setup.attachWorkflows?.(harness, context);
      const watch = await harness.watchDoc(RunnerDoc, context);
      if (!watch) throw new Error("Missing runner state.");
      stopWatch = async () => { await watch.stop(); };
      project(copy(watch.value!), true);
      watch.start(async call => { if (call.kind === "value" && !call.retired) project(copy(call.value), true); });
      const activeHarness = harness;
      const state = async () => copy((await activeHarness.snapshot(RunnerDoc, context))!);
      const close = () => {
        closing ??= (async () => {
          // Seal every writer in the same turn. Pi admits the final state read
          // before close and suspends invocations before any cross-store await.
          detachWorkflows?.();
          const stopped = stopWatch?.();
          const snapshot = state();
          const suspended = activeHarness.close(context);
          try {
            const [watchResult, status, closed] = await Promise.allSettled([stopped, snapshot, suspended]);
            if (closed.status === "rejected") throw closed.reason;
            if (watchResult.status === "rejected") throw watchResult.reason;
            if (status.status === "rejected") throw status.reason;
            project(status.value, false);
            await projection;
            if (projectionError) throw projectionError;
          } finally {
            await release();
          }
        })();
        return closing;
      };
      return {
        workflowsStopped: async () => { await setup.workflowsStopped?.(activeHarness, context); },
        harness: activeHarness, storage, conversation: root, configuration, state, close, artifacts: artifactStore,
        async start(once = false, options: StartOptions = {}): Promise<TaskId<null>> {
          if (compromised) throw compromised;
          if (!once && agent.trigger.mode === "manual") throw new Error(`${agent.id} is manual. Use run instead of start.`);
          const saved = await state();
          const conversation = options.conversationId
            ? await activeHarness.conversation(options.conversationId, context) : root;
          if (!conversation) throw new Error("The selected loop conversation is missing.");
          if (options.input !== undefined && !options.input.trim()) throw new Error("A loop goal must be nonempty.");
          const prior = saved.loopId ? await activeHarness.getTask(saved.loopId as TaskId<null>, context) : undefined;
          if (prior && prior.state.status !== "terminal") {
            if (prior.conversationId !== conversation.id) throw new Error(`${agent.id} already has a loop in another conversation.`);
            if (options.input !== undefined && options.input !== (prior.input as LoopInput).initialInput) {
              throw new Error("This loop already has a saved goal. Resume without a new prompt.");
            }
            if ((prior.input as LoopInput).once !== once) {
              throw new Error(`${agent.id} has unfinished ${((prior.input as LoopInput).once) ? "one-shot" : "continuous/scheduled"} work. Resume with the same command.`);
            }
            activeHarness.resume();
            return prior.id;
          }
          if (saved.phase === "paused" && !options.input) throw new Error(`Work is paused: ${saved.pauseReason}. Supply the missing input to resume.`);
          const initialInput = options.input ?? (prior?.conversationId === conversation.id
            ? (prior.input as LoopInput).initialInput : undefined);
          // A terminal failure needs an explicit new start/run. Reset the active
          // model context so a prior provider-error entry cannot poison the retry.
          if (prior?.state.status === "terminal" && prior.state.outcome.status !== "completed") {
            await conversation.reset(`Previous iteration failed. Assigned goal:\n${initialInput ?? agent.input}\n\nLast completed result:\n${saved.last?.answer ?? "(none)"}`, context);
          }
          const firstAt = now() + (!once && agent.trigger.mode === "interval" && agent.trigger.runImmediately === false ? agent.trigger.everyMs : 0);
          const id = await conversation.commit(async (tx) => {
            (await tx.doc(LoopControl, conversation.id)).reason = null;
            const id = await tx.createTask(AgentLoop, {
              trigger: agent.trigger, input: agent.input, ...(initialInput ? { initialInput } : {}), once, firstAt,
            }, { ownership: { kind: "conversation" }, background: true });
            const state = await tx.doc(RunnerDoc);
            state.loopId = id;
            state.conversationId = conversation.id;
            state.phase = "waiting";
            state.nextAt = firstAt;
            state.error = null;
            state.pauseReason = null;
            return id;
          }, context);
          activeHarness.resume();
          return id;
        },
        async wait(id: TaskId<null>) {
          const result = await activeHarness.waitForTask(id, context);
          if (compromised) throw compromised;
          if (result.state.outcome.status !== "completed") {
            throw new Error(`${agent.id} stopped: ${JSON.stringify(result.state.outcome)}`);
          }
          return state();
        },
      };
    } catch (error) {
      detachWorkflows?.();
      await stopWatch?.();
      try {
        if (harness) await harness.close(context);
        else await storage?.close(context);
      } finally { await release(); }
      throw error;
    }
  }



  return { RunnerDoc, openAgent, readStatus };
}

export type AgentHost = {
  /** After aborting the root conversation: resolves once its workflow runs have ended. */
  workflowsStopped(): Promise<void>;
  artifacts: ArtifactBackend;
  harness: Awaited<ReturnType<typeof Harness.open>>;
  storage: Storage;
  conversation: Conversation;
  configuration: AgentChange;
  state(): Promise<RunnerState>;
  close(): Promise<void>;
  start(once?: boolean, options?: StartOptions): Promise<TaskId<null>>;
  wait(id: TaskId<null>): Promise<RunnerState>;
};
