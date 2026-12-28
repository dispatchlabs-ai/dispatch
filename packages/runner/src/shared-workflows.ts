import {
  configure,
  ConversationIdle,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  SubmissionSettled,
  ToolTask,
  UserEntry,
  type AgentChange,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
  type SessionDocToken,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import { DefinitionError, planOf, readDefinition, type Catalog, type Run } from "@dispatch/workflow";
import {
  createWorkflows,
  type DurableApi,
  type SavedRun,
  type WaitHandler,
  type WorkflowBundle,
  type WorkflowDocState,
  type WorkflowHost,
} from "@dispatch/workflow/durable";
import { repositoryCatalog } from "@dispatch/workflow/repository";
import { assignUsageWork, usageWork } from "./gateway-usage.js";
import { createReplies, replyDestination, type ReplyDestination, type ReplySink } from "./replies.js";
import type { SharedWorkflowDefinition } from "./workflow-definition.js";
import type { PreparedRepository } from "./workflow-repository.js";

const durableApi: DurableApi = {
  defineDoc,
  defineTask,
  defineSignal,
  defineTool,
  defineExtension,
  hook,
  hookTask,
  GenerationTask,
  ToolTask,
  SubmissionSettled,
  InboxDoc,
  UserEntry,
  ConversationIdle,
};

/** People see the opening paragraph of a step's update. The next step receives everything. */
const opening = (text: string) => text.trim().split(/\n\s*\n/, 1)[0];

const sharedDocs = new Map<string, SessionDocToken<WorkflowDocState>>();

/** Session document holding shared workflow runs for a Runner namespace. */
export function sharedWorkflowDoc(namespace: string): SessionDocToken<WorkflowDocState> {
  let token = sharedDocs.get(namespace);
  if (!token) {
    token = defineDoc<WorkflowDocState>({
      kind: `${namespace}.workflow.workflows`,
      version: 1,
      scope: "session",
      checkpointWhen: () => false,
      initial: () => ({ last: 0, runs: {} }),
    });
    sharedDocs.set(namespace, token);
  }
  return token;
}

const predefinedStartSchema = {
  type: "object",
  properties: {
    workflow: { type: "string", minLength: 1, description: "Name of a predefined workflow." },
    request: { type: "string", minLength: 1, description: "The complete request for the workflow run." },
  },
  required: ["workflow", "request"],
  additionalProperties: false,
} as const;

const combinedRunSchema = {
  anyOf: [
    { type: "string", minLength: 1 },
    { type: "integer", minimum: 1 },
  ],
  description: "Run id: integer (1, 2, ...) for legacy workflows, or string (r1, r2, ...) for artifact workflows.",
} as const;

const combinedMessageSchema = {
  type: "object",
  properties: {
    run: combinedRunSchema,
    message: { type: "string", minLength: 1, description: "Message for a running step, or a verified person's answer to a paused run." },
  },
  required: ["run", "message"],
  additionalProperties: false,
} as const;

const combinedStopSchema = {
  type: "object",
  properties: {
    run: combinedRunSchema,
  },
  required: ["run"],
  additionalProperties: false,
} as const;

const timeWait: WaitHandler = {
  async check(input, ctx) {
    let target = ctx.deadline;
    if (input.with !== undefined) {
      if (!input.with || typeof input.with !== "object" || Array.isArray(input.with) || !Object.hasOwn(input.with, "until")) {
        return { type: "blocked", summary: "wait: time accepts no settings or { until: <ISO timestamp or epoch ms> }." };
      }
      const raw = (input.with as { until: unknown }).until;
      if (typeof raw === "number" && Number.isFinite(raw)) {
        target = raw;
      } else if (typeof raw === "string") {
        const parsed = Date.parse(raw);
        if (!Number.isFinite(parsed)) {
          return { type: "blocked", summary: `Invalid wait time: ${raw}` };
        }
        target = parsed;
      } else {
        return { type: "blocked", summary: "wait.with.until must be an ISO timestamp or epoch milliseconds." };
      }
    }
    if (ctx.now >= target) {
      return { type: "done", summary: `Waited until ${new Date(target).toISOString()}.` };
    }
    return { type: "pending", pollAfterMs: Math.max(1, target - ctx.now) };
  },
};

/** The run whose agent step works in this conversation. */
export function runAtWork(state: Readonly<WorkflowDocState> | undefined, conversationId: number) {
  for (const saved of Object.values(state?.runs ?? {})) {
    const active = saved.activeStep;
    if (active?.kind === "agent" && active.conversationId === conversationId) return { run: saved.run, cwd: active.cwd };
  }
}

/** Why a run must not go on under the current settings, or nothing. Its folder belongs to the repository it started with. */
export function wrongTarget(run: Run, target: string | undefined): string | undefined {
  if (!planOf(run).definition.workspace || run.target === target) return;
  return `This run works on ${run.target}, but ${target ? `the settings are now for ${target}` : "this host's settings name no repository"}. Set them back to finish it, or stop it.`;
}

/** One line about a run, for its starter's prompt and for a list of runs. */
function describeRun({ id, name, run }: SavedRun): string {
  const detail = run.paused ? `paused at ${run.paused.step} (${run.paused.cause}): ${run.paused.reason}`
    : run.current ? `${run.status} on ${run.current.step} (turn ${run.current.turn})` : run.status;
  return `- ${id}${name ? ` (${name})` : ""}: ${detail} [plan ${planOf(run).digest}]`;
}

function errorToolResult(text: string) {
  return { output: [{ type: "text" as const, text }], isError: true };
}

/** Extract the exact text written by a person for a `${namespace}.message` entry. */
export function personMessageWords(entry: EntryRecord): string {
  const data = entry.data as { text?: unknown } | undefined;
  if (typeof data?.text === "string") return data.text;
  const content = entry.model?.[0]?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
  }
  return "";
}

type VerifiedPerson = NonNullable<Awaited<ReturnType<WorkflowHost["verifyPerson"]>>>;
type StepAgentSetup = AgentChange & { extensions: readonly Extension[] };
type StarterPolicy = {
  owner: string;
  workflows: Record<string, unknown>;
  catalog: Catalog;
  allowPlans: boolean;
  progressNotes: boolean;
  parentUsageExtension?: Extension;
};

export type SharedWorkflowStarterOptions = {
  owner: string;
  workflows: SharedWorkflowDefinition[];
  agents: ReadonlyMap<string, StepAgentSetup>;
  progressNotes: boolean;
  allowPlans: boolean;
  /** The store's own agent. It may also see and stop runs that the agents below it started. */
  root: boolean;
  parentUsageExtension?: Extension;
};

export type SharedWorkflowLayer = {
  readonly used: boolean;
  readonly doc: SessionDocToken<WorkflowDocState>;
  readonly runtimeExtension: Extension | undefined;
  readonly stepExtension: Extension | undefined;
  readonly attach: WorkflowBundle["attach"] | undefined;
  /** After the whole conversation was aborted: resolves once each of its runs has ended and its cleanup was tried. */
  stopped(harness: Pick<Harness, "watchDoc">, context: Parameters<ToolExecutionApi["agent"]>[0]): Promise<void>;
  addStarter(options: SharedWorkflowStarterOptions): Extension;
};

/**
 * Create ONE shared `@dispatch/workflow` runtime layer per store so multiple agents in a delegation tree
 * share one task/step registration while each enforces its own workflow list, allowed step agents and `workflowPlans`.
 */
export function createSharedWorkflowLayer(options: {
  namespace: string;
  defaultCwd?: string;
  repository?: PreparedRepository;
  sink?: ReplySink;
}): SharedWorkflowLayer {
  const { namespace, defaultCwd, repository, sink } = options;
  const workflowNamespace = `${namespace}.workflow`;
  const repoHost = repository?.host;
  const { publishReply } = createReplies(namespace);

  const allAgentNames = new Set<string>();
  const allStepAgents = new Map<string, StepAgentSetup>();
  const allPredefined: Record<string, unknown> = {};
  const starters = new Map<string, StarterPolicy>();
  const callerByConversation = new Map<ConversationId, string>();

  const makeCatalog = (agents: ReadonlySet<string>, withRepository = !!repoHost): Catalog => ({
    agents,
    waits: new Set(["time"]),
    actions: new Set(withRepository ? repositoryCatalog.actions : []),
    artifacts: new Set(withRepository ? repositoryCatalog.artifacts : []),
    ...(withRepository ? { workspaces: repositoryCatalog.workspaces } : {}),
    needWorkspace: repositoryCatalog.needWorkspace,
  });

  // Cache replyDestination per commit transaction so multiple posts in one commit never read tables after appending entries.
  const txDestinations = new WeakMap<Tx, Promise<ReplyDestination | undefined>>();
  const destinationFor = (tx: Tx, conversationId: Parameters<typeof replyDestination>[1]) => {
    let pending = txDestinations.get(tx);
    if (!pending) {
      pending = replyDestination(tx, conversationId, namespace);
      txDestinations.set(tx, pending);
    }
    return pending;
  };

  /** Who starts a run, saved under the tool call before the run exists, so its first step already finds it. */
  const StarterDoc = defineDoc<{ byCall: Record<string, { owner: string; work?: string }> }>({
    kind: `${workflowNamespace}.starters`,
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ byCall: {} }),
  });

  const starterOf = async (tx: Tx, runId: string) => {
    const saved = (await tx.doc(bundle!.doc)).runs[runId];
    return saved && (await tx.doc(StarterDoc)).byCall[saved.callTaskId];
  };
  const needsRepository = (run: Run) => {
    const problem = wrongTarget(run, undefined);
    if (problem) throw new Error(problem);
  };

  let bundle: WorkflowBundle | undefined;
  let runtimeExtension: Extension | undefined;
  let stepExtension: Extension | undefined;

  function ensureBundle(): WorkflowBundle {
    if (bundle) return bundle;
    const host: WorkflowHost = {
      namespace: workflowNamespace,
      catalog: makeCatalog(allAgentNames),
      workflows: allPredefined,
      author: (conversationId) => ({ kind: "agent", role: callerByConversation.get(conversationId) ?? "workflow" }),
      ...(repoHost ? {
        target: repoHost.target,
        prepareAgent: input => repoHost.prepareAgent(input),
        handOver: input => repoHost.handOver(input),
        actions: repoHost.actions,
        policy: (action, input) => repoHost.policy(action, input),
        release: (run, context) => repoHost.release(run, context),
      } : {
        prepareAgent: async ({ run }) => needsRepository(run),
        handOver: async ({ run, artifact }) => {
          needsRepository(run);
          return { problem: `This host cannot read ${artifact}.` };
        },
        release: async run => planOf(run).definition.workspace
          ? { report: `The branch workflow/${run.key} and its worktree were left as they are, because this run belongs to ${run.target} and this host's settings name no repository.` } : undefined,
      }),
      waits: { time: timeWait },
      async configureAgent({ tx, run, role, conversationId, cwd, continuing, stepExtension }) {
        const setup = allStepAgents.get(role);
        if (!setup) throw new Error(`Unknown workflow agent: ${role}`);
        const meta = await starterOf(tx, run.id);
        const starter = meta ? starters.get(meta.owner) : undefined;
        if (!continuing && starter?.parentUsageExtension) {
          const origin = (await tx.doc(bundle!.doc)).runs[run.id]?.originConversationId ?? ROOT_CONVERSATION_ID;
          const work = meta?.work ?? await usageWork(tx, origin);
          await assignUsageWork(tx, { extensions: [starter.parentUsageExtension] } as never, conversationId, work);
        }
        const effectiveCwd = cwd ?? setup.cwd ?? defaultCwd;
        // A step assigned its own folder (e.g. git worktree or detached review checkout) must stay in it,
        // not switch repositories with select_repository.
        const stepBaseExtensions = cwd
          ? setup.extensions.filter(ext => ext.name !== `${namespace}.coding-workspace`)
          : setup.extensions;
        await configure(tx, conversationId, {
          ...setup,
          extensions: [...stepBaseExtensions, stepExtension] as never,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        });
      },
      async post(run, effect, ctx) {
        const meta = await starterOf(ctx.tx, run.id);
        const progressNotes = meta ? (starters.get(meta.owner)?.progressNotes ?? true) : true;
        if (effect.kind === "progress" && !progressNotes) return;
        const destination = await destinationFor(ctx.tx, ctx.conversationId);
        const author = (await ctx.tx.doc(bundle!.doc)).runs[run.id]?.name ?? "workflow";
        return publishReply(ctx.tx, ctx.conversationId, author, opening(effect.text), `workflow:${ctx.key}`, sink, destination);
      },
      async verifyPerson({ tx, conversationId, pausedAt }) {
        const entry = pausedAt?.entryId;
        if (entry === undefined) return undefined;
        let newest: VerifiedPerson & { entryId: EntryId } | undefined;
        for (const input of (await tx.doc(LiveDoc, conversationId)).run?.inputs ?? []) {
          const placed = (await tx.submission(input))?.entry;
          if (placed === undefined || placed <= entry) continue;
          if (newest && placed <= newest.entryId) continue;
          const message = await tx.entry(placed);
          const data = message?.data as {
            actor?: string;
            userId?: string;
            user?: string;
            source?: string;
            slack?: { user?: string };
          } | undefined;
          if (message?.kind === `${namespace}.message` && data?.actor === "user") {
            const id = data.userId ?? data.slack?.user ?? data.user ?? data.source ?? "person";
            newest = { by: { kind: "person", id }, words: personMessageWords(message), entryId: placed };
          }
        }
        return newest;
      },
    };
    bundle = createWorkflows(durableApi, host);
    const { doc } = bundle;
    // Tools that reach the outside on their own do not ask the step's environment. finish_step stays, so the step can end.
    stepExtension = defineExtension({ ...bundle.stepExtension, hooks: [...(bundle.stepExtension.hooks ?? []), hook(ToolTask, {
      async beforeTool(call, api, context) {
        if (call.name === "finish_step") return;
        const work = runAtWork(await api.snapshot(doc, context), api.conversationId);
        const problem = work && wrongTarget(work.run, repoHost?.target);
        if (problem) return { block: `${problem} Call finish_step with blocked.` };
      },
    })] });
    runtimeExtension = defineExtension({
      name: `${workflowNamespace}.runtime`,
      tasks: bundle.extension.tasks,
    });
    return bundle;
  }

  function addStarter(starterOptions: SharedWorkflowStarterOptions): Extension {
    const { owner, workflows, agents, progressNotes, allowPlans, root, parentUsageExtension } = starterOptions;
    const ownerCatalog = makeCatalog(new Set(agents.keys()));
    const ownerPredefined: Record<string, unknown> = {};
    /** Workflows that only lack a repository in the settings, and what to say about them. */
    const unavailable = new Map<string, string>();
    for (const wf of workflows) {
      try {
        readDefinition(wf.raw, ownerCatalog);
      } catch (error) {
        if (!(error instanceof DefinitionError)) throw error;
        try {
          readDefinition(wf.raw, makeCatalog(ownerCatalog.agents, true));
        } catch (wrong) {
          throw wrong instanceof DefinitionError ? new Error(`Workflow ${wf.name}: ${wrong.message}`) : wrong;
        }
        // The host still opens, so runs from before a change of settings can be seen and stopped.
        unavailable.set(wf.name, `${wf.name} cannot be started now: ${error.message} It needs \`repository\` in the host settings.`);
        continue;
      }
      ownerPredefined[wf.name] = wf.raw;
      allPredefined[wf.name] = wf.raw;
    }
    for (const [name, setup] of agents) {
      allAgentNames.add(name);
      allStepAgents.set(name, setup);
    }
    starters.set(owner, { owner, workflows: ownerPredefined, catalog: ownerCatalog, allowPlans, progressNotes, parentUsageExtension });

    const activeBundle = ensureBundle();
    const baseTools = activeBundle.extension.tools ?? [];

    const wrapStartTool = (tool: (typeof baseTools)[number]) =>
      defineTool({
        name: "start_workflow",
        description: allowPlans ? tool.description : "Start a predefined workflow run by name.",
        parameters: allowPlans ? tool.parameters : predefinedStartSchema,
        replay: "safe",
        async execute(rawArgs, api, context) {
          const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as { workflow?: unknown; definition?: unknown })
            : {};
          if (!allowPlans && args.definition !== undefined) {
            return errorToolResult("This agent is not allowed to write workflow plans. Start one of its predefined workflows by name.");
          }
          const missing = typeof args.workflow === "string" && unavailable.get(args.workflow);
          if (missing) return errorToolResult(missing);
          if (typeof args.workflow === "string" && !Object.hasOwn(ownerPredefined, args.workflow)) {
            const available = Object.keys(ownerPredefined);
            return errorToolResult(`Unknown workflow: ${args.workflow}.${available.length ? ` Available: ${available.join(", ")}.` : ""}`);
          }
          if (args.definition !== undefined) {
            try {
              readDefinition(args.definition, ownerCatalog);
            } catch (error) {
              if (error instanceof DefinitionError) return errorToolResult(error.message);
              throw error;
            }
          }
          await api.commit(async tx => {
            const work = parentUsageExtension ? await usageWork(tx, api.conversationId) : undefined;
            (await tx.doc(StarterDoc)).byCall[api.taskId] = { owner, ...(work ? { work } : {}) };
          }, context);
          callerByConversation.set(api.conversationId, owner);
          try {
            return await tool.execute(rawArgs, api, context);
          } finally {
            callerByConversation.delete(api.conversationId);
          }
        },
      });

    const wrapChangePlanTool = (tool: (typeof baseTools)[number]) =>
      defineTool({
        name: "change_plan",
        description: tool.description,
        parameters: tool.parameters,
        replay: "safe",
        async execute(rawArgs, api, context) {
          const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as { definition?: unknown })
            : {};
          if (args.definition !== undefined) {
            try {
              readDefinition(args.definition, ownerCatalog);
            } catch (error) {
              if (error instanceof DefinitionError) return errorToolResult(error.message);
              throw error;
            }
          }
          callerByConversation.set(api.conversationId, owner);
          try {
            return await tool.execute(rawArgs, api, context);
          } finally {
            callerByConversation.delete(api.conversationId);
          }
        },
      });

    const ownerOf = (saved: SavedRun, saidBy: Readonly<{ byCall: Record<string, { owner: string }> }> | undefined) => saidBy?.byCall[saved.callTaskId]?.owner;
    const visible = async (read: Pick<ToolExecutionApi, "snapshot">, context: Parameters<ToolExecutionApi["agent"]>[0]) => {
      const starts = await read.snapshot(StarterDoc, context);
      return Object.values((await read.snapshot(activeBundle.doc, context))?.runs ?? {}).filter(saved => root || ownerOf(saved, starts) === owner);
    };
    /** An agent has its own runs only. The root agent may also look at and stop the others. */
    const limited = (tool: (typeof baseTools)[number], others: boolean) => defineTool({ ...tool,
      async execute(rawArgs, api, context) {
        const id = (rawArgs as { run?: unknown } | undefined)?.run;
        const runs = await visible(api, context);
        if (id === undefined && tool.name === "workflow_status")
          return { output: [{ type: "text", text: runs.map(describeRun).join("\n") || "No workflow runs in this session." }] };
        const saved = runs.find(item => item.id === id);
        if (!saved) return errorToolResult(`Unknown run: ${String(id)}`);
        const starter = ownerOf(saved, await api.snapshot(StarterDoc, context));
        if (!others && starter !== owner) return errorToolResult(`Run ${saved.id} was started by ${starter ?? "another agent"}. You can see and stop it, but only its starter can do this.`);
        return tool.execute(rawArgs, api, context);
      },
    });
    const starts = allowPlans || workflows.length > 0;
    const tools = baseTools.flatMap(tool => {
      switch (tool.name) {
        case "start_workflow": return starts ? [wrapStartTool(tool)] : [];
        case "message_workflow": return starts ? [limited(tool, false)] : [];
        case "change_plan": return allowPlans ? [limited(wrapChangePlanTool(tool), false)] : [];
        default: return [limited(tool, true)];
      }
    });

    const restrictedHooks = allowPlans
      ? []
      : [hook(ToolTask, {
          beforeTool(call) {
            if (call.name === "change_plan") {
              return { block: "This agent is not allowed to change workflow plans." };
            }
            if (call.name === "start_workflow" && call.arguments && typeof call.arguments === "object"
                && (call.arguments as { definition?: unknown }).definition !== undefined) {
              return { block: "This agent is not allowed to write workflow plans. Start one of its predefined workflows by name." };
            }
          },
        })];

    const ownerSection = {
      key: "workflows",
      async render(
        { conversationId, read }: { conversationId: number; read: Pick<ToolExecutionApi, "snapshot"> },
        context: Parameters<ToolExecutionApi["agent"]>[0],
      ) {
        if (runAtWork(await read.snapshot(activeBundle.doc, context), conversationId)) return;
        const names = Object.keys(ownerPredefined);
        const runs = (await visible(read, context)).filter(saved => ["running", "paused", "stopping"].includes(saved.run.status));
        if (!starts && !runs.length) return;
        return [
          !starts ? "Agents below you run workflows. Use workflow_status and stop_workflow to inspect or stop them."
            : allowPlans
              ? "Use start_workflow to run a predefined workflow or submit a workflow definition. Use workflow_status, message_workflow, change_plan, and stop_workflow to inspect or control runs."
              : "Use start_workflow to run a predefined workflow. Use workflow_status, message_workflow, and stop_workflow to inspect or control runs.",
          ...(names.length ? [`Available workflows: ${names.join(", ")}.`] : []),
          ...unavailable.values(),
          ...(runs.length ? ["Active runs:", ...runs.map(describeRun)] : []),
        ].join("\n");
      },
    };

    return defineExtension({
      name: `${workflowNamespace}.workflows.${owner}`,
      tools,
      hooks: restrictedHooks,
      sections: [ownerSection as never],
    });
  }

  const stopped: SharedWorkflowLayer["stopped"] = async (harness, context) => {
    const watch = bundle && await harness.watchDoc(bundle.doc, context);
    if (!watch) return;
    // Later tries of a failing cleanup go on by themselves and end with a post.
    const settled = (state: Readonly<WorkflowDocState> | undefined) =>
      Object.values(state?.runs ?? {}).every(({ released, lastError }) => released?.done || released?.lastError || lastError);
    try {
      if (settled(watch.value)) return;
      await Promise.race([watch.closed, new Promise<void>(resolve => {
        watch.start(async call => { if (call.kind === "value" && settled(call.value)) resolve(); });
      })]);
    } finally { await watch.stop(); }
  };

  return {
    stopped,
    get used() { return bundle !== undefined; },
    get doc() { return bundle?.doc ?? sharedWorkflowDoc(namespace); },
    get runtimeExtension() { return runtimeExtension; },
    get stepExtension() { return stepExtension; },
    get attach() { return bundle?.attach; },
    addStarter,
  };
}

/** Combine a legacy workflow coordinator extension and a shared workflow coordinator extension for one agent. */
export function combineWorkflowExtensions(options: {
  namespace: string;
  owner: string;
  legacyNames: ReadonlySet<string>;
  legacy: Extension;
  shared: Extension;
}): Extension {
  const { namespace, owner, legacyNames, legacy, shared } = options;
  const legacyTools = new Map((legacy.tools ?? []).map(tool => [tool.name, tool]));
  const sharedTools = new Map((shared.tools ?? []).map(tool => [tool.name, tool]));

  const legacyStart = legacyTools.get("start_workflow")!;
  // An agent that only looks after its delegates' runs has no start or message tool here.
  const sharedStart = sharedTools.get("start_workflow");
  const legacyMessage = legacyTools.get("message_workflow")!;
  const sharedMessage = sharedTools.get("message_workflow");
  const legacyStop = legacyTools.get("stop_workflow")!;
  const sharedStop = sharedTools.get("stop_workflow")!;

  const isLegacyRunId = (run: unknown): number | undefined => {
    if (typeof run === "number" && Number.isSafeInteger(run) && run >= 1) return run;
    if (typeof run === "string" && /^[1-9]\d*$/.test(run)) return Number(run);
    return undefined;
  };

  const startTool = !sharedStart ? legacyStart : defineTool({
    name: "start_workflow",
    description: sharedStart.description,
    parameters: sharedStart.parameters,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const workflow = rawArgs && typeof rawArgs === "object" && "workflow" in rawArgs
        ? (rawArgs as { workflow?: unknown }).workflow
        : undefined;
      if (typeof workflow === "string" && legacyNames.has(workflow)) {
        return legacyStart.execute(rawArgs, api, context);
      }
      return sharedStart.execute(rawArgs, api, context);
    },
  });

  const messageTool = !sharedMessage ? legacyMessage : defineTool({
    name: "message_workflow",
    description: sharedMessage.description,
    parameters: combinedMessageSchema,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const args = rawArgs as { run?: unknown; message: string };
      const legacyId = isLegacyRunId(args?.run);
      if (legacyId !== undefined) return legacyMessage.execute({ ...args, run: legacyId }, api, context);
      return sharedMessage.execute(rawArgs, api, context);
    },
  });

  const stopTool = defineTool({
    name: "stop_workflow",
    description: sharedStop.description,
    parameters: combinedStopSchema,
    replay: "safe",
    async execute(rawArgs, api, context) {
      const args = rawArgs as { run?: unknown };
      const legacyId = isLegacyRunId(args?.run);
      if (legacyId !== undefined) return legacyStop.execute({ ...args, run: legacyId }, api, context);
      return sharedStop.execute(rawArgs, api, context);
    },
  });

  const extraSharedTools = (shared.tools ?? []).filter(
    tool => !["start_workflow", "message_workflow", "stop_workflow"].includes(tool.name),
  );

  const legacySection = legacy.sections?.[0];
  const sharedSection = shared.sections?.[0];
  const combinedSection = {
    key: "workflows",
    async render(input: never, context: never) {
      const parts = [
        await legacySection?.render(input, context),
        await sharedSection?.render(input, context),
      ].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
      return parts.length ? parts.join("\n\n") : undefined;
    },
  };

  return defineExtension({
    name: `${namespace}.workflows.combined.${owner}`,
    tasks: [...(legacy.tasks ?? []), ...(shared.tasks ?? [])],
    tools: [startTool, messageTool, stopTool, ...extraSharedTools],
    hooks: [...(legacy.hooks ?? []), ...(shared.hooks ?? [])],
    sections: [combinedSection as never],
  });
}
