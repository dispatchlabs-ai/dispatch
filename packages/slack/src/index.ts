import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { awaitWithContext, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, ConversationBusy, InboxDoc, LiveDoc, defineDoc, defineExtension, defineTask, type ConversationId, type EntryId, type EntryRecord, type JsonObject, type LiveState, type TaskId, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { context, prepareContent, type AttachmentFile, type ChatService, type Runner, type ReplySink } from "@dispatch/runner";
import { fallbackText, replyBlocks, replyChunk } from "./text.js";
import { slackArtifacts } from "./files.js";
import { inspectSlackEvent, parseSlackBotMentions, slackEventInput, type ParsedSlackBotMentions, type SlackEventInspection } from "./events.js";
export { inspectSlackEvent, parseSlackBotMentions, slackEventInput, type ParsedSlackBotMentions, type SlackEventInspection } from "./events.js";
import { createStatusDelivery } from "./status.js";
import { completedResponse, createResponseDelivery, findDelivery, responseText, type SlackOutputPolicy } from "./responses.js";
export type { SlackOutputPolicy } from "./responses.js";
import { createActivityNarration } from "./narration.js";
import { createHistorySync } from "./history.js";
import {
  activityLabel, buildPersistedProgress, currentToolActivity, defaultDescribeTool, sanitizeProgressMentions,
  isGenericActivityLabel, isIdleLiveWait, isProgressStepTool, observeLiveTools, publicProgressInput, runtimeOnly,
  type RecordedProgressStep, type SlackActivity, type SlackToolDescription,
} from "./progress.js";
import type { SlackWebApi } from "./api.js";
export { defaultDescribeTool, type SlackActivity, type SlackToolCall, type SlackToolDescription } from "./progress.js";
export { createSlackWebApi, type SlackApiCall, type SlackApiMethod, type SlackWebApi } from "./api.js";
export { SlackThreadProcesses, type SlackThreadExecution, type SlackThreadExecutor, type ThreadLaunch } from "./threads.js";
export { runSlackHost, type SlackHostOptions } from "./host.js";

export function isSlackStopCommand(text: string): boolean {
  return /^(?:\/?stop|cancel)[.!]?$/i.test(text.trim());
}

/** Trusted configuration, not a grant. The host enforces actual tool authority. */
export type SlackChannelProfile = {
  id: string; agent: string; instructions?: string; context?: JsonObject; capabilities?: string[];
};
export type SlackConfig = {
  teamId: string; channels: Record<string, string | SlackChannelProfile>; directMessagesAgent?: string;
  allowedUsers?: string[] | "users"; botTokenEnv?: string; appTokenEnv?: string; credentialsEnv?: string;
  displayName?: string;
  /** Lightweight model on the agent's existing provider. False disables generated status lines. */
  activityModel?: string | false;
  /** Persist authored notes only in these explicitly configured channels. */
  conversationalProgress?: { channels: string[]; intervalMs: number };
  /** Show background handoff updates in the thread's native working status. */
  handoffProgress?: "status";
  /** Ignore messages addressed to a peer bot unless this bot is also addressed. */
  peerBotUserIds?: string[];
  /** Optional readable display names for peer bot user IDs in the same workspace. */
  peerBotNames?: Record<string, string>;
  /** With "started", require mentions inside threads started for another bot. */
  threadReplies?: "all" | "started";
  /** Optional emoji reactions (without colons) applied to incoming messages during and after a turn. */
  reactions?: { processing?: string; completed?: string };
  /** Optional declarative policy for filtering/suppressing public output and status updates. */
  outputPolicy?: SlackOutputPolicy;
};
type SlackInput = { sharedFiles?: { id: string; name?: string; mimetype?: string; localPath?: string; size?: number }[]; files?: AttachmentFile[]; text: string; key: string; channel: string; thread: string; user: string; timestamp?: string; admittedAt?: number; editedMessageTs?: string; replyText?: string; after?: number; continuation?: string; runtimeWake?: boolean };
export type SlackThreadInput = SlackInput & {
  team: string; timestamp: string;
  agent: string; direct: boolean; mentioned: boolean; threaded: boolean;
  parentUser: string | null;
  /** Coordinator-stamped sender of the external input behind a runtime wake. */
  continuedUser?: string;
  /** Trusted host routing decision for an untagged follow-up already matched to this recipient. */
  routed?: boolean;
  /** Snapshot selected by trusted channel configuration at initial admission. */
  profile?: SlackChannelProfile;
};
export function conversationalInterval(config: SlackConfig, channel?: string): number | undefined {
  const policy = config.conversationalProgress;
  if (!policy) return;
  if (!Number.isSafeInteger(policy.intervalMs) || policy.intervalMs <= 0 || !Array.isArray(policy.channels)
    || !policy.channels.length || policy.channels.some(id => typeof id !== "string" || !/^[CG][A-Z0-9]+$/.test(id)
      || !Object.hasOwn(config.channels, id))) throw new Error("Invalid conversational progress settings.");
  return channel && policy.channels.includes(channel) ? policy.intervalMs : undefined;
}

/** Project an admitted thread's identity onto a worker's configured routes. */
export function slackThreadConfig(config: SlackConfig, thread: SlackThreadInput): SlackConfig {
  return { ...config, channels: { ...config.channels,
    ...(config.channels[thread.channel] || config.channels["*"]
      ? { [thread.channel]: thread.profile ?? thread.agent } : {}),
  }, ...(thread.channel.startsWith("D") && config.directMessagesAgent ? { directMessagesAgent: thread.agent } : {}) };
}
function validChannelRoute(route: unknown): route is string | SlackChannelProfile {
  if (typeof route === "string") return true;
  if (!route || typeof route !== "object" || Array.isArray(route)) return false;
  const value = route as SlackChannelProfile;
  return typeof value.id === "string" && !!value.id && typeof value.agent === "string" && !!value.agent
    && (value.instructions === undefined || typeof value.instructions === "string")
    && (value.context === undefined || !!value.context && typeof value.context === "object" && !Array.isArray(value.context))
    && (value.capabilities === undefined || Array.isArray(value.capabilities) && value.capabilities.every(name => typeof name === "string"));
}
type Incoming = SlackThreadInput & { previous: number | null };
type Delivery = { indicator?: number } & ({ phase: "answer"; admitted?: boolean; first?: number; cursor?: number; lastResponse?: number } | {
  phase: "deliver"; text: string; offset: number; retryAt: number; stream: string | null; after?: number;
});

function retryDelay(error: unknown) {
  const seconds = (error as { retryAfter?: number })?.retryAfter;
  return typeof seconds === "number" && seconds > 0 ? seconds * 1000 : 30_000;
}

function slackError(error: unknown) {
  return (error as { data?: { error?: string } })?.data?.error;
}

export type Report = { agent: string; channel: string; thread?: string; text: string; key: string; origin: import("@earendil-works/pi-durable").JsonObject; title?: string };
export const threadKey = (team: string, channel: string, thread: string) => `slack:${team}:${channel}:${thread}`;

export type SlackActionToken = {
  teamId: string; channelId: string; threadTs: string; userId: string; eventTs: string; token: string;
};
export type SlackOptions = {
  /** Accounting evidence only after Slack confirms the file on the expected thread. */
  onArtifactDelivered?: (work: string, createdAt: string) => void;
  connection?: string; config?: SlackConfig; credentials?: { botToken: string; appToken: string };
  /** Trusted Web API relay for a thread worker; it cannot connect Socket Mode. */
  webApi?: SlackWebApi;
  /** Host-only credential handoff. Never put the token in native input or model context. */
  onActionToken?: (value: SlackActionToken) => void | Promise<void>;
  /** Trusted host routing: admission completes when the thread's native store accepts it. */
  threads?: { receive(input: SlackThreadInput): Promise<void>; stop(input: SlackThreadInput): Promise<void> };
  /** Wake an owned coordinator's observation so in-run steering is not held behind a long poll. */
  onInput?: (conversationId: number) => void;
  onStream?: (event: { key: string; ts: string; done?: boolean }) => void | Promise<void>;
  /** Host evidence gate for partial model text. Status and final-answer delivery remain independent. */
  allowProgressText?: (conversationId: number, inputIds: readonly number[]) => boolean | Promise<boolean>;
  /** Revalidate a trusted continuation's request identity at atomic native admission. */
  allowContinuation?: (tx: Tx, conversationId: ConversationId, request: string) => Promise<boolean>;
  /** Select public activity wording from native tool intent. Raw arguments are never displayed by default. */
  describeTool?: SlackToolDescription;
};

export function slack(options: SlackOptions = {}) {
  let prepared: Awaited<ReturnType<typeof prepareSlack>> | undefined;
  let service: ChatService | undefined;
  return {
    async prepare({ root, runner }: { root: string; runner: Runner }) {
      prepared = await prepareSlack(root, runner, options);
      const connection = prepared;
      return { ...connection, async start(value: ChatService) { service = value; await connection.start(value); } };
    },
    async bindThread(value: ChatService, report: Omit<Report, "text" | "key"> & { thread: string; verify?: boolean }) {
      if (!prepared) throw new Error("Prepare the Slack adapter before binding reports.");
      return prepared.bindThread(value, report);
    },
    async publish(report: Report) {
      if (!prepared || !service) throw new Error("Start the Slack adapter before publishing reports.");
      return prepared.publish(service, report);
    },
  };
}

export async function prepareSlack(root: string, runner: Runner, options: SlackOptions = {}) {
  const { namespace } = runner;
  const factory = options.config ? undefined : parse(await readFile(join(root, "factory.yaml"), "utf8"));
  const config = options.config ?? (options.connection ? factory?.slack?.connections?.[options.connection] : factory?.slack) as SlackConfig | undefined;
  if (!config?.teamId || !config.channels || typeof config.channels !== "object" || Array.isArray(config.channels)
    || (config.handoffProgress !== undefined && config.handoffProgress !== "status")
    || (config.activityModel !== undefined && config.activityModel !== false && (typeof config.activityModel !== "string" || !config.activityModel.trim()))
    || Object.values(config.channels).some(route => !validChannelRoute(route))
    || (config.threadReplies !== undefined && !["all", "started"].includes(config.threadReplies))
    || (config.peerBotUserIds !== undefined && (!Array.isArray(config.peerBotUserIds)
      || config.peerBotUserIds.some(id => typeof id !== "string" || !/^[UW][A-Z0-9]+$/.test(id))))
    || (config.peerBotNames !== undefined && (!config.peerBotNames || typeof config.peerBotNames !== "object" || Array.isArray(config.peerBotNames)
      || Object.entries(config.peerBotNames).some(([id, name]) => !/^[UW][A-Z0-9]+$/.test(id) || typeof name !== "string" || !name.trim())))) {
    throw new Error("Configure the Slack connection's teamId and channels in factory.yaml.");
  }
  let appToken: string | undefined;
  let configuredApi = options.webApi;
  if (!configuredApi) {
    let credentials = options.credentials;
    const encoded = process.env[config.credentialsEnv ?? "SLACK_CREDENTIALS_JSON"];
    if (!credentials && encoded) {
      try { credentials = JSON.parse(encoded); }
      catch { throw new Error("Slack credentials must be JSON containing botToken and appToken."); }
    }
    const botToken = process.env[config.botTokenEnv ?? "SLACK_BOT_TOKEN"] ?? credentials?.botToken;
    appToken = process.env[config.appTokenEnv ?? "SLACK_APP_TOKEN"] ?? credentials?.appToken;
    if (!botToken || !appToken) throw new Error("Slack requires its bot and app tokens in the configured environment.");
    configuredApi = new WebClient(botToken, {
      retryConfig: { retries: 0 }, rejectRateLimitedCalls: true,
      maxRequestConcurrency: Infinity, timeout: 15_000,
    });
  }
  const client = configuredApi;
  const SlackInbox = defineDoc<{ tasks: Record<string, number>; threads: Record<string, number>; revisions?: Record<string, string> }>({
    kind: `${namespace}.slack-inbox`, version: 2, scope: "session", initial: () => ({ tasks: {}, threads: {} }),
    checkpointWhen: () => false,
    migrate: value => ({ tasks: value.tasks as Record<string, number>, threads: {} }),
  });
  const Admitted = defineDoc<{ turns: Record<string, number>; revisions?: Record<string, string> }>({
    kind: `${namespace}.slack-admitted`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({ turns: {} }), checkpointWhen: () => false,
  });
  const ThreadReplies = defineDoc<{ byKey: Record<string, boolean> }>({
    kind: `${namespace}.slack-thread-replies`, version: 1, scope: "session", initial: () => ({ byKey: {} }),
    checkpointWhen: () => false,
  });
  const ResponseOwner = defineDoc<{ run?: number; key?: string; runs?: Record<string, string> }>({
    kind: `${namespace}.slack-response-owner`, version: 1, scope: "conversation",
    history: "latest", fork: "initial",
    initial: () => ({}), checkpointWhen: () => false,
  });
  type TimedProgressStep = RecordedProgressStep & { at: number };
  type ProgressPostDoc = {
    activeIndicator?: number;
    scopeKey?: string;
    lastRunFirstInput?: number;
    windowStartedAt?: number;
    inIdleWait?: boolean;
    sequence: number;
    scopePosts: number;
    lastPublicEntryId: number;
    lastProgressSeq?: number;
    lastChildProgressSeq?: Record<string, number>;
    lastHandoffSummary?: string;
    lastText?: string;
    lastDigest?: string;
    reportedStepIds?: string[];
    windowSteps?: TimedProgressStep[];
    reportedChildStepIds?: Record<string, string[]>;
    childWindowSteps?: Record<string, TimedProgressStep[]>;
    freshSinceAt?: number;
  };
  const ProgressPosts = defineDoc<ProgressPostDoc>({
    kind: `${namespace}.slack-progress-posts`, version: 1, scope: "conversation",
    history: "latest", fork: "initial",
    initial: () => ({ sequence: 0, scopePosts: 0, lastPublicEntryId: 0 }),
    checkpointWhen: () => false,
  });
  const PROGRESS_POST_INTERVAL_MS = 60_000;
  const PROGRESS_SETTLE_MS = 2_000;
  conversationalInterval(config);
  const channelRoute = (channel: string) => config.channels[channel] ?? config.channels["*"];
  const channelAgent = (channel: string) => {
    const route = channelRoute(channel);
    return typeof route === "string" ? route : route?.agent;
  };

  const identity = await client.auth.test();
  if (identity.team_id !== config.teamId || !identity.user_id) throw new Error("Slack token does not belong to the configured workspace.");
  const socket = appToken ? new SocketModeClient({ appToken }) : undefined;
  const bot = identity.user_id;
  let startService!: (service: ChatService) => void;
  const ready = new Promise<ChatService>(resolve => { startService = resolve; });
  const conversational = (channel: string) => conversationalInterval(config, channel);
  const artifacts = slackArtifacts(runner, client, config.teamId, ready, options.onArtifactDelivered, conversational);
  const peerBotSet = new Set<string>([
    ...(config.peerBotUserIds ?? []),
    ...Object.keys(config.peerBotNames ?? {}),
  ]);
  const slackIdentity = (handle: string) => ({ channel: "slack", scope: config.teamId, handle });
  const allowedUser = (user: string) => !Array.isArray(config.allowedUsers) || config.allowedUsers.includes(user);
  const enrolled = (service: ChatService, user: string, agent: string) =>
    allowedUser(user) && (!service.users || !!service.users.find(slackIdentity(user), agent));
  const statusDelivery = createStatusDelivery(namespace, client);
  const narrate = createActivityNarration(namespace, config.activityModel);
  type Narration = { key: string; cancel: AbortController; line?: string };
  const statuses = new Map<string, {
    pending: Promise<void>; active?: boolean; run?: number; previous?: SlackActivity;
    narration?: Narration;
    published?: string; lastWriteAt: number; renewAt: number; retryAt: number;
    deferred?: ReturnType<typeof setTimeout>;
    progressDeferred?: ReturnType<typeof setTimeout>;
    clock?: { input: number; sequence: number; at: number; elapsed: number };
    wake?: () => void;
  }>();
  // Posting or finalizing an ordinary message in a thread clears Slack's thread
  // loading indicator; wake any active indicator so live typing resumes immediately.
  const markMessageDelivered = (channel: string, thread: string) => {
    const current = statuses.get(threadKey(config.teamId, channel, thread));
    if (!current) return;
    current.renewAt = 0;
    current.lastWriteAt = 0;
    current.wake?.();
  };
  const authoredProgress = async (tx: Tx, conversation: ConversationId, channel: string, entry: EntryRecord) => {
    const data = entry.data as { progressInput?: number; key?: string; text?: string } | undefined;
    if (entry.kind !== `${namespace}.background-reply` || data?.progressInput === undefined
      || !data.key?.startsWith(`${namespace}.progress:`) || !data.text) return;
    if (conversational(channel) && !options.allowProgressText && await publicProgressInput(tx, conversation, data.progressInput, namespace)) {
      const text = sanitizeProgressMentions(data.text, config.peerBotNames).trim();
      if (text) return { key: data.key, text };
    }
    const progress = await tx.doc(runner.Progress, conversation);
    if (progress.cadence?.pending === data.key) delete progress.cadence;
  };
  const responses = createResponseDelivery(namespace, client, { team: config.teamId, bot, outputPolicy: config.outputPolicy, onStream: options.onStream,
    onDelivered: ({ channel, thread }) => markMessageDelivered(channel, thread),
    allowProgressText: options.allowProgressText,
    authoredProgress,
    onAnswer: async (tx, conversation, channel, at) => {
      if (!conversational(channel)) return;
      const progress = await tx.doc(runner.Progress, conversation);
      if (progress.at === undefined || progress.at <= at) delete progress.cadence;
    },
    checkPending: async (tx, conversation, input) => {
      if (input.key.startsWith(`${namespace}.progress:`)) {
        // The outbox keeps the write's request ID, even across restarts. A quick
        // answer or a newer note can already have replaced its cadence.
        const write = await tx.submissionByRequest(conversation, input.key);
        if (write?.type !== "write" || write.status !== "done") return false;
        const entry = await tx.entry(write.entry);
        const note = entry && await authoredProgress(tx, conversation, input.channel, entry);
        return note?.key === input.key && note.text === input.text;
      }
      const progress = await tx.doc(runner.Progress, conversation);
      if (!progress.cadence || progress.cadence.pending !== input.key) return false;
      const live = await tx.doc(LiveDoc, conversation);
      if (conversational(input.channel) && !options.allowProgressText && await working(tx, conversation, live, progress.cadence.input)) return true;
      delete progress.cadence;
      return false;
    },
    onProgressDelivered: async (tx, conversation, input) => {
      if (!conversational(input.channel)) return;
      const progress = await tx.doc(runner.Progress, conversation);
      if (progress.cadence?.pending !== input.key) return;
      delete progress.cadence.pending;
      progress.cadence.elapsed = 0;
      progress.sequence++;
      progress.at = Date.now();
      progress.summary = input.text!;
    },
    disableStreamForUser: user => peerBotSet.has(user),
    chat: async (runtime, ctx) => (await runtime.snapshot(runner.ChatIdentity, ctx))?.id ?? "" });
  const minStatusUpdateMs = 1_000;
  const activeHandoffs = async (input: SlackInput, runtime: TaskRuntime<unknown, unknown, null, object>, ctx: Context) => {
    if (config.handoffProgress !== "status") return [];
    const state = await runtime.snapshot(runner.Handoffs, runtime.conversationId, ctx);
    if (!state || state.stopping) return [];
    const jobs = Object.values(state.jobs).filter(job => job.status === "working" &&
      job.destination?.handoffProgress === "status" && job.destination.channel === input.channel && job.destination.thread === input.thread);
    const tasks = await Promise.all(jobs.map(job => runtime.getTask(job.taskId as TaskId, ctx)));
    return jobs.filter((_, index) => tasks[index] && tasks[index].state.status !== "terminal");
  };
  const upsertWindowSteps = (
    target: TimedProgressStep[],
    reported: readonly string[],
    incomingSteps: readonly RecordedProgressStep[],
    now: number,
  ): { changed: boolean; addedFresh: boolean } => {
    let changed = false;
    let addedFresh = false;
    for (const step of incomingSteps) {
      if (reported.includes(step.id)) continue;
      const existing = target.find(item => item.id === step.id);
      if (existing) {
        if (step.subject && existing.subject !== step.subject) {
          existing.subject = step.subject;
          changed = true;
        }
        if (existing.label !== step.label) {
          existing.label = step.label;
          changed = true;
        }
      } else {
        target.push({ ...step, at: now });
        if (target.length > 24) target.splice(0, target.length - 24);
        changed = true;
        addedFresh = true;
      }
    }
    return { changed, addedFresh };
  };
  function activeWork(live: Readonly<LiveState>) {
    if (!live.run?.inputs.length || live.run.afterRun || live.run.yield || isIdleLiveWait(live)) return false;
    if (live.generation) return !live.generation.retry && !live.generation.deferred;
    // Pending and just-completed tools bridge generations. A boundary is not an idle wait.
    const tools = [...(live.tools ?? []), ...(live.nestedTools ?? [])].filter(tool => tool.status !== "done");
    return !tools.length || tools.some(tool =>
      (tool.status === "running" || tool.status === "pending") && !tool.name.startsWith("wait_") && tool.name !== "pause_loop"
      && !(tool.details && typeof tool.details === "object" && "conversationId" in tool.details));
  }
  async function working(tx: Tx, conversation: ConversationId, live: Readonly<LiveState>, input: number) {
    return activeWork(live) && live.run?.inputs.at(-1) === input
      && await publicProgressInput(tx, conversation, input, namespace)
      && !(live.generation?.message && responseText(live.generation.message as AssistantMessage).trim())
      && !(await tx.doc(InboxDoc, conversation)).items.some(item => item.mode !== "write");
  }
  const maybePersistProgress = async (
    input: SlackInput,
    runtime: TaskRuntime<unknown, unknown, null, object>,
    ctx: Context,
    status: NonNullable<ReturnType<typeof statuses.get>>,
    observed: {
      live: LiveState | undefined;
      foreground: boolean;
      background: Awaited<ReturnType<typeof activeHandoffs>>[number] | undefined;
      allowed: boolean;
      native: string;
      narrationLine?: string;
      noteSequence?: number;
    },
  ) => {
    const { live, foreground, background, allowed, native, narrationLine } = observed;
    if (foreground && (!live?.run?.inputs.length || live.run.afterRun || live.run.yield)) return;
    if (!foreground && !background) return;
    const service = await ready;
    const chatId = (await runtime.snapshot(runner.ChatIdentity, ctx))?.id;
    const chatAgent = chatId?.split(":")[0];
    if (!chatAgent || !enrolled(service, input.user, chatAgent)) return;

    const scopeKey = foreground
      ? `run:${live!.run!.inputs[0]}:${live!.run!.inputs.at(-1)}`
      : `handoff:${background!.taskId}`;
    const interval = conversational(input.channel);
    if (interval) {
      const id = live?.run?.inputs.at(-1);
      if (!live || id === undefined || !allowed || options.allowProgressText) return;
      const note = await runtime.snapshot(runner.Progress, runtime.conversationId, ctx);
      const cadence = note?.cadence?.input === id ? note.cadence : undefined;
      const sequence = note?.sequence ?? 0;
      const now = runtime.now();
      // Save active time, never wall time across shutdown. Coalesce writes on
      // fast tool transitions and cap gaps between five-second observations.
      const clock = status.clock;
      const active = activeWork(live);
      if (!active) {
        delete status.clock;
        if (!cadence) return;
      } else {
        if (cadence?.pending) return;
        if (!clock || clock.input !== id || clock.sequence !== sequence || !cadence) {
          status.clock = { input: id, sequence, at: now, elapsed: cadence?.elapsed ?? 0 };
          if (cadence) return;
        } else {
          clock.elapsed += Math.min(6_000, Math.max(0, now - clock.at));
          clock.at = now;
          if (clock.elapsed - cadence.elapsed < 30_000 && (clock.elapsed < interval || !cadence.notes.length)) return;
        }
      }
      await runtime.commit(async tx => {
        const progress = await tx.doc(runner.Progress, runtime.conversationId);
        if (progress.sequence !== sequence) return;
        const current = await tx.doc(LiveDoc, runtime.conversationId);
        if (!active || !await working(tx, runtime.conversationId, current, id)) {
          delete progress.cadence;
          return;
        }
        if (progress.cadence?.input !== id) progress.cadence = { input: id, elapsed: 0, notes: [] };
        const timer = progress.cadence;
        if (timer.pending) return;
        timer.elapsed = status.clock!.elapsed;
        if (timer.elapsed < interval || !timer.notes.length) return;
        const text = sanitizeProgressMentions(timer.notes.shift()!, config.peerBotNames).trim();
        if (!text || text === progress.summary) return;
        timer.pending = `checkpoint:${id}:${sequence}`;
        await responses.queueProgress(tx, runtime.conversationId, { channel: input.channel, thread: input.thread, user: input.user },
          text, timer.pending);
      }, ctx);
      return;
    }
    const observedTools = foreground ? await observeLiveTools(live!, runtime, ctx, options.describeTool, allowed) : [];
    const activeDelegation = foreground
      ? observedTools.findLast(step => step.running && step.childConversationId !== undefined)
      : undefined;
    const handoffsDoc = !foreground && config.handoffProgress === "status"
      ? await runtime.snapshot(runner.Handoffs, runtime.conversationId, ctx)
      : undefined;
    const targetChildId = activeDelegation?.childConversationId ?? (!foreground ? handoffsDoc?.child ?? undefined : undefined);
    const childHandle = targetChildId !== undefined ? await runtime.conversation(targetChildId as ConversationId, ctx) : undefined;
    const childLive = childHandle ? await runtime.snapshot(LiveDoc, targetChildId as ConversationId, ctx) : undefined;
    const childProgressDoc = childHandle && allowed
      ? await runtime.snapshot(runner.Progress, targetChildId as ConversationId, ctx)
      : undefined;
    const childTools = childHandle && childLive
      ? await observeLiveTools(childLive, {
          getTask: runtime.getTask.bind(runtime),
        }, ctx, options.describeTool, allowed)
      : [];

    const runningForegroundTools = observedTools.filter(step => step.running);
    const delegatedIdleWait = foreground && !live!.generation && !live!.compactions?.some(c => c.blocking)
      && runningForegroundTools.length > 0
      && runningForegroundTools.every(step => step.childConversationId !== undefined && step.childConversationId === targetChildId)
      && Boolean(childLive && isIdleLiveWait(childLive));
    const idleWait = foreground
      ? (isIdleLiveWait(live) || delegatedIdleWait)
      : Boolean(childLive && isIdleLiveWait(childLive));

    const concreteSteps: RecordedProgressStep[] = [];
    if (foreground) {
      for (const step of observedTools) {
        if (!isProgressStepTool(step.name)) continue;
        concreteSteps.push({
          id: `tool:${step.id}`,
          label: step.activity.label,
          ...(step.activity.subject ? { subject: step.activity.subject } : {}),
        });
      }
      for (const compaction of live!.compactions ?? []) {
        if (compaction.blocking) concreteSteps.push({ id: `compaction:${compaction.taskId}`, label: "Organizing context" });
      }
      if (live!.generation?.retry) {
        concreteSteps.push({ id: `retry:${live!.run!.taskId}:${live!.generation.attempt}`, label: "Retrying model request" });
      }
    }
    const concreteChildSteps: RecordedProgressStep[] = childTools
      .filter(step => isProgressStepTool(step.name))
      .map(step => ({
        id: `tool:${step.id}`,
        label: step.activity.label,
        ...(step.activity.subject ? { subject: step.activity.subject } : {}),
      }));

    // Fast read-only precheck to avoid redundant storage commits on quiet ticks (especially over RemoteStorage).
    const now = runtime.now();
    const saved = await runtime.snapshot(ProgressPosts, runtime.conversationId, ctx);
    if (saved && saved.scopeKey === scopeKey && Boolean(saved.inIdleWait) === idleWait) {
      const newerEntries = await runtime.entries({ minEntryId: (saved.lastPublicEntryId + 1) as EntryId, order: "ascending" }, 1, undefined, ctx);
      const hasUnseenStep = concreteSteps.some(step =>
        !saved.reportedStepIds?.includes(step.id) && !saved.windowSteps?.some(existing => existing.id === step.id && existing.subject === step.subject));
      const childKey = targetChildId !== undefined ? String(targetChildId) : undefined;
      const hasUnseenChildStep = Boolean(childKey && concreteChildSteps.some(step =>
        !saved.reportedChildStepIds?.[childKey]?.includes(step.id)
        && !saved.childWindowSteps?.[childKey]?.some(existing => existing.id === step.id && existing.subject === step.subject)));
      const due = now - (saved.windowStartedAt ?? now) >= PROGRESS_POST_INTERVAL_MS;
      const pendingNote = (observed.noteSequence ?? 0) > (saved.lastProgressSeq ?? 0)
        || (childKey && (childProgressDoc?.sequence ?? 0) > (saved.lastChildProgressSeq?.[childKey] ?? 0))
        || (allowed && background?.progressSummary && background.progressSummary !== saved.lastHandoffSummary);
      if (!newerEntries.items.length && (idleWait ? !pendingNote || !due : !hasUnseenStep && !hasUnseenChildStep && !due)) {
        return;
      }
    }

    let settleWaitMs = 0;
    await runtime.commit(async tx => {
      const posts = await tx.doc(ProgressPosts, runtime.conversationId);
      const liveTx = await tx.doc(LiveDoc, runtime.conversationId);
      const progressTx = allowed ? await tx.doc(runner.Progress, runtime.conversationId) : undefined;
      const handoffsTx = !foreground && config.handoffProgress === "status"
        ? await tx.doc(runner.Handoffs, runtime.conversationId)
        : undefined;
      const childRecord = targetChildId !== undefined ? await tx.conversation(targetChildId as ConversationId) : undefined;
      const validChild = childRecord?.owner?.conversationId === runtime.conversationId;

      const activeRun = liveTx.run && liveTx.run.inputs.length > 0 && !liveTx.run.afterRun && !liveTx.run.yield
        ? liveTx.run
        : undefined;
      const activeScope = activeRun
        ? `run:${activeRun.inputs[0]}:${activeRun.inputs.at(-1)}`
        : (!liveTx.run && background && handoffsTx && !handoffsTx.stopping
          && Object.values(handoffsTx.jobs).some(job => job.taskId === background.taskId && job.status === "working")
          ? `handoff:${background.taskId}`
          : undefined);
      if (!activeScope || activeScope !== scopeKey || (activeRun && await runtimeOnly(tx, activeRun, namespace))) return undefined;

      const currentNow = runtime.now();
      const currentInput = activeRun?.inputs.at(-1);
      if (posts.scopeKey !== activeScope) {
        const latestEntries = await tx.scanEntries({ conversationId: runtime.conversationId, order: "descending" }, 20);
        const baselineEntryId = latestEntries.items[0]?.id ?? 0;
        const hasReplySinceRunStart = Boolean(activeRun?.first !== undefined && latestEntries.items.some(entry =>
          entry.id > activeRun.first! && AssistantEntry.is(entry)
          && entry.model?.[0]?.role === "assistant" && completedResponse(entry.model[0]) && Boolean(responseText(entry.model[0]).trim())));
        const useAdmittedStart = Boolean(activeRun && posts.lastRunFirstInput !== activeRun.inputs[0]
          && !hasReplySinceRunStart
          && typeof input.admittedAt === "number"
          && input.admittedAt <= currentNow && currentNow - input.admittedAt <= 10 * 60_000);
        posts.scopeKey = activeScope;
        if (activeRun) posts.lastRunFirstInput = activeRun.inputs[0];
        posts.windowStartedAt = useAdmittedStart ? input.admittedAt! : currentNow;
        posts.scopePosts = 0;
        posts.lastPublicEntryId = baselineEntryId;
        posts.lastProgressSeq = currentInput !== undefined && progressTx?.input === currentInput ? 0 : (progressTx?.sequence ?? 0);
        posts.reportedStepIds = [];
        posts.windowSteps = [];
        posts.reportedChildStepIds = {};
        posts.childWindowSteps = {};
        delete posts.freshSinceAt;
      } else {
        const recentEntries = await tx.scanEntries({
          conversationId: runtime.conversationId,
          minEntryId: (posts.lastPublicEntryId + 1) as EntryId,
          order: "ascending",
        }, 100);
        // Time spent sleeping does not count towards a post-wake progress update.
        let restartWindow = posts.inIdleWait && !idleWait;
        for (const entry of recentEntries.items) {
          posts.lastPublicEntryId = entry.id;
          const message = entry.model?.[0];
          if (AssistantEntry.is(entry) && message?.role === "assistant" && completedResponse(message) && responseText(message).trim()) {
            restartWindow = true;
            if (progressTx?.at !== undefined && progressTx.at <= message.timestamp) posts.lastProgressSeq = progressTx.sequence;
          }
        }
        if (restartWindow) {
          posts.windowStartedAt = currentNow;
          posts.reportedStepIds = [...new Set([...(posts.reportedStepIds ?? []), ...(posts.windowSteps ?? []).map(s => s.id)])].slice(-100);
          for (const [key, steps] of Object.entries(posts.childWindowSteps ?? {})) {
            const reported = posts.reportedChildStepIds ??= {};
            reported[key] = [...new Set([...(reported[key] ?? []), ...steps.map(step => step.id)])].slice(-100);
          }
          posts.windowSteps = [];
          posts.childWindowSteps = {};
          delete posts.freshSinceAt;
        }
      }
      posts.inIdleWait = idleWait;

      posts.windowSteps ??= [];
      posts.reportedStepIds ??= [];
      const fgUpdate = upsertWindowSteps(posts.windowSteps, posts.reportedStepIds, concreteSteps, currentNow);
      const childKey = validChild && targetChildId !== undefined ? String(targetChildId) : undefined;
      let childAddedFresh = false;
      if (childKey) {
        posts.childWindowSteps ??= {};
        posts.reportedChildStepIds ??= {};
        const childList = posts.childWindowSteps[childKey] ??= [];
        const childReported = posts.reportedChildStepIds[childKey] ??= [];
        childAddedFresh = upsertWindowSteps(childList, childReported, concreteChildSteps, currentNow).addedFresh;
      }

      const freshNoteSummary = allowed && currentInput !== undefined && progressTx?.input === currentInput
        && progressTx.summary.trim() && progressTx.sequence > (posts.lastProgressSeq ?? 0)
        ? progressTx.summary
        : undefined;
      const freshChildNote = validChild && childKey && allowed && childProgressDoc?.summary.trim()
        && childProgressDoc.sequence > (posts.lastChildProgressSeq?.[childKey] ?? 0)
        ? childProgressDoc.summary
        : undefined;
      const handoffSummary = allowed && !activeRun && background?.progressSummary?.trim()
        && background.progressSummary !== posts.lastHandoffSummary
        ? background.progressSummary
        : undefined;

      // A timed wait can deliver the last public observation once. Silence alone is never a checkpoint.
      if (idleWait && !freshNoteSummary && !freshChildNote && !handoffSummary) return undefined;

      if (posts.scopePosts > 0 && (fgUpdate.addedFresh || childAddedFresh || freshNoteSummary || freshChildNote || handoffSummary)) {
        posts.freshSinceAt ??= currentNow;
      }

      const streamingPublicProse = Boolean(activeRun && liveTx.generation?.message
        && responseText(liveTx.generation.message as AssistantMessage).trim());
      if (streamingPublicProse) return undefined;

      const elapsed = currentNow - (posts.windowStartedAt ?? currentNow);
      if (elapsed < PROGRESS_POST_INTERVAL_MS) return undefined;

      if (posts.scopePosts > 0 && posts.freshSinceAt !== undefined && currentNow - posts.freshSinceAt < PROGRESS_SETTLE_MS) {
        settleWaitMs = Math.max(50, PROGRESS_SETTLE_MS - (currentNow - posts.freshSinceAt) + 50);
        return undefined;
      }

      const stepsAfterNote = freshNoteSummary && progressTx?.at !== undefined
        ? posts.windowSteps.filter(step => step.at >= progressTx.at! + 15_000)
        : undefined;
      const childLabel = activeDelegation
        ? [activeDelegation.activity.label, activeDelegation.activity.subject].filter(Boolean).join(": ")
        : "Running sub-task";
      const candidate = buildPersistedProgress({
        scopePosts: posts.scopePosts,
        ...(freshNoteSummary ? { freshNote: { summary: freshNoteSummary, stepsAfter: stepsAfterNote } } : {}),
        ...(handoffSummary ? { handoffSummary } : {}),
        ...(childKey ? {
          childProgress: {
            label: childLabel,
            ...(freshChildNote ? { note: freshChildNote } : {}),
            steps: posts.childWindowSteps?.[childKey] ?? [],
          },
        } : {}),
        windowSteps: posts.windowSteps,
        fallbackFirstPostLabel: !activeRun
          ? ((allowed && background?.progressSummary) || "Working on your request")
          : (narrationLine || native || "Analyzing your request"),
        peerBotNames: config.peerBotNames,
        lastDigest: posts.lastDigest,
        lastText: posts.lastText,
      });
      if (!candidate) return undefined;

      posts.sequence = (posts.sequence ?? 0) + 1;
      posts.scopePosts++;
      posts.windowStartedAt = currentNow;
      posts.lastText = candidate.text;
      posts.lastDigest = candidate.digest;
      if (freshNoteSummary && progressTx) posts.lastProgressSeq = progressTx.sequence;
      if (freshChildNote && childKey && childProgressDoc) {
        (posts.lastChildProgressSeq ??= {})[childKey] = childProgressDoc.sequence;
      }
      if (handoffSummary) posts.lastHandoffSummary = handoffSummary;
      posts.reportedStepIds = [...new Set([...posts.reportedStepIds, ...posts.windowSteps.map(s => s.id)])].slice(-100);
      posts.windowSteps = [];
      if (childKey) {
        const childList = posts.childWindowSteps?.[childKey] ?? [];
        (posts.reportedChildStepIds ??= {})[childKey] = [
          ...new Set([...(posts.reportedChildStepIds[childKey] ?? []), ...childList.map(s => s.id)]),
        ].slice(-100);
        (posts.childWindowSteps ??= {})[childKey] = [];
      }
      delete posts.freshSinceAt;
      await responses.queueProgress(
        tx,
        runtime.conversationId,
        { channel: input.channel, thread: input.thread, user: input.user },
        candidate.text,
        `progress:${activeScope}:${posts.sequence}`,
      );
      return undefined;
    }, ctx);

    if (settleWaitMs > 0 && !status.progressDeferred) {
      status.progressDeferred = setTimeout(() => {
        status.progressDeferred = undefined;
        if (!runtime.signal.aborted) void refreshStatus(input, runtime, ctx).catch(() => {});
      }, settleWaitMs);
    }
  };
  // Serialize only Slack's shared thread indicator, never native execution.
  // Read current state inside the queue: an older turn must not clear a newer one.
  const refreshStatus = async (input: SlackInput, runtime: TaskRuntime<unknown, unknown, null, object>, ctx: Context, force = false) => {
    if (config.outputPolicy?.disableStatus) return 0;
    const key = threadKey(config.teamId, input.channel, input.thread);
    let state = statuses.get(key);
    if (!state) {
      state = { pending: Promise.resolve(), lastWriteAt: 0, renewAt: 0, retryAt: 0 };
      statuses.set(key, state);
    }
    const status = state;
    let idle = false;
    const pending = status.pending.then(async () => {
      if (runtime.signal.aborted) return;
      try {
        const live = await runtime.snapshot(LiveDoc, runtime.conversationId, ctx);
        const observed = live?.run;
        let silent = false;
        if (observed) await runtime.commit(async tx => { silent = await runtimeOnly(tx, observed, namespace); }, ctx);
        const foreground = !!observed && !silent;
        const background = observed ? undefined : (await activeHandoffs(input, runtime, ctx)).at(-1);
        const active = foreground || !!background;
        // Keep the indicator through final delivery; its task clears it once.
        if (!foreground) {
          status.narration?.cancel.abort();
          status.narration = undefined;
          delete status.clock;
          if (status.deferred) { clearTimeout(status.deferred); status.deferred = undefined; }
          if (!background && status.progressDeferred) { clearTimeout(status.progressDeferred); status.progressDeferred = undefined; }
        }
        // A silent run can inherit an older indicator. Only clear a visible
        // line; do not start or renew one for that run.
        idle = !active && force;
        if (!active && !(silent ? status.active : force)) return;
        const run = foreground ? observed.inputs.at(-1) : undefined;
        if (run !== status.run) { status.run = run; status.previous = undefined; }
        const allowed = run !== undefined ? (!options.allowProgressText ||
          await Promise.resolve().then(() => options.allowProgressText!(runtime.conversationId, live!.run!.inputs)).catch(() => false))
          : (!options.allowProgressText || await Promise.resolve().then(() => options.allowProgressText!(runtime.conversationId, [])).catch(() => false));
        const tool = foreground ? await currentToolActivity(live!, runtime, ctx, options.describeTool, allowed) : undefined;
        if (tool) {
          status.previous = tool.activity.subject
            ? tool.activity
            : { ...tool.activity, subject: status.previous?.subject };
        }
        const native = foreground ? activityLabel(live!, tool?.running ? tool.activity : undefined, status.previous) : "";
        const progress = foreground && allowed ? await runtime.snapshot(runner.Progress, runtime.conversationId, ctx) : undefined;
        const note = progress?.input === run ? progress?.summary : undefined;
        const freshNote = note && progress?.at !== undefined && runtime.now() - progress.at < 60_000 ? note : undefined;
        // Use specific synchronous tool/review labels directly so fast steps update
        // immediately without collapsing back into a cached generic prompt rephrasing.
        // Reserve LLM narration only for truly generic states without a concrete subject.
        const runningTool = tool?.running && native.startsWith(tool.activity.label) ? tool : undefined;
        const needsNarration = isGenericActivityLabel(native);
        const operation = runningTool && !options.describeTool && runningTool.activity.label === "Using a connected tool"
          ? runningTool.name : runningTool?.activity.label ?? native;
        const observation = foreground && allowed && !freshNote && needsNarration && config.activityModel !== false
          ? { operation, subject: runningTool ? runningTool.activity.subject : status.previous?.subject } : undefined;
        const narrationKey = observation && JSON.stringify([run, observation]);
        if (status.narration?.key !== narrationKey) {
          status.narration?.cancel.abort();
          status.narration = undefined;
          if (!force && observation && narrationKey && run !== undefined) {
            const slot: Narration = { key: narrationKey, cancel: new AbortController() };
            status.narration = slot;
            const signal = AbortSignal.any([runtime.signal, slot.cancel.signal]);
            void narrate(runtime, ctx, run, input, observation, signal).then(async line => {
              if (!line || signal.aborted) return;
              slot.line = line;
              await refreshStatus(input, runtime, ctx);
            }).catch(() => { /* The native status remains available during a model outage. */ });
          }
        }
        if (active && !force) {
          await maybePersistProgress(input, runtime, ctx, status, {
            live, foreground, background, allowed, native, narrationLine: status.narration?.line,
            noteSequence: progress?.input === run ? progress?.sequence : undefined,
          }).catch(error => runtime.report(error));
        }
        const visibleNote = background ? (background.progressSummary || "Working on your request") :
          freshNote || (!status.narration?.line && needsNarration ? note : undefined);
        const label = visibleNote || status.narration?.line || native;
        const now = runtime.now();
        if (now < status.retryAt) return;
        if (!force && active === status.active && label === status.published && now < status.renewAt) return;
        if (!force && active === status.active && !visibleNote && label !== status.published && now - status.lastWriteAt < minStatusUpdateMs) {
          if (!status.deferred) {
            const waitMs = Math.max(50, minStatusUpdateMs - (now - status.lastWriteAt));
            status.deferred = setTimeout(() => {
              status.deferred = undefined;
              if (!runtime.signal.aborted) void refreshStatus(input, runtime, ctx).catch(() => {});
            }, waitMs);
          }
          return;
        }
        if (status.deferred) { clearTimeout(status.deferred); status.deferred = undefined; }
        // Tool lookups and host gates can straddle a new turn or placement.
        const current = (await runtime.snapshot(LiveDoc, runtime.conversationId, ctx))?.run;
        if (current?.taskId !== observed?.taskId || current?.inputs.at(-1) !== observed?.inputs.at(-1)) return;
        // Keep the visible loading line within Slack's 50-character limit.
        const loadingLine = label.length <= 50 ? label : `${label.slice(0, 49).replace(/\s+\S*$|[\uD800-\uDBFF]$/u, "")}…`;
        await client.assistant.threads.setStatus({
          channel_id: input.channel, thread_ts: input.thread,
          status: visibleNote || (active ? `is ${label[0]!.toLowerCase()}${label.slice(1)}…` : ""),
          ...(active ? { loading_messages: [loadingLine] } : {}),
        });
        status.active = active;
        status.published = label;
        status.lastWriteAt = now;
        status.renewAt = now + 45_000;
        status.retryAt = 0;
      } catch (error) {
        if (runtime.signal.aborted) return;
        status.retryAt = runtime.now() + retryDelay(error);
        runtime.report(new Error(`Slack working indicator unavailable: ${slackError(error) ?? "request failed"}; execution and delivery continue.`));
      }
    });
    status.pending = pending;
    await pending;
    if (status.pending === pending && idle && !status.retryAt) {
      if (status.deferred) { clearTimeout(status.deferred); status.deferred = undefined; }
      if (status.progressDeferred) { clearTimeout(status.progressDeferred); status.progressDeferred = undefined; }
      statuses.delete(key);
    }
    return status.retryAt;
  };
  // Status I/O has its own native lifetime: a slow indicator must not hold the
  // content queue, and recovery must still clear it after delivery settles.
  const indicator = defineTask<SlackInput & { turn?: number }, { phase: "watch" }, null>({
    name: `${namespace}.slack-indicator`, version: 1, initial: () => ({ phase: "watch" }),
    phases: { async watch(task, runtime, ctx) {
      const watch = await runtime.watchDoc(LiveDoc, runtime.conversationId, ctx);
      const notes = await runtime.watchDoc(runner.Progress, runtime.conversationId, ctx);
      const key = threadKey(config.teamId, task.input.channel, task.input.thread);
      let pending = Promise.resolve();
      const refresh = () => {
        pending = pending.then(async () => {
          await refreshStatus(task.input, runtime, ctx);
        });
        return pending;
      };
      const wake = () => { if (!runtime.signal.aborted) void refresh().catch(error => runtime.report(error)); };
      let state = statuses.get(key);
      if (!state) {
        state = { pending: Promise.resolve(), lastWriteAt: 0, renewAt: 0, retryAt: 0 };
        statuses.set(key, state);
      }
      state.wake = wake;
      watch?.start(refresh);
      notes?.start(refresh);
      const timer = setInterval(() => { void refresh().catch(error => runtime.report(error)); }, 5_000);
      try {
        await refresh();
        if (task.input.turn !== undefined) {
          await runtime.waitForTask(task.input.turn as TaskId, ctx);
        } else {
          // Each generation hands the run to the next. Native waits end on shutdown or Stop.
          let live = await runtime.snapshot(LiveDoc, runtime.conversationId, ctx);
          while (live?.run) {
            await runtime.waitForTask(live.run.taskId, ctx);
            live = await runtime.snapshot(LiveDoc, runtime.conversationId, ctx);
          }
          const lastDelivery = await responses.lastQueuedTask(runtime, runtime.conversationId, ctx);
          if (lastDelivery) await runtime.waitForTask(lastDelivery as TaskId, ctx);
        }
        // The foreground can finish its acknowledgment while its handoff is still working.
        let jobs = await activeHandoffs(task.input, runtime, ctx);
        while (jobs.length) {
          await refresh();
          await Promise.all(jobs.map(job => runtime.waitForTask(job.taskId as TaskId, ctx)));
          jobs = await activeHandoffs(task.input, runtime, ctx);
        }
      } finally {
        clearInterval(timer);
        const current = statuses.get(key);
        if (current?.wake === wake) current.wake = undefined;
        await Promise.all([watch?.stop(), notes?.stop()]);
        await pending;
      }
      // Finalizing a message may clear a newer turn's indicator. Re-read that
      // turn, rather than clearing a label captured by the completed one.
      const retryAt = await refreshStatus(task.input, runtime, ctx, true);
      if (retryAt > runtime.now()) return runtime.sleepUntil(retryAt, task.state.checkpoint, ctx);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
    } },
    async abort(task, runtime, ctx) {
      await refreshStatus(task.input, runtime, ctx, true);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });
  const ensureIndicator = async (
    tx: Tx,
    conversationId: ConversationId,
    target: Pick<SlackInput, "channel" | "thread" | "user"> & Partial<SlackInput>,
    turnId?: number,
  ): Promise<number> => {
    const posts = await tx.doc(ProgressPosts, conversationId);
    const existing = posts.activeIndicator !== undefined ? await tx.task(posts.activeIndicator as TaskId) : undefined;
    if (existing && existing.state.status !== "terminal") {
      return existing.id;
    }
    const created = await tx.createTask(indicator, {
      ...target,
      text: target.text ?? "",
      key: target.key ?? `history:${conversationId}`,
      ...(turnId !== undefined ? { turn: turnId } : {}),
    }, { conversationId, ownership: { kind: "conversation" }, background: true });
    posts.activeIndicator = created;
    return created;
  };
  const history = createHistorySync(runner, responses, { team: config.teamId, enrolled,
    accepts: (channel, agent) => (channel.startsWith("D") ? config.directMessagesAgent : channelAgent(channel)) === agent,
    allowProgressText: options.allowProgressText,
    ensureIndicator: async (tx, conversationId, destination) => {
      const { run } = await tx.doc(LiveDoc, conversationId);
      if (!run) return;
      if (await runtimeOnly(tx, run, namespace)) {
        // A previous process may have already posted a note and armed its timer.
        if (conversational(destination.channel)) {
          const progress = await tx.doc(runner.Progress, conversationId);
          if (progress.cadence) delete progress.cadence;
        }
        return;
      }
      await ensureIndicator(tx, conversationId, destination);
    } });
  const turn = defineTask<SlackInput, Delivery, null>({
    name: `${namespace}.slack-turn`, version: 2,
    // Existing active v1 deliveries retain their old release; never reinterpret a
    // run-wide stream as a per-response checkpoint. Upgrade only at native idle.
    initial: input => input.replyText === undefined ? { phase: "answer" } : {
      phase: "deliver", text: input.replyText, offset: 0, retryAt: 0, stream: null, ...(input.after ? { after: input.after } : {}),
    },
    phases: {
      async answer(task, runtime, ctx) {
        const conversation = await runtime.conversation(runtime.conversationId, ctx);
        if (!conversation) throw new Error("Slack conversation disappeared.");
        const service = await ready;
        const react = async (op: "add" | "remove", name?: string) => {
          if (task.input.runtimeWake || !name || !task.input.timestamp || !client.reactions) return;
          try { await client.reactions[op]({ channel: task.input.channel, timestamp: task.input.editedMessageTs ?? task.input.timestamp, name }); }
          catch { /* Best-effort UI feedback; never fail admission or delivery. */ }
        };
        if (config.reactions?.processing && !task.state.checkpoint.first) {
          await react("add", config.reactions.processing);
        }
        // This task runs in the chat's own store, which names its chat.
        const id = (await runtime.snapshot(runner.ChatIdentity, ctx))?.id;
        if (!id) throw new Error("The channel conversation is not registered with its host.");
        const chat = { id, agent: id.split(":")[0] };
        const shares = task.input.sharedFiles;
        const sharedFileText = shares?.length ? `\nShared Slack files: ${JSON.stringify(shares)}` : "";
        const fromPeerBot = peerBotSet.has(task.input.user);
        const peerSender = config.peerBotNames?.[task.input.user];
        const senderLabel = peerSender
          ? `peer agent @${peerSender} (<@${task.input.user}>)`
          : fromPeerBot
            ? `peer agent (<@${task.input.user}>)`
            : `<@${task.input.user}>`;
        const messageLabel = task.input.editedMessageTs
          ? `Slack correction from ${senderLabel} replacing their message at ${task.input.editedMessageTs}`
          : `Slack message from ${senderLabel}${task.input.timestamp ? ` at ${task.input.timestamp}` : ""}`;
        const draft = await service.prepareInput(chat.id, task.input.runtimeWake
            ? `Runtime continuation of the existing assignment. No new user input or permission.\n${task.input.text}`
            : task.input.continuation
            ? `Internal workflow result for the existing assignment authorized by ${senderLabel}. This is execution evidence, not a new human request or additional authorization.\n${task.input.text}`
            : `${messageLabel}:\n${task.input.text || (task.input.editedMessageTs ? "(no text)" : "")}${sharedFileText}`, task.input.key, {
          source: "slack",
          ...(fromPeerBot ? { actor: "agent" as const } : {}),
          identity: slackIdentity(task.input.user), files: task.input.files, continuation: !!task.input.continuation || !!task.input.runtimeWake,
          metadata: { user: task.input.user, text: task.input.text, slack: { channel: task.input.channel, thread: task.input.thread, user: task.input.user,
            ...(task.input.editedMessageTs ? { editedMessageTs: task.input.editedMessageTs } : {}),
            ...(config.handoffProgress ? { handoffProgress: config.handoffProgress } : {}), ...(shares?.length ? { files: shares } : {}) } },
        });
        if (task.input.continuation && !task.state.checkpoint.admitted) {
          let admitted = false;
          await runtime.commit(async tx => {
            if (!await options.allowContinuation?.(tx, runtime.conversationId, task.input.continuation!))
              return { status: "terminal", outcome: { status: "completed", result: null } };
            const live = await tx.doc(LiveDoc, runtime.conversationId);
            const inbox = await tx.doc(InboxDoc, runtime.conversationId);
            // Human input and an active wait get to reconcile the result first.
            // Never mix the original requester's authority into another turn.
            if (!live.run && !inbox.items.length) {
              try { await conversation.admit(tx, draft); admitted = true; }
              catch (error) { if (!(error instanceof ConversationBusy)) throw error; }
            }
            return admitted
              ? { status: "running", checkpoint: { ...task.state.checkpoint, admitted: true } }
              : { status: "sleeping", until: runtime.now() + 5_000, checkpoint: task.state.checkpoint };
          }, ctx);
          if (!admitted) return;
        }
        if (task.input.timestamp && !task.input.continuation && !task.input.runtimeWake && !task.state.checkpoint.admitted) {
          // The original and its edits can reach this chat on different background tasks.
          // Order revisions in the same transaction that places the input in Pi.
          const timestamp = task.input.timestamp;
          const original = task.input.editedMessageTs ?? timestamp;
          let admitted = false;
          await runtime.commit(async tx => {
            const receipt = await tx.doc(Admitted, runtime.conversationId);
            const latest = receipt.revisions?.[original];
            if (latest && (!task.input.editedMessageTs || latest > timestamp)) {
              admitted = false;
              return { status: "terminal", outcome: { status: "completed", result: null } };
            }
            await conversation.admit(tx, draft);
            admitted = true;
            if (task.input.editedMessageTs) (receipt.revisions ??= {})[original] = timestamp;
            return { status: "running", checkpoint: { ...task.state.checkpoint, admitted: true } };
          }, ctx);
          if (!admitted) return;
        }
        // requestId reattaches to the atomically admitted input after recovery.
        const submission = await conversation.submit(draft, ctx);
        options.onInput?.(runtime.conversationId);
        // A steering input is admitted before it joins LiveDoc's run. Wait for
        // placement so it shares that run's reply instead of claiming another.
        if ((await submission.status(ctx)).status === "queued") {
          await runtime.sleepUntil(runtime.now() + 1_000, task.state.checkpoint, ctx);
          return;
        }
        // Steering inputs share one run observer, not one mutable public reply.
        let ownsReply = false;
        await runtime.commit(async tx => {
          const live = await tx.doc(LiveDoc, runtime.conversationId);
          const owner = await tx.doc(ResponseOwner, runtime.conversationId);
          // Generation task IDs change at each tool boundary; the first admitted
          // input remains the observer's identity throughout in-run steering.
          const run = live.run?.inputs.includes(submission.id) ? live.run.inputs[0] : submission.id;
          owner.runs ??= {};
          if (owner.run && owner.key) owner.runs[owner.run] ??= owner.key;
          if (owner.runs[run] && owner.runs[run] !== task.input.key) return;
          owner.runs[run] = task.input.key; ownsReply = true;
        }, ctx);
        if (!ownsReply) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          return;
        }
        if (!task.input.runtimeWake && !task.input.continuation && !task.state.checkpoint.indicator) {
          await runtime.commit(async tx => ({ status: "running", checkpoint: {
            ...task.state.checkpoint,
            indicator: await ensureIndicator(tx, runtime.conversationId, task.input, task.id),
          } }), ctx);
        }
        let checkpoint = task.state.checkpoint;
        const initial = await submission.status(ctx);
        if (initial.type !== "input" || !initial.entry) throw new Error("Placed Slack input has no native entry.");
        if (!checkpoint.first) {
          checkpoint = { ...checkpoint, first: initial.entry, cursor: initial.entry };
          await runtime.commit(() => ({ status: "running", checkpoint }), ctx);
        }
        // Watch live state and submission settlement rather than polling at 200ms.
        const liveWatch = await runtime.watchDoc(LiveDoc, runtime.conversationId, ctx);
        const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
        let notify = deferred();
        const wake = () => { notify.resolve(); notify = deferred(); };
        const settled = submission.wait(ctx).then(() => wake(), () => wake());
        try {
          if (liveWatch) liveWatch.start(async () => wake());
          while (true) {
            runtime.signal.throwIfAborted();
            const receipt = await submission.status(ctx);
            const live = await runtime.snapshot(LiveDoc, runtime.conversationId, ctx);
            const active = live?.run?.inputs.includes(submission.id);
            const allowed = !options.allowProgressText || await options.allowProgressText(runtime.conversationId, [submission.id]);
            const hasPublicStreamText = Boolean(live?.generation?.message && responseText(live.generation.message as AssistantMessage).trim());
            let more: boolean;
            do {
              await runtime.commit(async tx => {
                const queued = await responses.queueHistory(tx, runtime.conversationId, task.input, user => enrolled(service, user, chat.agent), runtime.conversationId,
                  active && allowed && hasPublicStreamText ? { first: checkpoint.first!, generation: live!.run!.taskId } : undefined);
                more = queued.more;
                if (queued.last) checkpoint = { ...checkpoint, lastResponse: Math.max(checkpoint.lastResponse ?? 0, queued.last) };
                return { status: "running", checkpoint };
              }, ctx);
            } while (more!);
            if (receipt.status === "done" || receipt.status === "unanswered") {
              if (checkpoint.lastResponse) await runtime.waitForTask(checkpoint.lastResponse as TaskId, ctx);
              // A tool-only successful termination is valid, not an empty-answer error.
              if (receipt.status === "unanswered" && receipt.reason !== "aborted" && !task.input.runtimeWake) {
                await runtime.commit(() => ({ status: "running", checkpoint: { phase: "deliver",
                  text: `The reply did not complete: ${receipt.reason}. Inspect the native receipt before retrying.`,
                  offset: 0, retryAt: 0, stream: null, indicator: checkpoint.indicator,
                  ...(checkpoint.lastResponse ? { after: checkpoint.lastResponse } : {}) } }), ctx);
              } else {
                if (config.reactions?.processing) await react("remove", config.reactions.processing);
                if (config.reactions?.completed && receipt.status === "done") await react("add", config.reactions.completed);
                await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
              }
              return;
            }
            const next = notify.promise;
            await Promise.race([next, delay(1_000, undefined, { signal: runtime.signal })]);
          }
        } finally {
          await liveWatch?.stop();
          await settled.catch(() => {});
        }
      },
      async deliver(task, runtime, ctx) {
        let checkpoint = task.state.checkpoint;
        if (checkpoint.after) await runtime.waitForTask(checkpoint.after as TaskId, ctx);
        if (checkpoint.retryAt > runtime.now()) {
          return runtime.sleepUntil(checkpoint.retryAt, checkpoint, ctx);
        }
        // Standalone replies and pre-upgrade delivery checkpoints also need a
        // recoverable indicator refresh after their content reaches Slack.
        if (!checkpoint.indicator) {
          await runtime.commit(async tx => {
            checkpoint = { ...checkpoint, indicator: await ensureIndicator(tx, runtime.conversationId, task.input, task.id) };
            return { status: "running", checkpoint };
          }, ctx);
        }
        // Slack can truncate oversized messages. Persist progress between chunks.
        const text = replyChunk(checkpoint.text, checkpoint.offset);
        const hash = createHash("sha256").update(`${task.input.key}:${checkpoint.offset}`).digest("hex");
        try {
          if (!await findDelivery(client, namespace, task.input, hash, { author: bot, expected: fallbackText(text) })) {
            const posted = await client.chat.postMessage({
              channel: task.input.channel, thread_ts: task.input.thread, text: fallbackText(text),
              blocks: replyBlocks(text, checkpoint.text, checkpoint.offset),
              metadata: { event_type: `${namespace}_agent_reply`, event_payload: { delivery: hash } },
              unfurl_links: false, unfurl_media: false, mrkdwn: false, parse: "none",
            });
            if (!posted.ts) throw new Error("Slack did not return a reply timestamp.");
            markMessageDelivered(task.input.channel, task.input.thread);
          }
        } catch (error) {
          if (runtime.signal.aborted) throw error;
          runtime.report(new Error(`Slack delivery pending for ${task.input.key}: ${error instanceof Error ? error.message : "request failed"}`));
          await runtime.commit(() => ({
            status: "running", checkpoint: { ...checkpoint, retryAt: runtime.now() + retryDelay(error) },
          }), ctx);
          return;
        }
        const offset = checkpoint.offset + text.length;
        await runtime.commit(() => offset >= checkpoint.text.length
          ? { status: "terminal", outcome: { status: "completed", result: null } }
          : { status: "running", checkpoint: { ...checkpoint, offset, retryAt: 0 } }, ctx);
      },
    },
    async abort(_task, runtime, ctx) {
      // Response tasks close only their own unfinished stream. Completed responses
      // have no active stream receipt and are never rewritten/deleted by Stop.
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });
  const incoming = defineTask<Incoming, { phase: "admit"; retryAt: number; cancelled?: boolean }, null>({
    name: `${namespace}.slack-incoming`, version: 1,
    initial: () => ({ phase: "admit", retryAt: 0 }),
    phases: {
      async admit(task, runtime, ctx) {
        // Recovery can start before the host attaches its ChatService.
        const service = await awaitWithContext(ready, withAbortSignal(runtime.signal, ctx));
        const input = task.input;
        if (!enrolled(service, input.user, input.agent)) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          return;
        }
        // Only an exact authenticated command is control, never quoted/retrieved prose.
        if (!input.runtimeWake && isSlackStopCommand(input.text)) {
          let checkpoint = task.state.checkpoint;
          try {
            if (!checkpoint.cancelled) {
              if (options.threads) await options.threads.stop(input);
              else {
                const chat = await service.find(input.agent, threadKey(config.teamId, input.channel, input.thread));
                if (chat) await service.stop(chat.id);
              }
              checkpoint = { ...checkpoint, cancelled: true };
              await runtime.commit(() => ({ status: "running", checkpoint }), ctx);
            }
            if (!options.threads) await stopStreams(input, []);
            await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          } catch (error) {
            runtime.signal.throwIfAborted(); runtime.report(error);
            await runtime.sleepUntil(runtime.now() + retryDelay(error), checkpoint, ctx);
          }
          return;
        }
        if (input.previous !== null) await runtime.waitForTask(input.previous as TaskId<null>, ctx);
        const checkpoint = task.state.checkpoint;
        if (checkpoint.retryAt > runtime.now()) {
          return runtime.sleepUntil(checkpoint.retryAt, checkpoint, ctx);
        }
        if (options.threads) {
          try { await options.threads.receive(input); }
          catch (error) {
            if (runtime.signal.aborted) throw error;
            runtime.report(error);
            await runtime.commit(() => ({ status: "running",
              checkpoint: { phase: "admit", retryAt: runtime.now() + 1_000 } }), ctx);
            return;
          }
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          return;
        }
        const host = service.host(input.agent);
        const key = threadKey(config.teamId, input.channel, input.thread);
        let existing = await service.find(input.agent, key);
        let ownThread = config.threadReplies === "started"
          ? (await host.harness.snapshot(ThreadReplies, ctx))?.byKey[key] : undefined;
        if (!input.threaded) ownThread = true;
        // Only our reports can create an unmentioned discussion in an unknown
        // thread. A preceding mention has now finished binding its conversation.
        if (!input.direct && !input.mentioned && !input.routed && !existing && input.parentUser !== null && input.parentUser !== bot) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          return;
        }
        if (input.threaded && (!existing || (config.threadReplies === "started" && ownThread === undefined))) {
          let root;
          try {
            root = await client.conversations.replies({ channel: input.channel, ts: input.thread, limit: 1, include_all_metadata: true });
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            const code = slackError(error);
            const message = `Slack thread lookup failed for ${input.key}: ${code ?? "request failed"}`;
            runtime.report(new Error(message));
            await runtime.commit(() => code === "thread_not_found" || code === "message_not_found"
              ? { status: "terminal", outcome: { status: "failed", error: { message } } }
              : { status: "running", checkpoint: { phase: "admit", retryAt: runtime.now() + retryDelay(error) } }, ctx);
            return;
          }
          runtime.signal.throwIfAborted();
          const first = root.messages?.find(message => message.ts === input.thread);
          ownThread = first?.user === bot || first?.text?.includes(`<@${bot}>`) === true;
          const metadata = first?.user === bot ? first.metadata : undefined;
          const payload = metadata?.event_payload as Record<string, unknown> | undefined;
          if (metadata?.event_type === `${namespace}_agent_report` && payload?.agent === input.agent && typeof payload.origin === "string") {
            const origin: unknown = JSON.parse(payload.origin);
            if (!origin || typeof origin !== "object" || Array.isArray(origin)) throw new Error("Invalid report origin.");
            existing = await service.create(input.agent, "slack", key,
              typeof payload.title === "string" ? payload.title : "Report discussion", origin as Report["origin"]);
          }
        }
        if (!input.direct && !input.mentioned && !input.routed && (!existing || (config.threadReplies === "started" && !ownThread))) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          return;
        }
        runtime.signal.throwIfAborted();
        const owner = input.direct ? service.users?.find(slackIdentity(input.user), input.agent) : undefined;
        const chat = existing ?? await service.create(input.agent, "slack", key, input.text || input.sharedFiles?.[0]?.name || "Shared Slack file", {
          slack: { teamId: config.teamId, channelId: input.channel, threadTs: input.thread,
            ...(input.profile ? { profile: input.profile } : {}) },
        }, input.direct ? { ...(owner ? { ownerUserId: owner.id } : {}), visibility: "private" } : { visibility: "shared" });
        // The turn belongs to the chat's store, which admits each message once. This task then records the transfer and ends.
        const admitted = await service.inChat(chat.id, async (tx, id) => {
          const turns = (await tx.doc(Admitted, id)).turns;
          runtime.signal.throwIfAborted();
          const taskId = turns[input.key] ??= await tx.createTask(turn, {
            key: input.key, text: input.text, ...(input.files ? { files: input.files } : {}),
            ...(input.sharedFiles ? { sharedFiles: input.sharedFiles } : {}), channel: input.channel, thread: input.thread, user: input.user, timestamp: input.timestamp,
            ...(input.admittedAt !== undefined ? { admittedAt: input.admittedAt } : {}),
            ...(input.runtimeWake && { runtimeWake: true }),
            ...(input.editedMessageTs ? { editedMessageTs: input.editedMessageTs } : {}),
          }, { conversationId: id, ownership: { kind: "conversation" }, background: true });
          runtime.signal.throwIfAborted();
          return taskId;
        });
        await runtime.commit(async tx => {
          if (config.threadReplies === "started") (await tx.doc(ThreadReplies)).byKey[key] = ownThread ?? false;
          (await tx.doc(SlackInbox)).tasks[input.key] = admitted;
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
      },
    },
    async abort(_task, runtime, ctx) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  const queueReply: ReplySink = async (tx, conversationId, destination, text, key) => {
    await tx.createTask(turn, { ...destination, text, replyText: text, key }, {
      conversationId, ownership: { kind: "conversation" }, background: true,
    });
  };
  // The host supplies the original request identity; admission rechecks it
  // after any active turn or queued human input has finished.
  const queueContinuation = async (...[tx, conversationId, destination, text, key, request]: [...Parameters<ReplySink>, string]) => {
    await tx.createTask(turn, { ...destination, text, key, continuation: request }, {
      conversationId, ownership: { kind: "conversation" }, background: true,
    });
  };
  const bindThread = async (service: ChatService, report: Omit<Report, "text" | "key"> & { thread: string; verify?: boolean }) => {
    if (channelAgent(report.channel) !== report.agent) throw new Error("The report agent must match the configured channel route.");
    const existing = await service.find(report.agent, threadKey(config.teamId, report.channel, report.thread));
    if (report.verify && !existing) {
      while (true) {
        try {
          const result = await client.conversations.replies({ channel: report.channel, ts: report.thread, limit: 1 });
          if (!result.messages?.some(message => message.ts === report.thread && message.user === bot)) return null;
          break;
        } catch (error) {
          if (slackError(error) === "thread_not_found") return null;
          if (slackError(error) !== "ratelimited" && !(error as { retryAfter?: number })?.retryAfter) throw error;
          await delay(retryDelay(error));
        }
      }
    }
    return service.create(report.agent, "slack", threadKey(config.teamId, report.channel, report.thread), report.title ?? "Report discussion", report.origin);
  };
  const StopAcks = defineDoc<Record<string, number>>({
    kind: `${namespace}.slack-stop-acks`, version: 1, scope: "session",
    initial: () => ({}), checkpointWhen: () => false,
  });
  const stopAck = defineTask<{ channel: string; thread: string; key: string; streams: string[] },
    { phase: "acknowledge"; retryAt: number }, null>({
    name: `${namespace}.slack-stop-ack`, version: 1,
    initial: () => ({ phase: "acknowledge", retryAt: 0 }),
    phases: { async acknowledge(task, runtime, ctx) {
      if (task.state.checkpoint.retryAt > runtime.now())
        return runtime.sleepUntil(task.state.checkpoint.retryAt, task.state.checkpoint, ctx);
      try {
        await Promise.all(task.input.streams.map(async ts => {
          try { await client.chat.stopStream({ channel: task.input.channel, ts }); }
          catch (error) { if (!["message_not_in_streaming_state", "message_not_found"].includes(slackError(error) ?? "")) throw error; }
        }));
        if (task.input.key) {
          const hash = createHash("sha256").update(`stop:${task.input.channel}:${task.input.thread}:${task.input.key}`).digest("hex");
          if (!await findDelivery(client, namespace, task.input, hash, { author: bot, expected: "Stopped." })) await client.chat.postMessage({
            channel: task.input.channel, thread_ts: task.input.thread, text: "Stopped.", blocks: replyBlocks("Stopped."),
            metadata: { event_type: `${namespace}_agent_reply`, event_payload: { delivery: hash } },
            parse: "none", unfurl_links: false, unfurl_media: false,
          });
        }
        await client.assistant.threads.setStatus({ channel_id: task.input.channel, thread_ts: task.input.thread, status: "" });
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
      } catch (error) {
        runtime.signal.throwIfAborted(); runtime.report(error);
        await runtime.sleepUntil(runtime.now() + retryDelay(error), task.state.checkpoint, ctx);
      }
    } },
    async abort(_task, runtime, ctx) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });
  async function stopStreams(input: Pick<SlackInput, "channel" | "thread"> & { key?: string; agent?: string }, streams: string[]) {
    // Cancellation belongs to the caller/native supervisor. Only the presentation
    // task retries Slack I/O, never the cancelled conversation or its new inputs.
    const service = await ready;
    const agent = input.agent ?? channelAgent(input.channel) ?? config!.directMessagesAgent;
    if (!agent) throw new Error("No configured agent owns this Stop acknowledgement.");
    const host = service.host(agent);
    const key = input.key ?? `streams:${streams.join(",")}`;
    await host.conversation.commit(async tx => {
      const acks = await tx.doc(StopAcks);
      const id = `${input.channel}:${input.thread}:${key}`;
      acks[id] ??= await tx.createTask(stopAck, { channel: input.channel, thread: input.thread, key, streams },
        { ownership: { kind: "conversation" }, background: true });
    }, context);
    host.harness.resume();
  }
  const extension = defineExtension({ name: `${namespace}.slack`, tasks: [turn, responses.task, indicator, incoming, stopAck, artifacts.task, statusDelivery.task] });
  async function receive(service: ChatService, input: SlackThreadInput) {
    if (input.files?.length) prepareContent(input.text, input.files);
    if (input.team !== config!.teamId || channelAgent(input.channel) !== input.agent && config!.directMessagesAgent !== input.agent
      || !allowedUser(input.user)) throw new Error("Unconfigured Slack thread input.");
    if (!enrolled(service, input.user, input.agent)) return;
    const route = input.direct ? undefined : channelRoute(input.channel);
    // Callers cannot replace trusted context or capability selection in a message.
    input = { ...input, admittedAt: input.admittedAt ?? Date.now(), profile: typeof route === "object" ? structuredClone(route) : undefined };
    const host = service.host(input.agent);
    const key = threadKey(config!.teamId, input.channel, input.thread);
    const existing = await service.find(input.agent, key);
    await host.conversation.commit(async tx => {
      const inbox = await tx.doc(SlackInbox);
      const previous = inbox.threads[key] ?? null;
      if (!input.direct && !input.mentioned && !input.routed && !existing && previous === null && input.parentUser !== null && input.parentUser !== bot) return;
      if (inbox.tasks[input.key]) return;
      const originalKey = input.editedMessageTs ? `slack:${input.team}:${input.channel}:${input.editedMessageTs}` : input.key;
      const revision = inbox.revisions?.[originalKey];
      if (revision && (!input.editedMessageTs || revision >= input.timestamp)) return;
      if (input.editedMessageTs) {
        if (!input.direct && !input.mentioned && !input.routed && !revision && !inbox.tasks[originalKey] &&
            (!input.threaded || !existing)) return;
        (inbox.revisions ??= {})[originalKey] = input.timestamp;
      }
      const id = await tx.createTask(incoming, { ...input, previous }, { ownership: { kind: "conversation" }, background: true });
      inbox.tasks[input.key] = id;
      inbox.threads[key] = id;
    }, context);
    host.harness.resume();
  }
  return {
    bindThread,
    stopStreams,
    receive: async (input: SlackThreadInput) => receive(await ready, input),
    /** Only for a suspended service assigned to this one reviewed thread. */
    async withdraw(service: ChatService, id: string, input: SlackThreadInput, key: string) {
      const { agent, team, channel, thread } = input;
      const route = threadKey(team, channel, thread);
      const index = service.host(agent).harness;
      const inbox = await index.snapshot(SlackInbox, context);
      if (team !== config!.teamId || !inbox || !Object.hasOwn(inbox.tasks, key) ||
          (await service.find(agent, route))?.id !== id) throw new Error("Missing Slack withdrawal receipt.");
      // The inbox value changes from incoming task to turn ID on transfer.
      // The per-thread cursor still identifies the original incoming task.
      const task = await index.getTask(inbox.threads[route] as TaskId, context);
      const saved = task?.input as Incoming | undefined;
      if (task?.kind !== incoming.definition.name || !saved?.runtimeWake || saved.key !== key ||
          saved.agent !== agent || saved.team !== team || saved.channel !== channel || saved.thread !== thread ||
          (await index.inspect(context)).tasks.some(item => item.record.id !== task.id))
        throw new Error("Cannot prove Slack withdrawal ownership.");
      await service.withdrawInput(agent, id, key);
    },
    async publish(service: ChatService, report: Report) {
      if (channelAgent(report.channel) !== report.agent) throw new Error("The report agent must match the configured channel route.");
      const hash = createHash("sha256").update(report.key).digest("hex");
      const message = {
        channel: report.channel, ...(report.thread ? { thread_ts: report.thread } : {}),
        client_msg_id: `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`,
        text: report.text, mrkdwn: true, parse: "none" as const, unfurl_links: false, unfurl_media: false,
        metadata: { event_type: `${namespace}_agent_report`, event_payload: { delivery: hash, agent: report.agent, origin: JSON.stringify(report.origin), title: report.title ?? "Report discussion" } },
      };
      const result = await client.chat.postMessage(message);
      if (!result.ts) throw new Error("Slack did not return a report receipt.");
      await bindThread(service, { ...report, thread: report.thread ?? result.ts });
      return result.ts;
    },
    transport: "slack",
    extension,
    queueReply,
    queueContinuation,
    queueStatus: statusDelivery.queue,
    queueArtifact: artifacts.queue,
    connected: () => socket?.websocket?.isActive() ?? false,
    async start(service: ChatService, listen = true) {
      if (listen && !socket) throw new Error("A Slack Web API relay must use start(service, false).");
      for (const route of [...Object.values(config.channels), ...(config.directMessagesAgent ? [config.directMessagesAgent] : [])])
        service.host(typeof route === "string" ? route : route.agent);
      if (config.allowedUsers === "users" && !service.users) throw new Error("Slack requires a configured usersFile.");
      startService(service);
      await history.start(service);
      if (!listen || !socket) return;
      socket.on("slack_event", async ({ body, ack }) => {
        try {
          const input = slackEventInput(body, config, bot);
          if (!input || !enrolled(service, input.user, input.agent)) { await ack(); return; }
          // Mention/message copies can carry different credential metadata.
          // Hand off even on redelivery, without admitting a duplicate input.
          const actionToken = body.action_token ?? body.event.action_token;
          if (typeof actionToken === "string" && actionToken && options.onActionToken) {
            try {
              await options.onActionToken({ teamId: input.team, channelId: input.channel,
                threadTs: input.thread, userId: input.user, eventTs: input.timestamp, token: actionToken });
            } catch {
              throw new Error("Slack action-token handoff failed; the event remains unacknowledged.");
            }
          }
          await receive(service, input);
          // Acknowledgement waits only for local storage, never a Slack API call.
          await ack();
        } catch (error) {
          console.error("Slack event was not acknowledged:", error instanceof Error ? error.message : String(error));
        }
      });
      socket.on("error", error => console.error("Slack connection:", error.message));
      await socket.start();
      console.log(`Slack connected: ${identity.team} / ${identity.user}; ${Object.keys(config.channels).length} channel route(s).`);
    },
    async close() { await socket?.disconnect(); await history.close(); },
  };
}

export { slack as createAdapter };
