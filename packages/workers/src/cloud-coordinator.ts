import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readDocument } from "@dispatch/backend/central";
import { checkChannelWork } from "./channel-work.js";
import { sameSlackInput, slackInboxTail, slackKeyAvailable, slackReceipt } from "./slack-receipt.js";
import { BudgetDenied, type CloudUsageConfig } from "./cloud-usage.js";
import { managedPassword } from "./database-secret.js";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import { SocketModeClient, UnrecoverableSocketModeStartError } from "@slack/socket-mode";
import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from "@slack/web-api";
import { isJsonValue } from "@earendil-works/chord/json";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  chatNumber,
  chatStoreId,
  getPostgresArtifact,
  PostgresStorage,
  PostgresStorageService,
  putPostgresArtifact,
  type PostgresConnectionOptions,
} from "@dispatch/postgres";
import {
  awsGatewayAuthorization,
  inspectGatewayCatalog,
  type GatewayAliases,
  type GatewayAuthorization,
  type UnavailableGatewayAlias,
} from "@dispatch/runner/gateway";
import { agentName, loadAgent, nextScheduleAt, prevScheduleAt, type AgentSchedule, type Chat, type ChatSnapshot } from "@dispatch/runner";
import { conversationalInterval, inspectSlackEvent, isSlackStopCommand, parseSlackBotMentions, type SlackApiMethod, type SlackConfig, type SlackThreadInput } from "@dispatch/slack";
import {
  GoogleApiError,
  GoogleChatApi,
  interaction as parseGoogleChatInteraction,
  messageId as googleMessageId,
  type GoogleChatApiMethod,
  type GoogleChatConfig,
  type GoogleChatInput,
  type GoogleCredentials,
} from "@dispatch/google-chat";
import {
  baseConversationId,
  interaction as parseTeamsInteraction,
  resolveTeamsRoute,
  TeamsApi,
  TeamsApiError,
  TeamsAuthError,
  teamsThreadConfig,
  TeamsTokenVerifier,
  validateTeamsServiceUrl,
  type ServiceUrlValidationOptions,
  type TeamsApiMethod,
  type TeamsConfig,
  type TeamsCredentials,
  type TeamsInput,
  type TeamsRelayApi,
} from "@dispatch/teams";
import { CloudMcpBridge, type CloudMcpServers } from "./cloud-mcp.js";
import type {
  CloudHttpCommand,
  CoordinatorToWorkerMessage,
  GoogleChatWorkerAssignment,
  HttpChatWorkerAssignment,
  ScheduleWorkerAssignment,
  SlackWorkerAssignment,
  TeamsWorkerAssignment,
  WorkerAssignment,
  WorkerToCoordinatorMessage,
} from "./cloud-protocol.js";
import { CommandApiError, conflict, nativeHttpChat } from "./cloud-http-chat.js";
import { CloudCoordinatorStore, type CloudHttpChatRecord, type CloudScheduleRecord, type CloudThreadRecord, type SlackThreadRouteRecord, type UnclosedWorkerSession } from "./cloud-store.js";
import { SlackHandoffPending, type IdleThread } from "./threads.js";
import { resolveTlsMaterial, type TlsConfig } from "./cloud-tls.js";
import { StartupReview, type CoordinatorStartupReview } from "./startup-review.js";
import { createWorkerLauncher, type EcsLauncherConfig, type WorkerLauncher, type WorkerLauncherConfig } from "./ecs-launcher.js";
import { validateWorkspaceSyncConfig, type WorkspaceSyncConfig } from "./cloud-workspace-sync.js";

export interface CloudSlackConnectionConfig {
  config: SlackConfig;
  credentialsEnv?: string;
  credentialsFile?: string;
  botTokenEnv?: string;
  appTokenEnv?: string;
  /** Optional synthetic clients for unit/integration testing without live Slack. */
  testClients?: {
    botUserId: string;
    webClient: WebClient;
  };
}

export interface CloudGoogleChatConnectionConfig {
  config: GoogleChatConfig;
  credentialsFile?: string;
  credentialsEnv?: string;
  /** Optional synthetic API for unit/integration testing without live Google Chat/Pub/Sub. */
  testApi?: Pick<GoogleChatApi, "message" | "stopMessage" | "deleteMessage"> &
    Partial<Pick<GoogleChatApi, "verify" | "pull" | "acknowledge">>;
}

export interface CloudTeamsConnectionConfig {
  config: TeamsConfig;
  credentialsFile?: string;
  credentialsEnv?: string;
  /** Webhook path served on `teamsWebhook` (defaults to `/api/messages` for a single connection, else `/webhooks/teams/<id>`). */
  webhookPath?: string;
  /** Optional serviceUrl validation overrides (for controlled local/unit tests). */
  serviceUrlOptions?: ServiceUrlValidationOptions;
  /** Optional synthetic API for unit/integration testing without live Teams/Entra. */
  testApi?: TeamsRelayApi;
  /** Optional synthetic JWT verifier for unit/integration testing without live Microsoft JWKS. */
  testVerifyToken?: (authHeader: string | undefined, serviceUrl?: string) => Promise<unknown>;
  /**
   * Message posted immediately when a Teams request triggers a cold worker launch
   * (defaults to `"Warming up, give me a moment..."`; set to `false` to disable).
   */
  warmUpMessage?: string | false;
}

export interface CloudTeamsWebhookConfig {
  /** Plaintext HTTP port for ALB/reverse-proxy TLS-terminated Microsoft Teams Bot Framework webhooks (e.g. 3978). */
  port: number;
  host?: string;
  /** Health check path for the webhook load balancer target group (default `/health`). */
  healthPath?: string;
}

export interface CloudCommandApiConfig {
  /** Optional dedicated plaintext HTTP port for /v1/commands (defaults to healthPort if set, else main listen server). */
  port?: number;
  host?: string;
  token?: string;
  tokenEnv?: string;
  tokenFile?: string;
  /** Optional allowlist of agent IDs exposed via POST /v1/commands. */
  allowedAgents?: string[];
}

export interface CloudGatewayConfig {
  origin: string;
  auth?: "aws" | "key";
  credentialFile?: string;
  credentialEnv?: string;
  aliases?: GatewayAliases;
}

export interface WorkerProfileConfig {
  /** Full launcher override for this profile (ECS or local). */
  launcher?: WorkerLauncherConfig | WorkerLauncher;
  /** Convenience ECS overrides merged onto the default ECS launcher when `launcher` is omitted. */
  taskDefinition?: string;
  containerName?: string;
  subnets?: string[];
  securityGroups?: string[];
  assignPublicIp?: "ENABLED" | "DISABLED";
  tags?: Record<string, string>;
  /** Number of outbound-connected warm spare workers kept ready for this profile (default 0 -> scales to zero). */
  warmPoolSize?: number;
  /** Idle timeout in ms before a worker flushes Postgres stores and exits cleanly (defaults to top-level `workerIdleMs`). */
  workerIdleMs?: number;
  /** Extra non-secret env vars merged on top of top-level `workerEnv`. */
  workerEnv?: Record<string, string>;
  /** Optional persistent workspace sync (e.g. S3) hydrated on assignment and checkpointed on turn-idle/shutdown. */
  workspaceSync?: WorkspaceSyncConfig;
}

export interface CloudCoordinatorConfig {
  /** Path to company agent definitions (used to discover per-agent MCP server bindings). */
  definitionsRoot: string;
  /** Durable namespace (default "dispatch"). */
  namespace?: string;
  /** Installation prefix for PostgreSQL store IDs. */
  storeNamespace?: string;
  database: {
    urlFile?: string;
    /** Full Secrets Manager ARN. The URL must omit its password and use verified TLS. */
    passwordSecretArn?: string;
    urlEnv?: string;
    url?: string;
    caFile?: string;
  };
  listen: {
    host?: string;
    port: number;
    tls?: TlsConfig;
    /** Explicit synthetic loopback HTTP mode for local tests only. */
    allowInsecureLoopback?: boolean;
  };
  /** Origin workers dial to reach the Coordinator (e.g. https://coordinator.internal:8443). */
  publicOrigin?: string;
  /** Optional plaintext HTTP health check port (e.g. 8080 for ECS health checks). */
  healthPort?: number;
  healthHost?: string;
  gateway: CloudGatewayConfig;
  usage?: CloudUsageConfig;
  /** Use the OpenAI Responses API for these root agents and their delegates. */
  openai?: { agents: string[]; apiKeyEnv: string };
  mcpServers?: CloudMcpServers;
  slackConnections?: Record<string, CloudSlackConnectionConfig>;
  googleChatConnections?: Record<string, CloudGoogleChatConnectionConfig>;
  teamsConnections?: Record<string, CloudTeamsConnectionConfig>;
  /** Dedicated inbound HTTP listener for Microsoft Teams Bot Framework webhooks (behind HTTPS ALB/proxy). */
  teamsWebhook?: CloudTeamsWebhookConfig;
  /** Optional inbound HTTP POST /v1/commands client API (for app-integrated agents like AI Search). */
  commandApi?: CloudCommandApiConfig;
  launcher: WorkerLauncherConfig | WorkerLauncher;
  /** Number of outbound-connected warm spare Fargate workers kept ready (default 0). */
  warmPoolSize?: number;
  /** Idle timeout in ms before a worker flushes Postgres stores and exits cleanly (default 5 min). */
  workerIdleMs?: number;
  /** Extra non-secret env vars passed to launched workers (e.g. DISPATCH_DEFINITIONS_ROOT). */
  workerEnv?: Record<string, string>;
  /** Optional persistent workspace sync for the default worker profile. */
  workspaceSync?: WorkspaceSyncConfig;
  /** Optional named worker profiles (e.g. `media`, `qa`) for per-agent compute, image, IAM, and workspace persistence isolation. */
  workerProfiles?: Record<string, WorkerProfileConfig>;
  /** Optional mapping of root agent ID -> worker profile name (defaults to `"default"`). */
  agentWorkerProfiles?: Record<string, string>;
  /** Agent IDs whose declared `schedules` should be executed natively by this Cloud Coordinator. */
  scheduledAgents?: string[];
}

interface PendingToken {
  workerId: string;
  token: string;
  profile: string;
  taskId?: string;
  mode: "warm" | "direct";
  reservedThreadKey?: string;
  launchCheck?: NodeJS.Timeout;
}

interface ConnectedWorker {
  workerId: string;
  token: string;
  profile: string;
  taskId?: string;
  ws: WebSocket;
  // A durable owner write may finish after the socket closes. This intent
  // lets shutdown verify the binding without granting worker access early.
  binding?: WorkerAssignment;
  assignment?: WorkerAssignment;
  // Idle echoes the last successful receive, including a native duplicate.
  lastSlackReceive?: string;
  allowedMcpServers: Set<string>;
  readyReceived: boolean;
  supportsClose: boolean;
  supportsRecovery?: boolean;
  isolatedChat?: boolean;
  supportsWithdrawal?: boolean;
  released?: boolean;
  storageIntents: Set<string>;
  closedCleanly: boolean;
  stoppedByCoordinator: boolean;
  assignFailed: boolean;
  pendingCalls: Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>;
}

interface ProfileRuntime {
  name: string;
  launcher: WorkerLauncher;
  warmPoolSize: number;
  idleMs: number;
  workerEnv: Record<string, string>;
  workspaceSync?: WorkspaceSyncConfig;
  warmPool: ConnectedWorker[];
  unoffered: Set<PendingToken>;
  warmRetry?: NodeJS.Timeout;
  warmRetryMs?: number;
  waitingForWorker: Map<string, { resolve(w: ConnectedWorker): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>;
}

interface SlackConnectionRuntime {
  id: string;
  config: SlackConfig;
  botUserId: string;
  botToken?: string;
  webClient: WebClient;
  appToken?: string;
  receiver?: ReturnType<typeof slackReceiver>;
}

interface GoogleChatConnectionRuntime {
  id: string;
  config: GoogleChatConfig;
  api: Pick<GoogleChatApi, "message" | "stopMessage" | "deleteMessage"> &
    Partial<Pick<GoogleChatApi, "verify" | "pull" | "acknowledge">>;
  abort: AbortController;
  polling?: Promise<void>;
}

interface TeamsConnectionRuntime {
  id: string;
  config: TeamsConfig;
  webhookPath: string;
  api: TeamsRelayApi;
  verifyToken: (authHeader: string | undefined, serviceUrl?: string) => Promise<unknown>;
  serviceUrlOptions?: ServiceUrlValidationOptions;
  warmUpMessage: string | false;
}

const ALLOWED_SLACK_METHODS = new Set<SlackApiMethod>([
  "auth.test",
  "assistant.threads.setStatus",
  "chat.appendStream",
  "chat.delete",
  "chat.postMessage",
  "chat.startStream",
  "chat.stopStream",
  "chat.update",
  "conversations.replies",
  "files.completeUploadExternal",
  "files.getUploadURLExternal",
  "files.info",
  "reactions.add",
  "reactions.remove",
]);

function threadStorePrefix(storeNamespace: string, threadKey: string): string {
  const hash = createHash("sha256").update(threadKey).digest("hex").slice(0, 16);
  return `${storeNamespace}-t-${hash}`;
}

function storeIdFor(prefix: string, agent: string, chat?: string | number): string {
  return chat !== undefined ? chatStoreId(`${prefix}:${agent}`, String(chat)) : `${prefix}:${agent}`;
}

function extractSlackError(error: unknown): { message: string; code?: string; retryAfter?: number } {
  const err = error as { message?: string; data?: { error?: string }; retryAfter?: number } | undefined;
  return {
    message: err?.message ?? String(error),
    code: err?.data?.error,
    retryAfter: typeof err?.retryAfter === "number" ? err.retryAfter : undefined,
  };
}

function slackTsToMs(ts: string | undefined): number | undefined {
  if (!ts) return undefined;
  const seconds = Number.parseFloat(ts);
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 1000) : undefined;
}

// A new SDK client per attempt isolates late callbacks and keeps each ACK on
// its original transport. Never replace a socket merely because it is closing.
function slackReceiver(
  id: string,
  appToken: string,
  shutdown: AbortSignal,
  startup: AbortController,
  receive: (body: Parameters<typeof inspectSlackEvent>[0], ack: () => Promise<void>) => void,
  lost: () => void,
) {
  let state: "opening" | "connected" | "retrying" | "failed" = "opening";
  let greeted: SocketModeClient | undefined;
  let ready!: () => void;
  const first = new Promise<void>(resolve => { ready = resolve; });
  const cutoff = new AbortController();
  function failed() {
    state = "failed";
    startup.abort(new Error(`Slack Socket Mode (${id}) unavailable.`));
  }
  const stopped = supervise();
  void stopped.catch(failed);

  async function supervise() {
    let wait = 5_000;
    while (!shutdown.aborted) {
      const socket = new SocketModeClient({
        appToken,
        autoReconnectEnabled: false,
        clientOptions: {
          retryConfig: { retries: 0 },
          rejectRateLimitedCalls: true,
          timeout: 15_000,
          fetch: (url, init) => fetch(url, {
            ...init,
            signal: init?.signal ? AbortSignal.any([init.signal, shutdown]) : shutdown,
          }),
        },
      });
      const closed = new Promise<void>(resolve => socket.once("disconnected", () => { lost(); resolve(); }));
      let retiring: Promise<void> | undefined;
      let greeting: NodeJS.Timeout | undefined;
      const disconnect = () => {
        retiring ??= socket.disconnect();
        void retiring.catch(failed);
      };
      socket.once("connecting", () => {
        // The SDK installs the transport synchronously after this event.
        if (cutoff.signal.aborted) queueMicrotask(disconnect);
        else cutoff.signal.addEventListener("abort", disconnect, { once: true });
        greeting = setTimeout(disconnect, 15_000).unref();
      });
      socket.on("error", () => console.error(`Slack Socket Mode (${id}) transport error.`));
      socket.on("slack_event", ({ body, ack }) => receive(body, ack));
      let retryAfter = 0;
      try {
        await socket.start();
        clearTimeout(greeting);
        if (!retiring && socket.websocket?.isActive()) {
          greeted = socket;
          state = "connected";
          ready();
          wait = 5_000;
        }
        await closed;
      } catch (error) {
        if (shutdown.aborted) return;
        if (error instanceof WebAPIPlatformError &&
            Object.values(UnrecoverableSocketModeStartError).some(code => code === error.data.error)) {
          console.error(`Slack Socket Mode (${id}) authorization failed. Check the connection before restarting.`);
          failed();
          return;
        }
        if (error instanceof WebAPIRateLimitedError) retryAfter = error.retryAfter * 1000;
        console.error(`Slack Socket Mode (${id}) connection failed.`);
      } finally {
        greeted = undefined;
        if (state !== "failed") state = "retrying";
        clearTimeout(greeting);
        cutoff.signal.removeEventListener("abort", disconnect);
        await retiring;
      }
      if (shutdown.aborted) return;
      await delay(Math.max(wait, retryAfter), undefined, { signal: shutdown }).catch(() => {});
      wait = Math.min(wait * 2, 300_000);
    }
  }

  // A failed startup must return control to the host, not leave a partial
  // fleet listening indefinitely. The startup rollback joins this same loop.
  async function waitForGreeting() {
    const { signal } = startup;
    signal.throwIfAborted();
    const deadline = setTimeout(() => startup.abort(new Error(`Slack Socket Mode (${id}) startup timed out.`)), 60_000);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([first, cancelled]);
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
    }
  }
  return {
    // A peer can start closing before the SDK reports disconnection. Keep
    // waiting for retirement, but don't advertise this receiver as usable.
    state: () => state === "connected" && !greeted?.websocket?.isActive() ? "retrying" : state,
    waitForGreeting,
    close: () => { cutoff.abort(); return stopped; },
  };
}

// Timing out the caller must not close storage under a live callback or start
// a second shutdown. An embedded host can join the same drain again.
function coordinatorClose(drain: (remaining: () => number) => Promise<void>) {
  let draining: Promise<void> | undefined;
  return async () => {
    const deadline = Date.now() + 25_000;
    const remaining = () => Math.max(1, deadline - Date.now());
    draining ??= drain(remaining);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([draining, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Coordinator shutdown incomplete.")), remaining());
      })]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Long-term company-neutral Dispatch Cloud Coordinator:
 * - Owns PostgreSQL storage (layout 2), Slack Socket Mode connections, inference gateway authentication, and shared MCP servers.
 * - Spawns isolated per-thread ECS Fargate (or local) workers with zero privileged credentials.
 * - Keeps an optional outbound-connected warm spare pool for sub-second cold starts and bursts horizontally without limits.
 * - Recovers crashed/OOM workers safely by verifying task termination (ECS DescribeTasks lastStatus=STOPPED) before retiring remote sessions.
 */
export async function startCloudCoordinator(config: CloudCoordinatorConfig, startupSignal?: AbortSignal) {
  return startCoordinator(config, startupSignal);
}

/** Same owner and cleanup as ordinary startup, but require explicit authorization before execution. */
export async function startReviewedCloudCoordinator(
  config: CloudCoordinatorConfig, policy: CoordinatorStartupReview, startupSignal: AbortSignal,
) {
  if (typeof policy?.readRelease !== "function" || !startupSignal) throw new Error("Missing startup review controls.");
  return startCoordinator(config, startupSignal, policy);
}

async function startCoordinator(config: CloudCoordinatorConfig, startupSignal?: AbortSignal, policy?: CoordinatorStartupReview) {
  startupSignal?.throwIfAborted();
  const startup = new AbortController();
  const abort = () => startup.abort(startupSignal?.reason);
  startupSignal?.addEventListener("abort", abort, { once: true });
  const resources = new AsyncDisposableStack();
  let rollback = () => resources.disposeAsync();
  try {
    return await openCoordinator(config, resources, startup, drain => { rollback = drain; }, policy);
  } catch (error) {
    try {
      await rollback();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Coordinator startup and cleanup failed.");
    }
    throw error;
  } finally {
    startupSignal?.removeEventListener("abort", abort);
  }
}

async function openCoordinator(
  config: CloudCoordinatorConfig,
  resources: AsyncDisposableStack,
  startup: AbortController,
  onFailure: (drain: () => Promise<void>) => void,
  policy?: CoordinatorStartupReview,
) {
  const storeNamespace = config.storeNamespace ?? "cloud";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(storeNamespace)) {
    throw new Error("storeNamespace must be lowercase alphanumeric/hyphen.");
  }
  let review = policy && resources.use(new StartupReview(policy, startup));
  if (review) {
    const teams = Object.values(config.teamsConnections ?? {});
    if (config.listen.allowInsecureLoopback ||
        (!teams.length && !Object.keys(config.slackConnections ?? {}).length) ||
        Object.keys(config.googleChatConnections ?? {}).length || (teams.length && !config.teamsWebhook) ||
        teams.some(c => c.testApi || c.testVerifyToken || c.serviceUrlOptions) ||
        Object.values(config.slackConnections ?? {}).some(c => c.testClients)) {
      throw new Error("Startup review requires authenticated push receivers.");
    }
  }
  const idleMs = config.workerIdleMs ?? 300_000;
  const warmPoolSize = Math.max(0, config.warmPoolSize ?? 0);

  // 1. Resolve PostgreSQL connection
  let connectionString = config.database.url;
  if (!connectionString && config.database.urlFile) {
    connectionString = (await readFile(config.database.urlFile, "utf8")).trim();
  }
  if (!connectionString && config.database.urlEnv) {
    connectionString = process.env[config.database.urlEnv]?.trim();
  }
  if (!connectionString) throw new Error("Coordinator requires database.url, database.urlFile, or database.urlEnv.");
  const pgOptions: PostgresConnectionOptions = {
    connectionString,
    ...(config.database.passwordSecretArn !== undefined
      ? { password: managedPassword(config.database.passwordSecretArn, connectionString) } : {}),
    ...(config.database.caFile ? { ca: await readFile(config.database.caFile, "utf8") } : {}),
  };

  // 2. Open pure-Postgres Coordinator state store + Pi Durable PostgresStorageService
  startup.signal.throwIfAborted();
  const cloudStore = await CloudCoordinatorStore.open(pgOptions);
  resources.defer(() => cloudStore.close());
  await cloudStore.beginStartup(review?.boot);
  startup.signal.throwIfAborted();
  if (policy) console.log(`DISPATCH_STARTUP_HELD until=${policy.until}`);
  const authorizedPrefixes = new Set<string>();
  const storageService = new PostgresStorageService(pgOptions, id => {
    const match = /^([a-z][a-z0-9-]+):([A-Za-z0-9._-]+)(?::chat:([1-9][0-9]{0,15}))?$/.exec(id);
    return !!match && authorizedPrefixes.has(match[1]!);
  });
  resources.defer(() => storageService.close());

  // 3. Connect Coordinator-owned Inference Gateway authorization
  const directAgents = new Set(config.openai?.agents);
  if (config.usage?.admissionArn && directAgents.size) throw Error("Usage admission requires gateway routing.");
  const directKey = config.openai && process.env[config.openai.apiKeyEnv]?.trim();
  if (config.openai && !directKey) throw new Error("Missing configured OpenAI API key.");
  const directModels = directAgents.size ? openaiProvider().getModels() : [];
  const directCatalog = { version: 1, connections: [
    { id: "openai", provider: "openai", name: "OpenAI", models: directModels },
  ] };
  function aliasesFor(agent: string): GatewayAliases | undefined {
    return directAgents.has(agent) ? { openai: "provider:openai" } : config.gateway.aliases;
  }
  const gatewayOrigin = new URL(config.gateway.origin).origin;
  const usage = config.usage ? await cloudStore.openUsage(config.usage, storeNamespace, gatewayOrigin) : undefined;
  if (usage) resources.defer(() => usage.close());
  startup.signal.throwIfAborted();
  let gatewayAuth: GatewayAuthorization;
  if (config.gateway.auth === "aws") {
    gatewayAuth = awsGatewayAuthorization(gatewayOrigin);
  } else {
    let rawKey = config.gateway.credentialEnv ? process.env[config.gateway.credentialEnv]?.trim() : undefined;
    if (!rawKey && config.gateway.credentialFile) {
      const parsed = JSON.parse(await readFile(config.gateway.credentialFile, "utf8")) as { key?: string; token?: string };
      rawKey = parsed.key ?? parsed.token;
    }
    if (!rawKey) throw new Error("Coordinator gateway requires auth: \"aws\" or a gateway key.");
    const fixedKey = rawKey;
    gatewayAuth = async () => fixedKey;
  }

  type AgentModelIssue = { agent: string; provider: string; modelId: string; reason: string };
  type GatewayReadiness = {
    status: "pending" | "ready" | "degraded";
    checkedAt: string | null;
    ok: boolean;
    error?: string;
    availableAliases: string[];
    unavailableAliases: UnavailableGatewayAlias[];
    agentIssues: Record<string, AgentModelIssue[]>;
  };
  type WorkerFailureKind = "assign" | "receive" | "startup-recovery" | "crash-recovery" | "schedule";
  type WorkerFailureRecord = {
    at: string;
    kind: WorkerFailureKind;
    agent: string;
    threadKey: string;
    workerId?: string;
    error: string;
  };

  let gatewayReadiness: GatewayReadiness = {
    status: "pending",
    checkedAt: null,
    ok: false,
    availableAliases: [],
    unavailableAliases: [],
    agentIssues: {},
  };
  const readinessAbort = new AbortController();
  const recentWorkerFailures: WorkerFailureRecord[] = [];
  const workerFailureCountsByAgent = new Map<string, number>();

  // Health is also served on an unauthenticated listener. Never publish caller
  // keys, worker identifiers, provider responses or historical error detail.
  const failureKey = randomBytes(32);
  const opaqueRoute = (route: string) => createHmac("sha256", failureKey).update(route).digest("hex").slice(0, 16);
  function recordWorkerFailure(failure: Omit<WorkerFailureRecord, "at">) {
    const entry: WorkerFailureRecord = {
      at: new Date().toISOString(), kind: failure.kind, agent: failure.agent,
      threadKey: opaqueRoute(failure.threadKey), error: "Worker operation failed.",
    };
    recentWorkerFailures.push(entry);
    if (recentWorkerFailures.length > 50) recentWorkerFailures.shift();
    workerFailureCountsByAgent.set(entry.agent, (workerFailureCountsByAgent.get(entry.agent) ?? 0) + 1);
    console.error(`DISPATCH_WORKER_FAILURE ${JSON.stringify(entry)}`);
  }

  function configuredAgentIds(): string[] {
    const ids = new Set<string>();
    for (const conn of Object.values(config.slackConnections ?? {})) {
      if (conn.config.directMessagesAgent) ids.add(conn.config.directMessagesAgent);
      for (const route of Object.values(conn.config.channels)) {
        ids.add(typeof route === "string" ? route : route.agent);
      }
    }
    for (const conn of Object.values(config.googleChatConnections ?? {})) {
      for (const agentId of Object.values(conn.config.spaces)) ids.add(agentId);
    }
    for (const conn of Object.values(config.teamsConnections ?? {})) {
      for (const route of Object.values(conn.config.conversations ?? {})) {
        ids.add(typeof route === "string" ? route : route.agent);
      }
      for (const route of Object.values(conn.config.tenants ?? {})) {
        ids.add(typeof route === "string" ? route : route.agent);
      }
      if (conn.config.personalChats) {
        ids.add(typeof conn.config.personalChats === "string" ? conn.config.personalChats : conn.config.personalChats.agent);
      }
    }
    for (const agentId of config.scheduledAgents ?? []) ids.add(agentId);
    for (const agentId of Object.keys(config.agentWorkerProfiles ?? {})) ids.add(agentId);
    for (const agentId of config.commandApi?.allowedAgents ?? []) ids.add(agentId);
    return [...ids].sort();
  }

  async function checkGatewayReadiness(timeoutMs = 15_000): Promise<GatewayReadiness> {
    const checkedAt = new Date().toISOString();
    const signal = AbortSignal.any([readinessAbort.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      const report = await inspectGatewayCatalog(gatewayOrigin, gatewayAuth, config.gateway.aliases ?? {}, { signal });
      const unavailableByAlias = new Map(report.unavailableAliases.map(item => [item.alias, item]));
      const availableProviders = new Set([...report.connections, ...report.availableAliases]);
      const agentIssues: Record<string, AgentModelIssue[]> = {};
      for (const agentId of configuredAgentIds()) {
        if (directAgents.has(agentId)) continue;
        try {
          const loaded = await loadAgent(config.definitionsRoot, agentId);
          const issues: AgentModelIssue[] = [];
          const seen = new Set<string>();
          const visit = (node: typeof loaded) => {
            if (seen.has(node.id)) return;
            seen.add(node.id);
            const provider = node.model.provider;
            const unavailable = unavailableByAlias.get(provider);
            if (unavailable) {
              issues.push({ agent: node.id, provider, modelId: node.model.id, reason: unavailable.reason });
            } else if (!availableProviders.has(provider)) {
              issues.push({
                agent: node.id,
                provider,
                modelId: node.model.id,
                reason: `Model provider ${provider} is not available in the gateway catalog.`,
              });
            }
            for (const child of node.delegateAgents ?? []) visit(child);
            if (node.handoffAgent) visit(node.handoffAgent);
          };
          visit(loaded);
          if (issues.length) agentIssues[agentId] = issues;
        } catch (error) {
          console.error(`Failed to load agent definition for ${agentId}:`, error);
          agentIssues[agentId] = [
            {
              agent: agentId,
              provider: "",
              modelId: "",
              reason: "Failed to load agent definition.",
            },
          ];
        }
      }
      const ok = report.unavailableAliases.length === 0 && Object.keys(agentIssues).length === 0;
      gatewayReadiness = {
        status: ok ? "ready" : "degraded",
        checkedAt,
        ok,
        availableAliases: report.availableAliases,
        unavailableAliases: report.unavailableAliases,
        agentIssues,
      };
      if (ok) {
        console.log(`DISPATCH_GATEWAY_READINESS_OK ${JSON.stringify(gatewayReadiness)}`);
      } else {
        console.error(`DISPATCH_GATEWAY_READINESS_DEGRADED ${JSON.stringify(gatewayReadiness)}`);
      }
    } catch (error) {
      if (readinessAbort.signal.aborted) return gatewayReadiness;
      gatewayReadiness = {
        status: "degraded",
        checkedAt,
        ok: false,
        error: "Gateway readiness check failed.",
        availableAliases: [],
        unavailableAliases: [],
        agentIssues: {},
      };
      console.error(`DISPATCH_GATEWAY_READINESS_DEGRADED ${JSON.stringify(gatewayReadiness)}`);
    }
    return gatewayReadiness;
  }

  // 4. Connect shared Coordinator-owned MCP servers (Wiki, Wiki.js, archives, etc.)
  startup.signal.throwIfAborted();
  const mcpBridge = await CloudMcpBridge.open(config.mcpServers, config.definitionsRoot, !!usage);
  resources.defer(() => mcpBridge.close());
  startup.signal.throwIfAborted();

  // Cache agent -> required MCP server list from definitionsRoot (recursively including delegates/handoffs)
  const agentMcpCache = new Map<string, string[]>();
  async function getAgentMcpServers(agentId: string): Promise<string[]> {
    const cached = agentMcpCache.get(agentId);
    if (cached) return cached;
    const loaded = await loadAgent(config.definitionsRoot, agentId);
    const collect = (a: typeof loaded, acc = new Set<string>()): string[] => {
      for (const name of a.mcp ?? []) acc.add(name);
      for (const child of a.delegateAgents ?? []) collect(child, acc);
      if (a.handoffAgent) collect(a.handoffAgent, acc);
      return [...acc];
    };
    const names = collect(loaded);
    agentMcpCache.set(agentId, names);
    return names;
  }

  // 5. Initialize WorkerLauncher & named WorkerProfiles (ECS Fargate or local process)
  const defaultLauncher: WorkerLauncher =
    "launch" in config.launcher ? config.launcher : createWorkerLauncher(config.launcher);
  const baseEcsConfig: EcsLauncherConfig | undefined =
    !("launch" in config.launcher) && config.launcher.type === "ecs" ? config.launcher : undefined;

  if (config.workspaceSync) validateWorkspaceSyncConfig(config.workspaceSync);
  const profiles = new Map<string, ProfileRuntime>();
  const defaultProfile: ProfileRuntime = {
    name: "default",
    launcher: defaultLauncher,
    warmPoolSize,
    idleMs,
    workerEnv: { ...config.workerEnv },
    ...(config.workspaceSync ? { workspaceSync: config.workspaceSync } : {}),
    warmPool: [],
    unoffered: new Set(),
    waitingForWorker: new Map(),
  };
  profiles.set("default", defaultProfile);

  for (const [profileName, spec] of Object.entries(config.workerProfiles ?? {})) {
    if (!profileName || profileName === "default" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(profileName)) {
      throw new Error(`Invalid worker profile name: ${JSON.stringify(profileName)}`);
    }
    if (spec.workspaceSync) validateWorkspaceSyncConfig(spec.workspaceSync);
    let profileLauncher: WorkerLauncher;
    if (spec.launcher) {
      profileLauncher = "launch" in spec.launcher ? spec.launcher : createWorkerLauncher(spec.launcher);
    } else if (
      spec.taskDefinition ||
      spec.containerName ||
      spec.subnets ||
      spec.securityGroups ||
      spec.assignPublicIp ||
      spec.tags
    ) {
      if (!baseEcsConfig) {
        throw new Error(`Worker profile "${profileName}" specifies ECS overrides, but default launcher is not an ECS launcher config.`);
      }
      profileLauncher = createWorkerLauncher({
        ...baseEcsConfig,
        ...(spec.taskDefinition ? { taskDefinition: spec.taskDefinition } : {}),
        ...(spec.containerName ? { containerName: spec.containerName } : {}),
        ...(spec.subnets ? { subnets: spec.subnets } : {}),
        ...(spec.securityGroups ? { securityGroups: spec.securityGroups } : {}),
        ...(spec.assignPublicIp ? { assignPublicIp: spec.assignPublicIp } : {}),
        tags: { ...baseEcsConfig.tags, ...spec.tags },
      });
    } else {
      profileLauncher = defaultLauncher;
    }
    profiles.set(profileName, {
      name: profileName,
      launcher: profileLauncher,
      warmPoolSize: Math.max(0, spec.warmPoolSize ?? 0),
      idleMs: spec.workerIdleMs ?? idleMs,
      workerEnv: { ...config.workerEnv, ...spec.workerEnv },
      ...(spec.workspaceSync ? { workspaceSync: spec.workspaceSync } : {}),
      warmPool: [],
      unoffered: new Set(),
      waitingForWorker: new Map(),
    });
  }

  for (const [agentId, profileName] of Object.entries(config.agentWorkerProfiles ?? {})) {
    if (!profiles.has(profileName)) {
      throw new Error(`agentWorkerProfiles[${JSON.stringify(agentId)}] references unknown worker profile ${JSON.stringify(profileName)}.`);
    }
  }

  const resolveProfileForAgent = (agentId: string): ProfileRuntime => {
    const name = config.agentWorkerProfiles?.[agentId] ?? "default";
    return profiles.get(name) ?? defaultProfile;
  };

  const launcherForProfile = (profileName?: string): WorkerLauncher =>
    (profileName ? profiles.get(profileName)?.launcher : undefined) ?? defaultLauncher;

  const totalWarmWorkers = () => {
    let total = 0;
    for (const p of profiles.values()) total += p.warmPool.length;
    return total;
  };

  const profileStatusSummary = () =>
    Object.fromEntries(
      [...profiles.values()].map(p => [p.name, { warmWorkers: p.warmPool.length, launching: warmLaunchCount(p) }]),
    );

  // 6. Setup TLS / HTTP server for Worker WSS + Model Proxy
  const listenHost = config.listen.host ?? "0.0.0.0";
  const insecureLoopback = Boolean(config.listen.allowInsecureLoopback);
  startup.signal.throwIfAborted();
  const tlsMaterial = insecureLoopback
    ? undefined
    : await resolveTlsMaterial(
        config.listen.tls ?? {
          selfSignedHosts: [
            ...(config.publicOrigin ? [new URL(config.publicOrigin).hostname] : []),
            "localhost",
            "127.0.0.1",
          ],
        },
      );

  const pendingTokens = new Map<string, PendingToken>();
  const workersById = new Map<string, ConnectedWorker>();
  const workersByToken = new Map<string, ConnectedWorker>();
  const threadWorkers = new Map<string, ConnectedWorker>();
  const httpWorkers = new Map<string, ConnectedWorker>();
  const pendingStorage = new Map<string, Set<Promise<void>>>();
  // Authentication ends at disconnect. A binding outlives the socket until
  // the route and storage are clear, including time spent awaiting a retry.
  const pendingBindings = new Map<string, ConnectedWorker>();
  const threadLocks = new Map<string, Promise<unknown>>();
  type RetryKey = string | ConnectedWorker | symbol;
  const threadRetries = new Map<RetryKey, NodeJS.Timeout>();
  const threadRetryDelay = new Map<RetryKey, number>();
  const activeStartupProgress = new Map<string, { record: CloudThreadRecord; latestPendingTs: string; cancel: () => void }>();
  // A receipt lives only until this thread's pending inputs are admitted or cancelled.
  type StartupReceipt = { key: string; sentAt?: number };
  const startupReceipts = new Map<string, StartupReceipt>();
  const startupNotices = new Set<Promise<void>>();
  function trackNotice(notice: Promise<void>) {
    startupNotices.add(notice);
    void notice.catch(() => console.error("Startup notice unconfirmed.")).finally(() => startupNotices.delete(notice));
  }

  // Optional notices do not gate cancellation or admission. A missing
  // acknowledgment needs independent reconciliation, never another POST.
  async function postNotice(thread: string, key: string, kind: "startup" | "stop", send: () => Promise<string | undefined>) {
    try {
      if (!await cloudStore.claimNotice(thread, key, kind)) return;
      const receipt = await send();
      if (!receipt) throw new Error("Missing notice receipt.");
      await cloudStore.confirmNotice(thread, key, kind, receipt);
    } catch {
      console.error(`Channel ${kind} notice unconfirmed.`);
    }
  }

  const slackConns = new Map<string, SlackConnectionRuntime>();
  const slackEvents = new Set<Promise<void>>();
  const teamsEvents = new Set<Promise<void>>();
  const slackShutdown = new AbortController();
  const startupThreads = new Set<string>();
  const commands = new Set<Promise<void>>();
  const launches = new Set<Promise<string>>();
  const googleChatConns = new Map<string, GoogleChatConnectionRuntime>();
  const teamsConns = new Map<string, TeamsConnectionRuntime>();
  let commandToken: string | undefined;
  if (config.commandApi) {
    commandToken = config.commandApi.token?.trim();
    if (!commandToken && config.commandApi.tokenFile) {
      commandToken = (await readFile(config.commandApi.tokenFile, "utf8")).trim();
    }
    if (!commandToken && config.commandApi.tokenEnv) {
      commandToken = process.env[config.commandApi.tokenEnv]?.trim();
    }
    if (!commandToken) {
      throw new Error("Coordinator commandApi requires token, tokenFile, or tokenEnv.");
    }
  }
  interface RuntimeScheduleEntry {
    key: string;
    agentId: string;
    schedule: AgentSchedule;
    signature: string;
    state: CloudScheduleRecord;
    uncertain?: boolean;
    pendingClaim?: symbol;
  }
  const runtimeSchedules = new Map<string, RuntimeScheduleEntry>();
  let scheduleTimer: ReturnType<typeof setInterval> | undefined;
  let starting = true;
  let closing = false;
  let slackClose: ReturnType<typeof stopSlack> | undefined;

  const getSchedulesStatus = () =>
    [...runtimeSchedules.values()].map(e => ({
      agent: e.agentId,
      id: e.schedule.id,
      cron: e.schedule.cron,
      timezone: e.schedule.timezone,
      kind: "command" in e.schedule ? "program" : "prompt",
      nextAt: e.state.nextAt ? new Date(e.state.nextAt).toISOString() : null,
      lastRunAt: e.state.lastRunAt ? new Date(e.state.lastRunAt).toISOString() : null,
      lastStatus: e.state.lastStatus,
      lastError: e.state.lastError == null ? null : "Schedule operation failed.",
      active: Boolean(e.state.activeRunKey) && e.state.lastStatus !== "held",
    }));

  const serializeThread = <T>(threadKey: string, action: () => Promise<T>): Promise<T> => {
    const next = (threadLocks.get(threadKey) ?? Promise.resolve()).catch(() => {}).then(action);
    threadLocks.set(threadKey, next);
    void next.finally(() => {
      if (threadLocks.get(threadKey) === next) threadLocks.delete(threadKey);
    }).catch(() => {});
    return next;
  };

  function authenticateWorkerBearer(header: string | undefined): ConnectedWorker | undefined {
    const raw = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (raw.length < 32) return undefined;
    const rawBuf = Buffer.from(raw);
    for (const [tok, worker] of workersByToken) {
      const tokBuf = Buffer.from(tok);
      if (tokBuf.length === rawBuf.length && timingSafeEqual(tokBuf, rawBuf)) return worker;
    }
    return undefined;
  }

  function consumePendingToken(header: string | undefined): PendingToken | undefined {
    const raw = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (raw.length < 32) return undefined;
    const rawBuf = Buffer.from(raw);
    for (const [tok, entry] of pendingTokens) {
      const tokBuf = Buffer.from(tok);
      if (tokBuf.length === rawBuf.length && timingSafeEqual(tokBuf, rawBuf)) {
        pendingTokens.delete(tok);
        return entry;
      }
    }
    return undefined;
  }

  async function handleModelProxy(req: IncomingMessage, res: ServerResponse) {
    const worker = authenticateWorkerBearer(req.headers.authorization);
    if (!worker?.assignment || !req.url?.startsWith("/model/v1/")) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const rawPath = req.url.slice("/model".length); // "/v1/..."
    let upstreamPath: string;
    if (req.method === "GET" && rawPath === "/v1/catalog") {
      upstreamPath = "/v1/catalog";
    } else if (req.method === "POST" && rawPath === "/v1/responses") {
      upstreamPath = "/v1/responses";
    } else {
      const connection = /^\/v1\/connections\/([a-zA-Z0-9_.:-]+)(\/messages)?$/.exec(rawPath);
      if (req.method !== "POST" || !connection || [".", ".."].includes(connection[1]!)) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      upstreamPath = `/v1/connections/${encodeURIComponent(connection[1]!)}${connection[2] ? "/messages" : ""}`;
    }
    const assignment = worker.assignment;
    const agent = assignment.agent;
    const direct = directAgents.has(agent);
    if (direct && req.method === "GET" && upstreamPath === "/v1/catalog") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(directCatalog));
      return;
    }
    if (direct && (req.method !== "POST" || upstreamPath !== "/v1/responses")) {
      res.writeHead(403).end("Unsupported OpenAI operation");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let body = Buffer.concat(chunks);
    if (direct) {
      // The worker's Responses transport qualifies model IDs with the provider group.
      try {
        const payload = JSON.parse(body.toString("utf8"));
        const model = directModels.find(m => `openai/${m.id}` === payload?.model);
        if (!model) throw new Error("Unknown model");
        body = Buffer.from(JSON.stringify({ ...payload, model: model.id }));
      } catch {
        res.writeHead(400).end("Invalid OpenAI model or request body");
        return;
      }
    }
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const sendUpstream = async (forceRefresh: boolean) => {
      const token = direct ? directKey : await gatewayAuth({ forceRefresh, signal: controller.signal });
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
      };
      if (req.headers["content-type"]) headers["content-type"] = String(req.headers["content-type"]);
      if (req.headers.accept) headers.accept = String(req.headers.accept);
      const capture = !direct && req.method === "POST"
        ? await usage?.begin(assignment, req.headers["x-dispatch-usage"]) : undefined;
      if (capture) headers.traceparent = capture.traceparent;
      const response = await fetch(direct ? "https://api.openai.com/v1/responses" : `${gatewayOrigin}${upstreamPath}`, {
        method: req.method ?? "GET",
        headers,
        ...(body.length && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
        redirect: "error",
        signal: controller.signal,
      });
      await capture?.received(response);
      return response;
    };
    try {
      let upstream = await sendUpstream(false);
      if (!direct && upstream.status === 401) {
        await upstream.body?.cancel();
        upstream = await sendUpstream(true);
      }
      if (direct) {
        console.info(JSON.stringify({ event: "openai.responses", agent, status: upstream.status,
          requestId: upstream.headers.get("x-request-id") }));
      }
      const outHeaders: Record<string, string> = {};
      const ct = upstream.headers.get("content-type");
      if (ct) outHeaders["content-type"] = ct;
      res.writeHead(upstream.status, outHeaders);
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(value)) {
            await new Promise<void>(r => res.once("drain", r));
          }
        }
      } finally {
        reader.releaseLock();
      }
      res.end();
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(error instanceof BudgetDenied ? 403 : 502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: error instanceof BudgetDenied ? error.message : "Model service unavailable." } }));
      } else {
        res.destroy();
      }
    }
  }

  const MAX_SLACK_FILE_BYTES = 100 * 1024 * 1024;
  const isSlackDownloadHost = (url: URL) =>
    url.protocol === "https:" && (url.hostname === "files.slack.com" || url.hostname.endsWith(".slack.com"));

  async function handleSlackFileProxy(req: IncomingMessage, res: ServerResponse) {
    const worker = authenticateWorkerBearer(req.headers.authorization);
    const assignment = worker?.assignment;
    if (!assignment || (assignment.kind && assignment.kind !== "slack")) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const conn = slackConns.get(assignment.connectionId);
    if (!conn?.botToken) {
      res.writeHead(404).end("Slack connection unavailable");
      return;
    }
    const rawId = decodeURIComponent((req.url ?? "").slice("/slack/files/".length).split("?")[0] ?? "").trim();
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(rawId)) {
      res.writeHead(400).end("Invalid Slack file ID");
      return;
    }

    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const info = (await conn.webClient.files.info({ file: rawId })) as {
        ok?: boolean;
        file?: {
          id?: string;
          name?: string;
          mimetype?: string;
          size?: number;
          url_private_download?: string;
          url_private?: string;
          transcription?: { status?: string; preview?: { content?: string }; text?: string };
        };
      };
      const file = info.file;
      const downloadUrlRaw = file?.url_private_download || file?.url_private;
      if (!file || !downloadUrlRaw) {
        res.writeHead(404).end("Slack file not found or has no download URL");
        return;
      }
      if (typeof file.size === "number" && file.size > MAX_SLACK_FILE_BYTES) {
        res.writeHead(413).end(`Slack file exceeds ${MAX_SLACK_FILE_BYTES} byte limit`);
        return;
      }

      let currentUrl = new URL(downloadUrlRaw);
      if (!isSlackDownloadHost(currentUrl)) {
        res.writeHead(403).end("Refused non-Slack file download host");
        return;
      }

      let upstream: Response | undefined;
      for (let hop = 0; hop < 4; hop++) {
        const headers: Record<string, string> = {};
        if (isSlackDownloadHost(currentUrl)) {
          headers.authorization = `Bearer ${conn.botToken}`;
        }
        upstream = await fetch(currentUrl, { headers, redirect: "manual", signal: controller.signal });
        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get("location");
          await upstream.body?.cancel().catch(() => {});
          if (!location) break;
          const nextUrl = new URL(location, currentUrl);
          if (nextUrl.protocol !== "https:") {
            res.writeHead(502).end("Refused insecure redirect");
            return;
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }

      if (!upstream || !upstream.ok || !upstream.body) {
        const status = upstream?.status ?? 502;
        await upstream?.body?.cancel().catch(() => {});
        res.writeHead(status >= 400 ? status : 502).end(`Slack file download failed (HTTP ${status})`);
        return;
      }

      const contentLength = Number(upstream.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_SLACK_FILE_BYTES) {
        await upstream.body.cancel().catch(() => {});
        res.writeHead(413).end(`Slack file exceeds ${MAX_SLACK_FILE_BYTES} byte limit`);
        return;
      }

      const outHeaders: Record<string, string> = {
        "content-type": file.mimetype || upstream.headers.get("content-type") || "application/octet-stream",
        "x-slack-file-id": file.id || rawId,
        "x-slack-file-name": encodeURIComponent(file.name || rawId),
        ...(file.mimetype ? { "x-slack-file-mime": file.mimetype } : {}),
        ...(typeof file.size === "number" ? { "x-slack-file-size": String(file.size) } : {}),
      };
      const transcriptText =
        typeof file.transcription?.text === "string" && file.transcription.text.trim()
          ? file.transcription.text.trim()
          : typeof file.transcription?.preview?.content === "string" && file.transcription.preview.content.trim()
            ? file.transcription.preview.content.trim()
            : undefined;
      if (transcriptText) {
        outHeaders["x-slack-file-transcription-b64"] = Buffer.from(transcriptText, "utf8").toString("base64");
      }

      res.writeHead(200, outHeaders);
      const reader = upstream.body.getReader();
      let written = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          written += value.byteLength;
          if (written > MAX_SLACK_FILE_BYTES) {
            await reader.cancel().catch(() => {});
            res.destroy(new Error("Slack file exceeded byte limit during streaming"));
            return;
          }
          if (!res.write(value)) {
            await new Promise<void>(resolveWrite => res.once("drain", resolveWrite));
          }
        }
      } finally {
        reader.releaseLock();
      }
      res.end();
    } catch (error) {
      if (!res.headersSent) {
        const err = extractSlackError(error);
        const status = err.code === "file_not_found" || err.code === "file_deleted" ? 404 : 502;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err.message, ...(err.code ? { code: err.code } : {}) }));
      } else {
        res.destroy();
      }
    }
  }

  function authenticateCommandBearer(header: string | undefined): boolean {
    if (!commandToken) return false;
    const raw = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!raw) return false;
    const a = Buffer.from(raw);
    const b = Buffer.from(commandToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function formatHttpChat(record: CloudHttpChatRecord) {
    return {
      id: record.chatId,
      agent: record.agentId,
      createdAt: record.createdAt,
      source: record.source,
      title: record.title,
      ...(record.origin !== undefined ? { origin: record.origin } : {}),
    };
  }

  const namespace = config.namespace ?? "dispatch";

  // PostgreSQL text must round-trip. In particular, do not alias distinct keys
  // by replacing unmatched surrogates with the same replacement character.
  const httpText = (value: unknown): value is string => typeof value === "string" && !/[\0\uD800-\uDFFF]/u.test(value);

  function httpChatId(agent: string, key: string) {
    return `${agent}:${createHash("sha256").update(`${agent}\0${key}`).digest("hex").slice(0, 16)}`;
  }

  function checkHttpRoute(record: CloudHttpChatRecord) {
    if (!agentName.test(record.agentId) || record.chatId !== httpChatId(record.agentId, record.chatKey) ||
        record.threadKey !== `http:${record.agentId}:${record.chatKey}` ||
        record.storePrefix !== threadStorePrefix(storeNamespace, record.threadKey)) {
      conflict("HTTP conversation route does not match this host.");
    }
  }

  // Under the singleton coordinator's thread lock, validate before recovery or any RPC.
  async function inspectHttpChat(record: CloudHttpChatRecord, send?: Extract<CloudHttpCommand, { method: "send" }>) {
    checkHttpRoute(record);
    const native = await nativeHttpChat(pgOptions, namespace, record, send);
    if (native?.replay) return native;
    const worker = httpWorkers.get(record.chatId);
    if (worker) {
      if (worker.workerId !== record.activeWorkerId || worker.taskId !== record.activeTaskId || worker.closedCleanly ||
          worker.stoppedByCoordinator || worker.assignFailed || worker.pendingCalls.size || worker.ws.readyState !== WebSocket.OPEN) {
        conflict("HTTP conversation owner is not ready. Retry shortly.");
      }
      return native;
    }
    await checkHttpSessions(record);
    if (!record.activeTaskId) return native;
    const { launcher } = resolveProfileForAgent(record.agentId);
    if (record.creatingNamespace !== undefined) {
      const status = await launcherCall(launcher.describe(record.activeTaskId));
      if (status.stopped !== true || (status.lastStatus !== undefined && status.lastStatus !== "STOPPED")) conflict("Cannot verify that the previous HTTP worker stopped.");
    }
    await fenceOwner(record, launcher);
    return nativeHttpChat(pgOptions, namespace, record, send);
  }

  async function checkHttpSessions(record: CloudHttpChatRecord) {
    // Every durable claim needs an exact registered owner. An open intent may
    // outlive its claim, but can only be reconciled by the normal owner fence.
    const sessions = await cloudStore.listUnclosedSessionsForThread(record.threadKey);
    const open = await PostgresStorage.listUnclosedSessions(pgOptions, record.storePrefix);
    const base = storeIdFor(record.storePrefix, record.agentId);
    if ((record.activeWorkerId === null) !== (record.activeTaskId === null) ||
        (record.activeWorkerId && workersById.has(record.activeWorkerId)) ||
        open.some(o => !sessions.some(s => s.storeId === o.storeId && s.sessionId === o.sessionId)) ||
        sessions.some(s => s.workerId !== record.activeWorkerId || s.taskId !== record.activeTaskId ||
          (s.storeId !== base && s.storeId !== chatStoreId(base, "1")))) {
      conflict("Unrecognized HTTP conversation session. Reconcile the original owner.");
    }
    return sessions;
  }

  async function closeFailedHttpWorker(worker: ConnectedWorker) {
    if (worker.supportsClose) await callWorker(worker, { type: "close" }).catch(() => {});
    worker.ws.close();
  }

  async function createHttpChat(cmd: Extract<CloudHttpCommand, { method: "create" }>) {
    const threadKey = `http:${cmd.agent}:${cmd.key}`;
    const source = cmd.source ?? "cli";
    const title = cmd.title ?? "New chat";
    let record = await cloudStore.findHttpChat(cmd.agent, cmd.key);
    if (record) {
      if (!isDeepStrictEqual(cmd.origin, record.origin) || record.source !== source) {
        conflict("Conversation already has a different origin or source.");
      }
      if (record.creatingNamespace === undefined) {
        checkHttpRoute(record);
        await nativeHttpChat(pgOptions, namespace, record);
        return formatHttpChat(record);
      }
      if (record.title !== title) conflict("Retry creation with the original title.");
    } else {
      const storePrefix = threadStorePrefix(storeNamespace, threadKey);
      if ((await PostgresStorage.listStores(pgOptions, storePrefix)).length ||
          (await cloudStore.listThreadsByStorePrefix(storePrefix)).length ||
          (await cloudStore.listUnclosedSessionsForThread(threadKey)).length) {
        conflict("HTTP conversation store already exists without this binding.");
      }
      await getAgentMcpServers(cmd.agent); // Verify the agent exists before reserving the key.
      record = {
        chatId: httpChatId(cmd.agent, cmd.key), threadKey, agentId: cmd.agent, chatKey: cmd.key, storePrefix,
        creatingNamespace: namespace, innerChatId: "", createdAt: new Date().toISOString(), title, source,
        origin: cmd.origin, active: false, activeWorkerId: null, activeTaskId: null,
      };
      await cloudStore.upsertHttpChat(record);
    }

    // A lost acknowledgement may have left a complete native chat. Publish it
    // without assigning a worker or invoking create again.
    let chat = (await inspectHttpChat(record))?.chat;
    if (!chat) {
      const worker = await acquireWorkerForHttpChat(record);
      try {
        const created = await callWorker(worker, { type: "http-command", command: {
          method: "create", agent: record.agentId, key: record.chatKey, source, title, origin: record.origin,
        } }) as Chat;
        chat = (await nativeHttpChat(pgOptions, namespace, record))?.chat;
        if (!chat || !isDeepStrictEqual(created, chat)) conflict("Unconfirmed native HTTP creation.");
      } catch (error) {
        worker.stoppedByCoordinator = true;
        await closeFailedHttpWorker(worker);
        throw error;
      }
    }
    await cloudStore.completeHttpChat(record, chat.id, chat.createdAt);
    const assignment = httpWorkers.get(record.chatId)?.assignment;
    if (assignment?.kind === "http-chat") assignment.creating = false;
    return formatHttpChat({ ...record, createdAt: chat.createdAt });
  }

  async function assignWorkerToHttpChat(worker: ConnectedWorker, record: CloudHttpChatRecord): Promise<ConnectedWorker> {
    const profile = resolveProfileForAgent(record.agentId);
    const mcpServerNames = await getAgentMcpServers(record.agentId);
    const mcpTools = mcpBridge.describe(mcpServerNames);
    authorizedPrefixes.add(record.storePrefix);
    if (!worker.supportsRecovery || !worker.isolatedChat || !worker.taskId) {
      worker.ws.close();
      throw new Error("An upgraded worker with a task identity is required for HTTP conversation recovery.");
    }
    const assignment: HttpChatWorkerAssignment = {
      kind: "http-chat",
      assignmentId: randomUUID(),
      threadKey: record.threadKey,
      chatId: record.chatId,
      storePrefix: record.storePrefix,
      agent: record.agentId,
      chatKey: record.chatKey,
      source: record.source,
      creating: record.creatingNamespace !== undefined,
      stopBeforeResume: record.needsCancel,
      observeOnly: !record.active,
      gatewayAliases: aliasesFor(record.agentId),
      mcpTools,
      idleMs: profile.idleMs,
      namespace: config.namespace,
      ...(profile.workspaceSync ? { workspaceSync: profile.workspaceSync } : {}),
    };
    bindOwner(worker, assignment);
    await cloudStore.assignHttpChat(record, worker.workerId, worker.taskId);
    record.activeWorkerId = worker.workerId;
    record.activeTaskId = worker.taskId;
    worker.assignment = assignment;
    worker.allowedMcpServers = new Set(mcpTools.map(t => t.server));
    await sendAssignment(worker, assignment);
    if (worker.ws.readyState !== WebSocket.OPEN || worker.closedCleanly) throw new Error("HTTP worker closed during assignment.");
    httpWorkers.set(record.chatId, worker);
    return worker;
  }

  async function acquireWorkerForHttpChatInner(record: CloudHttpChatRecord): Promise<ConnectedWorker> {
    const existing = httpWorkers.get(record.chatId);
    if (existing && existing.ws.readyState === WebSocket.OPEN && !existing.closedCleanly) {
      if (record.needsCancel) {
        await callWorker(existing, { type: "http-command", command: { method: "stop", id: record.innerChatId } });
      }
      return existing;
    }
    const profile = resolveProfileForAgent(record.agentId);
    const candidate = await acquireRawWorker(record.threadKey, profile);
    try {
      return await assignWorkerToHttpChat(candidate, record);
    } catch (error) {
      if (!candidate.assignFailed) candidate.ws.close();
      throw error;
    }
  }

  async function acquireWorkerForHttpChat(record: CloudHttpChatRecord): Promise<ConnectedWorker> {
    try {
      const worker = await acquireWorkerForHttpChatInner(record);
      if (record.needsCancel) {
        record.active = false;
        record.needsCancel = false;
        await cloudStore.upsertHttpChat(record);
      }
      return worker;
    } catch (error) {
      if (record.active || record.needsCancel) retryHttp(record);
      throw error;
    }
  }

  async function resumeHttp(record: Pick<CloudHttpChatRecord, "chatId">) {
    const current = await cloudStore.getHttpChat(record.chatId);
    if (!current || current.creatingNamespace !== undefined || (!current.active && !current.needsCancel) || closing) return;
    if (!config.commandApi || (config.commandApi.allowedAgents?.length && !config.commandApi.allowedAgents.includes(current.agentId))) return;
    await inspectHttpChat(current);
    await acquireWorkerForHttpChat(current);
  }

  function retryHttp(record: Pick<CloudHttpChatRecord, "threadKey" | "chatId">) {
    retryWork(record.threadKey, () => resumeHttp(record));
  }

  async function handleCommandApi(req: IncomingMessage, res: ServerResponse) {
    if (starting || closing) {
      res.writeHead(503).end();
      return;
    }
    if (!config.commandApi) {
      res.writeHead(404).end();
      return;
    }
    if (!authenticateCommandBearer(req.headers.authorization)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 10 * 1024 * 1024) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Request body too large." }));
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      if (closing) {
        res.writeHead(503).end();
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { command?: Record<string, any> };
      const cmd = parsed?.command;
      if (!cmd || typeof cmd.method !== "string") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Missing command.method." }));
        return;
      }

      const sendJson = (status: number, body: Record<string, unknown>) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };

      const checkAllowedAgent = (agentId: string) => {
        if (config.commandApi?.allowedAgents?.length && !config.commandApi.allowedAgents.includes(agentId)) {
          throw new CommandApiError(403, `Agent ${agentId} is not allowed on commandApi.`);
        }
      };

      switch (cmd.method) {
        case "info":
          sendJson(200, { result: { identity: storeNamespace, stateRoot: storeNamespace } });
          return;
        case "schedules":
          sendJson(200, { result: getSchedulesStatus() });
          return;
        case "agents":
          sendJson(200, { result: (config.commandApi.allowedAgents ?? []).map(id => ({ id })) });
          return;
        case "find": {
          if (typeof cmd.agent !== "string" || !agentName.test(cmd.agent) || !httpText(cmd.key)) {
            sendJson(400, { error: "find requires agent and key." });
            return;
          }
          checkAllowedAgent(cmd.agent);
          const found = await cloudStore.findHttpChat(cmd.agent, cmd.key);
          if (!found || found.creatingNamespace !== undefined) {
            sendJson(200, { result: null });
            return;
          }
          checkHttpRoute(found);
          if (cmd.origin !== undefined && !isDeepStrictEqual(cmd.origin, found.origin)) {
            conflict("Conversation already has a different origin.");
          }
          await nativeHttpChat(pgOptions, namespace, found);
          sendJson(200, { result: formatHttpChat(found) });
          return;
        }
        case "create": {
          if (closing) {
            sendJson(503, { error: "Coordinator is shutting down." });
            return;
          }
          if (typeof cmd.agent !== "string" || !agentName.test(cmd.agent) || !httpText(cmd.key) ||
              !cmd.key.trim() || Object.hasOwn(Object.prototype, cmd.key) ||
              (cmd.source !== undefined && (!httpText(cmd.source) || !cmd.source.trim())) ||
              (cmd.title !== undefined && !httpText(cmd.title)) ||
              (cmd.origin !== undefined && (!cmd.origin || typeof cmd.origin !== "object" || Array.isArray(cmd.origin) || !isJsonValue(cmd.origin)))) {
            sendJson(400, { error: "Invalid conversation creation parameters." });
            return;
          }
          checkAllowedAgent(cmd.agent);
          const result = await serializeThread(`http:${cmd.agent}:${cmd.key}`, () => createHttpChat({
            method: "create", agent: cmd.agent, key: cmd.key, source: cmd.source, title: cmd.title, origin: cmd.origin,
          }));
          sendJson(200, { result });
          return;
        }
        case "send":
        case "receipt":
        case "snapshot":
        case "stop": {
          if (closing) {
            sendJson(503, { error: "Coordinator is shutting down." });
            return;
          }
          if (!httpText(cmd.id) || !cmd.id) {
            sendJson(400, { error: "Unknown conversation." });
            return;
          }
          const route = await cloudStore.getHttpChat(cmd.id);
          if (!route) {
            sendJson(400, { error: "Unknown conversation." });
            return;
          }
          checkAllowedAgent(route.agentId);
          if (route.creatingNamespace !== undefined) conflict("Retry the original create before using this conversation.");
          if (cmd.method === "receipt" && (!Number.isSafeInteger(cmd.submissionId) || cmd.submissionId < 1)) {
            sendJson(400, { error: "Invalid submission ID." });
            return;
          }
          if (cmd.method === "send" && (typeof cmd.requestId !== "string" || !cmd.requestId.trim() ||
              typeof cmd.text !== "string" || !cmd.text.trim() ||
              (cmd.source !== undefined && (typeof cmd.source !== "string" || !cmd.source.trim())) ||
              (cmd.mode !== undefined && cmd.mode !== "followUp" && cmd.mode !== "steer"))) {
            sendJson(400, { error: "Invalid message or request ID." });
            return;
          }
          const result = await serializeThread(route.threadKey, async () => {
            const record = await cloudStore.getHttpChat(route.chatId);
            if (!record || record.threadKey !== route.threadKey || record.creatingNamespace !== undefined) {
              conflict("HTTP conversation binding changed.");
            }
            if (cmd.origin !== undefined && !isDeepStrictEqual(cmd.origin, record.origin)) {
              conflict("Conversation already has a different origin.");
            }
            const id = record.innerChatId;
            const command: CloudHttpCommand = cmd.method === "send"
              ? { method: "send", id, text: cmd.text, requestId: cmd.requestId, mode: cmd.mode, source: cmd.source }
              : cmd.method === "receipt"
                ? { method: "receipt", id, submissionId: cmd.submissionId }
                : { method: cmd.method, id };
            if (command.method === "stop") {
              checkHttpRoute(record);
              await nativeHttpChat(pgOptions, namespace, record);
              record.needsCancel = true;
              await cloudStore.upsertHttpChat(record);
              retryHttp(record);
            }
            const native = await inspectHttpChat(record, command.method === "send" ? command : undefined);
            if (native?.replay) return native.replay;
            const worker = await acquireWorkerForHttpChat(record);
            if (command.method === "stop") return {};
            if (command.method === "send" && !record.active) {
              record.active = true;
              await cloudStore.upsertHttpChat(record);
            }
            const value = await callWorker(worker, { type: "http-command", command });
            if (command.method === "snapshot") {
              const snapshot = value as ChatSnapshot;
              if (snapshot.chat.id !== id) conflict("Unexpected native conversation.");
              snapshot.chat = { ...snapshot.chat, id: record.chatId };
            }
            return value;
          });
          sendJson(200, { result });
          return;
        }
        default:
          sendJson(400, { error: `Unsupported command method: ${cmd.method}` });
          return;
      }
    } catch (error) {
      let status = 500;
      let message = "Internal server error.";
      if (error instanceof CommandApiError) {
        status = error.status;
        message = error.message;
      } else if (error instanceof SyntaxError) {
        status = 400;
        message = "Invalid JSON.";
      } else {
        console.error("Coordinator command failed.");
      }
      if (!res.headersSent) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: message }));
      }
    }
  }

  function serveCommand(req: IncomingMessage, res: ServerResponse) {
    const call = handleCommandApi(req, res);
    commands.add(call);
    void call.catch(() => res.destroy()).finally(() => commands.delete(call));
  }

  const slackStates = () => Object.fromEntries([...slackConns].map(([id, conn]) => [id, conn.receiver?.state() ?? "external"]));
  const connected = () => [...slackConns.values()].every(c => !c.receiver || c.receiver.state() === "connected");
  const ready = () => !starting && !closing && connected();
  const healthPayload = () =>
    JSON.stringify({
      ok: !closing,
      ready: ready(),
      ...(review && { startupReview: true }),
      slackConnections: [...slackConns.keys()],
      slackStates: slackStates(),
      googleChatConnections: [...googleChatConns.keys()],
      teamsConnections: [...teamsConns.keys()],
      commandApi: Boolean(config.commandApi),
      activeThreads: threadWorkers.size,
      activeHttpChats: httpWorkers.size,
      warmWorkers: totalWarmWorkers(),
      workerProfiles: profileStatusSummary(),
      schedules: getSchedulesStatus(),
      gateway: gatewayReadiness,
      ...(usage ? { usage: usage.status() } : {}),
      workerFailures: {
        countsByAgent: Object.fromEntries(workerFailureCountsByAgent),
        recent: recentWorkerFailures,
      },
    });

  const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/ready")) {
      res.writeHead(closing || (req.url === "/ready" && !ready()) ? 503 : 200, { "content-type": "application/json" });
      res.end(healthPayload());
      return;
    }
    if (req.url === "/v1/commands" && config.commandApi && !config.commandApi.port && !config.healthPort) {
      serveCommand(req, res);
      return;
    }
    if (req.url?.startsWith("/model/v1/")) {
      void handleModelProxy(req, res).catch(() => res.destroy());
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/slack/files/")) {
      void handleSlackFileProxy(req, res);
      return;
    }
    res.writeHead(404).end();
  };

  const server = tlsMaterial
    ? createHttpsServer({ cert: tlsMaterial.cert, key: tlsMaterial.key }, requestHandler)
    : createHttpServer(requestHandler);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 0 });

  let healthServer: ReturnType<typeof createHttpServer> | undefined;
  let commandServer: ReturnType<typeof createHttpServer> | undefined;
  let teamsWebhookServer: ReturnType<typeof createHttpServer> | undefined;
  // Once listeners can bind, failed startup needs the same intake and storage
  // fence as normal shutdown. Don't hand back a failed host mid-drain.
  startup.signal.throwIfAborted();
  onFailure(() => {
    const deadline = Date.now() + 25_000;
    return drain(() => Math.max(1, deadline - Date.now()));
  });
  // closeAllConnections misses pre-HTTP TLS and refused upgrades. Track TCP
  // to bound partial requests, independently of work that outlives its client.
  const connections = new Set<import("node:net").Socket>();
  function track(socket: import("node:net").Socket) {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  }
  server.on("connection", track);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(config.listen.port, listenHost, () => resolveListen());
  });

  startup.signal.throwIfAborted();
  const boundPort = (server.address() as { port: number }).port;
  const effectiveOrigin =
    config.publicOrigin ?? `${tlsMaterial ? "https" : "http"}://127.0.0.1:${boundPort}`;

  const commandOnHealth = Boolean(config.commandApi && config.healthPort && (!config.commandApi.port || config.commandApi.port === config.healthPort));
  if (config.healthPort) {
    healthServer = createHttpServer((req, res) => {
      if (req.method === "GET" && (req.url === "/health" || req.url === "/ready")) {
        res.writeHead(closing || (req.url === "/ready" && !ready()) ? 503 : 200, { "content-type": "application/json" });
        res.end(healthPayload());
      } else if (commandOnHealth && req.url === "/v1/commands") {
        serveCommand(req, res);
      } else {
        res.writeHead(404).end();
      }
    });
    healthServer.on("connection", track);
    await new Promise<void>((resolveHealth, rejectHealth) => {
      healthServer!.once("error", rejectHealth);
      healthServer!.listen(config.healthPort!, config.healthHost ?? "0.0.0.0", () => resolveHealth());
    });
    startup.signal.throwIfAborted();
  }
  if (config.commandApi?.port && !commandOnHealth) {
    commandServer = createHttpServer((req, res) => {
      if (req.method === "GET" && (req.url === "/health" || req.url === "/ready")) {
        res.writeHead(closing || (req.url === "/ready" && !ready()) ? 503 : 200, { "content-type": "application/json" });
        res.end(healthPayload());
      } else if (req.url === "/v1/commands") {
        serveCommand(req, res);
      } else {
        res.writeHead(404).end();
      }
    });
    commandServer.on("connection", track);
    await new Promise<void>((resolveCmd, rejectCmd) => {
      commandServer!.once("error", rejectCmd);
      commandServer!.listen(config.commandApi!.port!, config.commandApi!.host ?? "0.0.0.0", () => resolveCmd());
    });
    startup.signal.throwIfAborted();
  }

  // Run time-bounded gateway readiness inspection off the liveness startup path.
  const gatewayCheck = checkGatewayReadiness();

  function sendToWorker(worker: ConnectedWorker, msg: CoordinatorToWorkerMessage) {
    if (worker.ws.readyState === WebSocket.OPEN) {
      worker.ws.send(JSON.stringify(msg));
    }
  }

  function callWorker(
    worker: ConnectedWorker,
    msg:
      | { type: "receive"; input: SlackThreadInput }
      | { type: "receive-google-chat"; input: GoogleChatInput }
      | { type: "receive-teams"; input: TeamsInput }
      | { type: "http-command"; command: CloudHttpCommand }
      | { type: "cancel" }
      | { type: "close"; suspend?: boolean },
    timeoutMs = 60_000,
  ): Promise<unknown> {
    return new Promise((resolveCall, rejectCall) => {
      if (worker.ws.readyState !== WebSocket.OPEN) {
        rejectCall(new Error("Worker WebSocket is not open."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        // A timeout proves neither admission nor release. Disconnect this owner;
        // replacement still requires the normal launcher and storage fence.
        worker.ws.terminate();
        rejectCall(new Error(`Worker RPC ${msg.type} timed out.`));
      }, timeoutMs);
      worker.pendingCalls.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      sendToWorker(worker, { ...msg, id } as CoordinatorToWorkerMessage);
    });
  }

  function launchWorkerProcess(profile: ProfileRuntime, mode: "warm" | "direct", reservedThreadKey?: string) {
    const call = launch(profile, mode, reservedThreadKey);
    launches.add(call);
    void call.then(() => launches.delete(call), () => launches.delete(call));
    return call;
  }

  async function launch(
    profile: ProfileRuntime,
    mode: "warm" | "direct",
    reservedThreadKey?: string,
  ): Promise<string> {
    if (starting || closing) throw new Error("Coordinator is not serving.");
    const workerId = `w-${randomUUID().slice(0, 12)}`;
    const token = randomBytes(32).toString("hex");
    const pending: PendingToken = { workerId, token, profile: profile.name, mode, reservedThreadKey };
    pendingTokens.set(token, pending);
    profile.unoffered.add(pending);
    try {
      const env: Record<string, string> = {
        ...profile.workerEnv,
        DISPATCH_COORDINATOR_URL: effectiveOrigin,
        DISPATCH_WORKER_TOKEN: token,
        DISPATCH_WORKER_ID: workerId,
        DISPATCH_WORKER_PROFILE: profile.name,
        DISPATCH_WORKER_IDLE_MS: String(profile.idleMs),
        ...(tlsMaterial ? { DISPATCH_COORDINATOR_CA: tlsMaterial.ca } : { DISPATCH_ALLOW_INSECURE_LOOPBACK: "1" }),
      };
      const launched = await profile.launcher.launch(env, {
        DispatchWorkerId: workerId,
        DispatchWorkerMode: mode,
        DispatchWorkerProfile: profile.name,
      });
      // Distinguish an invalid result from a launch that has not returned.
      pending.taskId = typeof launched?.taskId === "string" ? launched.taskId : "";
    } catch (error) {
      pendingTokens.delete(token);
      profile.unoffered.delete(pending);
      workersByToken.get(token)?.ws.close();
      throw error;
    }
    if (!pending.taskId.trim()) {
      pendingTokens.delete(token);
      workersByToken.get(token)?.ws.terminate();
      throw new Error("Launcher returned no task identity.");
    }
    if (closing) {
      await stopUnoffered(profile, pending);
      return workerId;
    }

    // A fast worker can connect and send readiness before launch returns.
    const connected = workersByToken.get(token);
    if (connected) connected.taskId = pending.taskId;
    if (connected?.readyReceived) offerWorker(profile, pending, connected);
    watchLaunch(profile, pending, pending.taskId);
    return workerId;
  }

  // The launch callback owns a late ID. Drain owns IDs already returned at
  // cutoff. Neither relies on the one-use token or the socket still existing.
  async function stopUnoffered(profile: ProfileRuntime, pending: PendingToken) {
    const taskId = pending.taskId;
    if (!taskId?.trim()) throw new Error("Missing launch identity.");
    await launcherCall(profile.launcher.stop(taskId, "Coordinator closed before readiness"));
    for (let attempt = 0; attempt < 6; attempt++) {
      const state = await launcherCall(profile.launcher.describe(taskId));
      if (state.stopped === true && state.lastStatus === "STOPPED") {
        profile.unoffered.delete(pending);
        return;
      }
      if (state.lastStatus === "MISSING") break;
      if (attempt < 5) await delay(250 * 2 ** attempt);
    }
    throw new Error("Worker termination unverified.");
  }

  // Upgrading consumes the bearer, not the launch slot. Keep observing this
  // exact launch until readiness or confirmed termination, even after disconnect.
  function watchLaunch(profile: ProfileRuntime, pending: PendingToken, taskId: string, waitMs = 5_000) {
    const current = () => !closing && profiles.get(profile.name) === profile &&
      profile.unoffered.has(pending) && pending.taskId === taskId;
    if (!current()) return;
    pending.launchCheck = setTimeout(async () => {
      if (!current()) return;
      let stopped = false;
      try {
        const status = await launcherCall(profile.launcher.describe(taskId));
        stopped = status.stopped === true && status.lastStatus === "STOPPED";
      } catch {
        // An unavailable launcher is not proof of termination.
      }
      if (!current()) return;
      if (!stopped) return watchLaunch(profile, pending, taskId, Math.min(waitMs * 2, 60_000));
      pendingTokens.delete(pending.token);
      profile.unoffered.delete(pending);
      workersByToken.get(pending.token)?.ws.terminate();
      if (pending.mode === "warm") retryWarmPool(profile);
    }, waitMs).unref();
  }

  function offerWorker(profile: ProfileRuntime, pending: PendingToken, worker: ConnectedWorker) {
    if (closing || worker.closedCleanly || worker.released || worker.ws.readyState !== WebSocket.OPEN) return;
    if (!worker.taskId || profiles.get(profile.name) !== profile || !profile.unoffered.delete(pending)) return;
    clearTimeout(pending.launchCheck);

    const waiting = profile.waitingForWorker;
    const key = pending.reservedThreadKey && waiting.has(pending.reservedThreadKey)
      ? pending.reservedThreadKey : waiting.keys().next().value;
    if (key !== undefined) {
      const waiter = waiting.get(key)!;
      waiting.delete(key);
      clearTimeout(waiter.timer);
      waiter.resolve(worker);
      if (pending.mode === "warm") replenishWarmPool(profile);
      return;
    }

    // A waiter's own launch can arrive after a spare took its place. Don't
    // keep both it and the refill as idle spares for the same slot.
    if (profile.warmPoolSize > 0 && profile.warmPool.length >= profile.warmPoolSize) {
      worker.ws.close();
      return;
    }
    profile.warmPool.push(worker);
    if (profile.warmPool.length >= profile.warmPoolSize) profile.warmRetryMs = undefined;
  }

  function retryWarmPool(profile: ProfileRuntime) {
    if (closing || profile.warmRetry || profiles.get(profile.name) !== profile) return;
    profile.warmRetryMs = Math.min((profile.warmRetryMs ?? 2_500) * 2, 300_000);
    profile.warmRetry = setTimeout(() => {
      profile.warmRetry = undefined;
      if (profiles.get(profile.name) === profile) replenishWarmPool(profile);
    }, profile.warmRetryMs).unref();
  }

  function warmLaunchCount(profile: ProfileRuntime) {
    return [...profile.unoffered].filter(p => p.mode === "warm").length;
  }

  function replenishWarmPool(targetProfile?: ProfileRuntime) {
    if (closing) return;
    const targets = targetProfile ? [targetProfile] : [...profiles.values()];
    for (const profile of targets) {
      if (profile.warmPoolSize <= 0 || profile.warmRetry) continue;
      const deficit = profile.warmPoolSize - (profile.warmPool.length + warmLaunchCount(profile));
      for (let i = 0; i < deficit; i++) {
        void launchWorkerProcess(profile, "warm").catch(() => {
          console.error(`Failed to launch warm spare worker (${profile.name}).`);
          retryWarmPool(profile);
        });
      }
    }
  }

  // A slow launcher must not hold the route lock indefinitely. A timeout leaves
  // the old owner intact; the next attempt always describes that same task first.
  async function launcherCall<T>(call: Promise<T>, timeoutMs = 10_000): Promise<T> {
    const timer = AbortSignal.timeout(timeoutMs);
    return Promise.race([call, new Promise<never>((_, reject) => {
      timer.addEventListener("abort", () => reject(timer.reason), { once: true });
    })]);
  }

  async function ensureTaskStopped(taskId: string, taskLauncher: WorkerLauncher, http?: CloudHttpChatRecord) {
    const status = await launcherCall(taskLauncher.describe(taskId));
    if (status.lastStatus === "MISSING") {
      // Only a previously verified idle HTTP binding can use pre-handshake close
      // receipts. Never use a missing task to retire an open storage session.
      // A newly recorded Stop stays pending across the fence and runs before any resume.
      if (http && !http.active && http.creatingNamespace === undefined &&
          http.activeWorkerId && !workersById.has(http.activeWorkerId) && !pendingStorage.has(http.threadKey) &&
          !resolveProfileForAgent(http.agentId).workspaceSync && http.storePrefix === threadStorePrefix(storeNamespace, http.threadKey)) {
        const index = storeIdFor(http.storePrefix, http.agentId);
        if (await cloudStore.closedLegacyHttpOwner(http, index, chatStoreId(index, "1"))) return status;
      }
      throw new Error("Previous worker termination cannot be verified.");
    }
    if (status.stopped === true && (status.lastStatus === undefined || status.lastStatus === "STOPPED")) return status;
    await launcherCall(taskLauncher.stop(taskId, "Dispatch Coordinator lost the worker connection"));
    throw new Error("Waiting for confirmed worker termination.");
  }

  /**
   * Wait until the container launcher PROVES taskId is STOPPED, then retire its unclosed
   * remote storage sessions in PostgreSQL. Elapsed time alone NEVER authorizes retirement.
   */
  async function retireStoppedSessionsForThread(threadKey: string, taskLauncher: WorkerLauncher, stoppedTask?: string | null): Promise<void> {
    // An open intent may still be committing when its WebSocket disappears.
    await Promise.allSettled(pendingStorage.get(threadKey) ?? []);
    const sessions = await cloudStore.listUnclosedSessionsForThread(threadKey);
    if (!sessions.length) return;
    const byTask = new Map<string, typeof sessions>();
    for (const s of sessions) {
      const key = s.taskId ?? `unknown:${s.workerId}`;
      const list = byTask.get(key) ?? [];
      list.push(s);
      byTask.set(key, list);
    }
    for (const [taskKey, group] of byTask) {
      if (taskKey.startsWith("unknown:")) {
        throw new Error(`Cannot safely retire unclosed session for ${threadKey}: missing task identity.`);
      }
      if (taskKey !== stoppedTask) await ensureTaskStopped(taskKey, taskLauncher);
      await retireSessions(group);
    }
  }

  async function retireSessions(sessions: UnclosedWorkerSession[]) {
    for (const s of sessions) {
      authorizedPrefixes.add(s.storeId.split(":")[0]!);
      await storageService.retireRemoteSession(s.storeId, s.sessionId, { openIntent: true });
      await cloudStore.recordSessionClosed(s.workerId, s.storeId, s.sessionId);
    }
  }

  async function fenceOwner(record: CloudThreadRecord | CloudHttpChatRecord, launcher: WorkerLauncher) {
    const { activeTaskId, activeWorkerId, threadKey } = record;
    if (activeWorkerId && !activeTaskId) throw new Error("Missing previous task identity.");
    const proof = activeTaskId && await ensureTaskStopped(activeTaskId, launcher, "chatId" in record ? record : undefined);
    if (proof && proof.lastStatus === "MISSING") {
      if ((await cloudStore.listUnclosedSessionsForThread(threadKey)).length) throw new Error("Unexpected storage owner.");
    } else await retireStoppedSessionsForThread(threadKey, launcher, activeTaskId);
    if (!activeTaskId) return;
    // The next launch can fail, and the launcher might later expire this proof.
    record.activeTaskId = null;
    record.activeWorkerId = null;
    try {
      if ("chatId" in record) await cloudStore.upsertHttpChat(record);
      else await cloudStore.upsertThread(record);
    } catch (error) {
      if (activeWorkerId) recheckBinding(activeWorkerId);
      throw error;
    }
    if (activeWorkerId) pendingBindings.delete(activeWorkerId);
  }

  function bindOwner(worker: ConnectedWorker, assignment: WorkerAssignment) {
    if (closing || worker.released || worker.closedCleanly || worker.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Cannot bind a closing worker.");
    }
    worker.binding = assignment;
  }

  async function sendAssignment(worker: ConnectedWorker, assignment: WorkerAssignment) {
    if (starting || closing || worker.closedCleanly || worker.ws.readyState !== WebSocket.OPEN || !worker.taskId) {
      worker.ws.close();
      throw new Error("Cannot assign a closing worker or one without a task identity.");
    }
    const key = `assign:${assignment.assignmentId}`;
    const ack = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.pendingCalls.delete(key);
        worker.ws.close();
        reject(new Error("Worker timed out acknowledging assignment."));
      }, assignment.workspaceSync ? 180_000 : 60_000);
      worker.pendingCalls.set(key, { resolve: () => resolve(), reject, timer });
    });
    sendToWorker(worker, { type: "assign", assignment, ...(usage ? { usage: true } : {}),
      ...(config.usage?.activity ? { activity: true } : {}) });
    await ack;
  }

  // A pinned input describes the conversation. Only the current connection can authorize it.
  function ownsInput(record: CloudThreadRecord, input: CloudThreadRecord["input"]): boolean {
    const { connectionId, teamId, channelId, threadTs, threadKey, agentId } = record;
    if (!agentId || input.agent !== agentId || !input.user || !input.key || !teamId || !channelId || !threadTs) return false;
    if (!("transport" in input)) {
      const config = slackConns.get(connectionId)?.config;
      if (record.transport !== "slack" || !config || config.teamId !== teamId || input.team !== teamId ||
          input.channel !== channelId || input.thread !== threadTs || input.direct !== channelId.startsWith("D") ||
          threadKey !== `${connectionId}:${teamId}:${channelId}:${threadTs}` ||
          (input.profile && input.profile.agent !== agentId) || config.allowedUsers === "users" ||
          (config.allowedUsers && !config.allowedUsers.includes(input.user))) return false;
      // A bridge grant cannot replace the original sender's grant on restart.
      if (input.runtimeWake && (!input.continuedUser ||
          (config.allowedUsers && !config.allowedUsers.includes(input.continuedUser)))) return false;
      const route = input.direct ? config.directMessagesAgent : config.channels[channelId] ?? config.channels["*"];
      return (typeof route === "string" ? route : route?.agent) === agentId;
    }
    if (input.transport !== record.transport) return false;
    if (input.transport === "google-chat") {
      const config = googleChatConns.get(connectionId)?.config;
      return config?.projectId === teamId && input.project === teamId && input.space === channelId &&
        threadKey === `gchat:${connectionId}:${teamId}:${channelId}:${threadTs}` && input.thread === threadTs &&
        config.subscription.startsWith(`projects/${teamId}/subscriptions/`) && config.spaces[channelId] === agentId &&
        /^spaces\/[\w-]+$/.test(channelId) && threadTs.startsWith(`${channelId}/threads/`) &&
        /^spaces\/[\w-]+\/threads\/[\w-]+$/.test(threadTs) && input.message.startsWith(`${channelId}/messages/`) &&
        /^users\/\d+$/.test(input.user) && (!config.allowedUsers || config.allowedUsers.includes(input.user));
    }
    const conn = teamsConns.get(connectionId);
    if (!conn || input.appId !== conn.config.appId || input.tenantId !== teamId || input.conversationId !== threadTs ||
        input.channelId !== channelId || baseConversationId(threadTs) !== channelId ||
        threadKey !== `teams:${connectionId}:${teamId}:${threadTs}` || !input.activityId ||
        !["personal", "groupChat", "channel"].includes(input.conversationType)) return false;
    try { validateTeamsServiceUrl(input.serviceUrl, conn.serviceUrlOptions); } catch { return false; }
    return resolveTeamsRoute(conn.config, threadTs, teamId, input.conversationType, input.user)?.agent === agentId;
  }

  function validStop(input: CloudThreadRecord["input"]) {
    if ("transport" in input) {
      return input.transport === "teams" && chatStop(input.text) && Number.isFinite(Date.parse(input.timestamp)) &&
        new Date(input.timestamp).toISOString() === input.timestamp;
    }
    return isSlackStopCommand(input.text) && /^\d{10}\.\d{6}$/.test(input.timestamp);
  }

  function ownsThread(record: CloudThreadRecord): boolean {
    if ((review || record.queuedStops?.length) && record.needsCancel && !withdrawing(record) && (!record.stopInput ||
        record.stopInput.timestamp !== record.cancelledThrough || !validStop(record.stopInput))) return false;
    // An acknowledged steering message can replace the saved input before the wake settles.
    if (record.wakeSenders) {
      const connection = slackConns.get(record.connectionId);
      const allowed = connection?.config.allowedUsers;
      if (record.transport !== "slack" || !connection || allowed === "users" || record.wakeSenders.length !== 2 ||
          !record.wakeSenders.every(user => typeof user === "string" && user && (!allowed || allowed.includes(user)))) return false;
    }
    return record.storePrefix === threadStorePrefix(storeNamespace, record.threadKey) && ownsInput(record, record.input) &&
      (!record.slackTail || (record.transport === "slack" && ownsInput(record, record.slackTail))) &&
      (!record.needsCancel || !record.stopInput || ownsInput(record, record.stopInput)) &&
      (!record.queuedStops?.length || (record.needsCancel && record.queuedStops.length <= 32 &&
        record.queuedStops.every((input, i, queue) => validStop(input) && ownsInput(record, input) &&
          input.timestamp > (queue[i - 1]?.timestamp ?? record.cancelledThrough)))) &&
      (record.deferredInputs ?? []).every(input => ownsInput(record, input));
  }

  function requireRoute(record: CloudThreadRecord, incoming?: CloudThreadRecord["input"]) {
    if (!ownsThread(record) || (incoming && !ownsInput(record, incoming))) {
      throw new Error("The thread route is no longer authorized.");
    }
  }

  function withdrawing(record: CloudThreadRecord) {
    if (!record.needsCancel || !record.stopInput || !("withdrawal" in record.stopInput)) return;
    const intent = record.stopInput.withdrawal;
    if (!intent?.key || !intent.checkpoint || record.stopInput.key !== `withdraw:${intent.checkpoint}`) {
      throw new Error("Invalid withdrawal intent.");
    }
    return { ...intent, continuation: record.stopInput.threaded };
  }

  // A genuine Stop that covers the pending withdrawal independently owns
  // cancellation of the conversation. Keep both intents until it completes.
  function coveringStop(record: CloudThreadRecord) {
    const stop = record.queuedStops?.[0];
    if (!stop || "transport" in stop || !withdrawing(record) || !record.stopInput ||
        stop.timestamp < record.stopInput.timestamp) return;
    return stop;
  }

  async function buildAssignment(record: CloudThreadRecord): Promise<SlackWorkerAssignment | GoogleChatWorkerAssignment | TeamsWorkerAssignment> {
    requireRoute(record);
    const profile = resolveProfileForAgent(record.agentId);
    const mcpServerNames = await getAgentMcpServers(record.agentId);
    authorizedPrefixes.add(record.storePrefix);
    const common = {
      assignmentId: randomUUID(),
      threadKey: record.threadKey,
      connectionId: record.connectionId,
      storePrefix: record.storePrefix,
      agent: record.agentId,
      cancelPending: record.needsCancel,
      gatewayAliases: aliasesFor(record.agentId),
      mcpTools: mcpBridge.describe(mcpServerNames),
      idleMs: profile.idleMs,
      namespace: config.namespace,
      ...(profile.workspaceSync ? { workspaceSync: profile.workspaceSync } : {}),
    };
    if (record.transport === "google-chat") {
      const { config } = googleChatConns.get(record.connectionId)!;
      return { ...common, kind: "google-chat", thread: record.input as GoogleChatInput,
        googleChatConfig: { ...config, spaces: { [record.channelId]: record.agentId } } };
    }
    if (record.transport === "teams") {
      const conn = teamsConns.get(record.connectionId)!;
      const thread = record.input as TeamsInput;
      return { ...common, kind: "teams", thread, teamsConfig: teamsThreadConfig(conn.config, thread),
        ...(conn.serviceUrlOptions ? { serviceUrlOptions: conn.serviceUrlOptions } : {}) };
    }
    const slack = slackConns.get(record.connectionId)!.config;
    const thread = record.input as SlackThreadInput;
    const withdrawal = withdrawing(record);
    const intervalMs = !thread.direct && conversationalInterval(slack, thread.channel);
    return { ...common, kind: "slack", thread,
      ...(withdrawal?.continuation && !coveringStop(record) && { withdrawKey: withdrawal.key }),
      slackConfig: { ...slack,
        conversationalProgress: intervalMs ? { channels: [thread.channel], intervalMs } : undefined,
        channels: thread.direct ? {} : { [thread.channel]: thread.profile ?? thread.agent },
        directMessagesAgent: thread.direct ? thread.agent : undefined,
      } };
  }

  async function assignWorkerToThread(worker: ConnectedWorker, record: CloudThreadRecord): Promise<ConnectedWorker> {
    if (!worker.taskId || !worker.supportsRecovery || !worker.isolatedChat || (record.needsCancel && !worker.supportsClose) ||
        (withdrawing(record) && !worker.supportsWithdrawal)) {
      worker.stoppedByCoordinator = true;
      if (worker.taskId) await launcherCall(launcherForProfile(worker.profile).stop(worker.taskId, "Recovery requires an upgraded worker")).catch(() => {});
      worker.ws.close();
      throw new Error("Waiting for a worker that supports native recovery.");
    }
    // Use the new context for assignment, but retain the delivered input on
    // disk through every owner write until the worker confirms receipt.
    let input = record.input;
    if (!record.needsCancel) {
      for (const item of record.deferredInputs ?? []) {
        if (item.timestamp >= input.timestamp && item.timestamp > record.cancelledThrough) input = item;
      }
    }
    const assignment = await buildAssignment({ ...record, input });
    assignment.resumeOnly = !record.deferredInputs?.length;
    bindOwner(worker, assignment);
    worker.assignment = assignment;
    worker.allowedMcpServers = new Set(assignment.mcpTools.map(t => t.server));
    threadWorkers.set(record.threadKey, worker);
    record.activeWorkerId = worker.workerId;
    record.activeTaskId = worker.taskId;
    await cloudStore.upsertThread(record);
    if (!record.needsCancel && await cloudStore.hasPendingHandoff(record.threadKey)) {
      throw new Error("Channel handoff pending.");
    }
    await sendAssignment(worker, assignment);
    return worker;
  }

  async function checkChannelOwner(record: CloudThreadRecord, launcher: WorkerLauncher) {
    await fenceOwner(record, launcher);
    const routes = await cloudStore.listThreadsByStorePrefix(record.storePrefix);
    if (routes.length !== 1 || routes[0].threadKey !== record.threadKey ||
        (await PostgresStorage.listUnclosedSessions(pgOptions, record.storePrefix)).length)
      throw new Error("Cannot verify exclusive channel ownership.");
    await checkChannelWork(pgOptions, namespace, record, input => ownsInput(record, input), async origin => {
      const conn = slackConns.get(record.connectionId);
      if (!conn || record.transport !== "slack") return false;
      const page = await conn.webClient.conversations.replies({
        channel: record.channelId, ts: record.threadTs, limit: 1, include_all_metadata: true,
      });
      const first = page.messages?.[0];
      const payload = first?.metadata?.event_payload as Record<string, unknown> | undefined;
      if (first?.ts !== record.threadTs || first.user !== conn.botUserId ||
          first.metadata?.event_type !== `${namespace}_agent_report` || payload?.agent !== record.agentId ||
          typeof payload.origin !== "string") return false;
      try { return isDeepStrictEqual(JSON.parse(payload.origin), origin); }
      catch { return false; }
    });
  }

  async function acquireWorkerForThread(record: CloudThreadRecord): Promise<ConnectedWorker> {
    requireRoute(record);
    const existing = threadWorkers.get(record.threadKey);
    if (existing && existing.ws.readyState === WebSocket.OPEN && !existing.closedCleanly) return existing;

    const profile = resolveProfileForAgent(record.agentId);
    await checkChannelOwner(record, profile.launcher);
    if (closing || starting) throw new Error("Worker assignment suspended.");
    // Cold-startup status and durable progress apply only to genuinely pending,
    // uncancelled user inputs, never to recovery of sleeping or already-delivered threads.
    const pendingInputs = record.transport === "slack" && record.active && !record.needsCancel
      ? (record.deferredInputs ?? []).filter((item): item is SlackThreadInput =>
          item.timestamp > record.cancelledThrough && !("runtimeWake" in item && item.runtimeWake))
      : [];
    const pendingInput = pendingInputs[0];
    const slackConn = pendingInput ? slackConns.get(record.connectionId) : undefined;
    const setStartupStatus = () =>
      slackConn?.webClient.assistant?.threads
        ?.setStatus?.({
          channel_id: record.channelId,
          thread_ts: record.threadTs,
          status: "is starting workspace…",
          loading_messages: ["Starting workspace"],
        })
        ?.catch(() => {});
    const stampPendingAdmittedAt = (postedAt: number) => {
      for (const item of pendingInputs) {
        if (typeof item.admittedAt !== "number" || item.admittedAt < postedAt) {
          item.admittedAt = postedAt;
        }
      }
    };

    const pendingTeamsInputs = record.transport === "teams" && record.active && !record.needsCancel
      ? (record.deferredInputs ?? []).filter((item): item is TeamsInput => item.timestamp > record.cancelledThrough)
      : [];
    const pendingTeamsInput = pendingTeamsInputs[0];
    const teamsConn = pendingTeamsInput ? teamsConns.get(record.connectionId) : undefined;

    let statusTimer: ReturnType<typeof setInterval> | undefined;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let teamsTypingTimer: ReturnType<typeof setInterval> | undefined;
    let startupCancelled = false;
    const startupHash = slackConn && pendingInput?.key
      ? createHash("sha256").update(`startup:${record.threadKey}:${pendingInput.key}`).digest("hex")
      : undefined;
    const isStartupAborted = () => startupCancelled || closing || record.needsCancel;
    const cancelStartupProgress = () => {
      startupCancelled = true;
      if (statusTimer) {
        clearInterval(statusTimer);
        statusTimer = undefined;
      }
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = undefined;
      }
      if (teamsTypingTimer) {
        clearInterval(teamsTypingTimer);
        teamsTypingTimer = undefined;
      }
    };

    let startupController: { record: CloudThreadRecord; latestPendingTs: string; cancel: () => void } | undefined;
    if (teamsConn && pendingTeamsInput) {
      const latestPendingTs = pendingTeamsInputs.reduce(
        (max, item) => (item.timestamp > max ? item.timestamp : max),
        pendingTeamsInput.timestamp,
      );
      startupController = { record, latestPendingTs, cancel: cancelStartupProgress };
      activeStartupProgress.set(record.threadKey, startupController);
    } else if (slackConn && pendingInput) {
      const latestPendingTs = pendingInputs.reduce(
        (max, item) => (item.timestamp > max ? item.timestamp : max),
        pendingInput.timestamp,
      );
      startupController = { record, latestPendingTs, cancel: cancelStartupProgress };
      activeStartupProgress.set(record.threadKey, startupController);

      void setStartupStatus();
      statusTimer = setInterval(() => {
        if (!isStartupAborted()) void setStartupStatus();
      }, 45_000);
      statusTimer.unref?.();

      if (startupHash && !conversationalInterval(slackConn.config, record.channelId)) {
        const previous = startupReceipts.get(record.threadKey);
        const receipt: StartupReceipt = previous?.key === startupHash ? previous : { key: startupHash };
        startupReceipts.set(record.threadKey, receipt);
        const postCheckpoint = async () => {
          const lookup = await findSlackDelivery(slackConn.webClient, record.channelId, record.threadTs, startupHash, isStartupAborted);
          if (isStartupAborted()) return;
          if (lookup.status === "found") {
            receipt.sentAt = slackTsToMs(lookup.ts) ?? Date.now();
          } else if (lookup.status === "missing" && !receipt.sentAt) {
            const text = "Still working — Starting workspace";
            await postNotice(record.threadKey, pendingInput.key, "startup", async () => {
              if (isStartupAborted()) return;
              receipt.sentAt = Date.now();
              stampPendingAdmittedAt(receipt.sentAt);
              const reply = await slackConn.webClient.chat.postMessage({
                channel: record.channelId, thread_ts: record.threadTs, text,
                blocks: [{ type: "markdown", text }], parse: "none", mrkdwn: false,
                unfurl_links: false, unfurl_media: false,
                metadata: { event_type: `${config.namespace ?? "dispatch"}_agent_reply`, event_payload: { delivery: startupHash } },
              });
              return reply.ts;
            });
          }
          if (receipt.sentAt) {
            stampPendingAdmittedAt(receipt.sentAt);
            if (!isStartupAborted()) void setStartupStatus();
          }
        };
        if (receipt.sentAt) {
          stampPendingAdmittedAt(receipt.sentAt);
        } else {
          const due = (pendingInput.admittedAt ?? Date.now()) + 60_000;
          progressTimer = setTimeout(() => {
            if (!isStartupAborted()) trackNotice(postCheckpoint());
          }, Math.max(1_000, due - Date.now()));
          progressTimer.unref?.();
        }
      }
    }

    const onColdLaunch = teamsConn && pendingTeamsInput
      ? () => {
          if (isStartupAborted()) return;
          const text = teamsConn.warmUpMessage;
          if (text !== false) {
            trackNotice(postNotice(record.threadKey, pendingTeamsInput.key, "startup", async () => {
              if (isStartupAborted()) return;
              return teamsConn.api.sendMessage(pendingTeamsInput.serviceUrl, pendingTeamsInput.conversationId,
                text, pendingTeamsInput.activityId, pendingTeamsInput.botId);
            }));
          }
          const sendTyping = () =>
            teamsConn.api
              .sendTyping?.(pendingTeamsInput.serviceUrl, pendingTeamsInput.conversationId, pendingTeamsInput.botId)
              ?.catch(() => {});
          void sendTyping();
          if (!teamsTypingTimer) {
            teamsTypingTimer = setInterval(() => {
              if (!isStartupAborted()) void sendTyping();
            }, 5_000);
            teamsTypingTimer.unref?.();
          }
        }
      : undefined;

    let connected: ConnectedWorker;
    try {
      connected = await acquireRawWorker(record.threadKey, profile, onColdLaunch);
    } finally {
      // Never await best-effort Slack/Teams status calls before assigning a connected worker.
      cancelStartupProgress();
      if (startupController && activeStartupProgress.get(record.threadKey) === startupController) {
        activeStartupProgress.delete(record.threadKey);
      }
    }
    try {
      return await assignWorkerToThread(connected, record);
    } catch (error) {
      if (!connected.assignFailed) connected.ws.close();
      throw error;
    }
  }

  async function validateScopedSlackCall(worker: ConnectedWorker, method: SlackApiMethod, args: Record<string, unknown>) {
    if (!ALLOWED_SLACK_METHODS.has(method)) throw new Error(`Slack method ${method} is not allowed.`);
    const assignment = worker.assignment;
    if (!assignment || (assignment.kind && assignment.kind !== "slack")) {
      throw new Error("Worker without Slack assignment cannot call Slack API.");
    }
    const expectedChannel = assignment.thread.channel;
    const expectedThread = assignment.thread.thread;
    if (method === "auth.test" || method === "files.getUploadURLExternal" || method === "files.info") return;
    if (method === "assistant.threads.setStatus") {
      if (args.channel_id !== expectedChannel || args.thread_ts !== expectedThread) {
        throw new Error("Slack status update outside assigned thread.");
      }
      return;
    }
    if (method === "files.completeUploadExternal") {
      if (args.channel_id !== expectedChannel || args.thread_ts !== expectedThread) {
        throw new Error("Slack file upload outside assigned thread.");
      }
      return;
    }
    if (args.channel !== expectedChannel) {
      throw new Error(`Slack ${method} channel mismatch.`);
    }
    if ((method === "chat.postMessage" || method === "chat.startStream") && args.thread_ts && args.thread_ts !== expectedThread) {
      throw new Error(`Slack ${method} thread_ts mismatch.`);
    }
    if (method === "conversations.replies" && args.ts !== expectedThread) {
      throw new Error("Slack conversations.replies outside assigned thread.");
    }
  }

  function validateScopedGoogleChatCall(worker: ConnectedWorker, method: GoogleChatApiMethod, args: Record<string, unknown>) {
    const assignment = worker.assignment;
    if (!assignment || assignment.kind !== "google-chat") {
      throw new Error("Worker without Google Chat assignment cannot call Google Chat API.");
    }
    const expectedSpace = assignment.thread.space;
    const expectedThread = assignment.thread.thread;
    if (method === "message") {
      if (args.space !== expectedSpace || args.thread !== expectedThread) {
        throw new Error("Google Chat message outside assigned space/thread.");
      }
      return;
    }
    if (method === "stopMessage") {
      if (!String(args.name ?? "").startsWith(`${expectedSpace}/messages/`) || args.thread !== expectedThread) {
        throw new Error("Google Chat stopMessage outside assigned space/thread.");
      }
      return;
    }
    if (method === "deleteMessage") {
      if (!String(args.name ?? "").startsWith(`${expectedSpace}/messages/`)) {
        throw new Error("Google Chat deleteMessage outside assigned space.");
      }
      return;
    }
    throw new Error(`Google Chat method ${method} is not allowed.`);
  }

  function validateScopedTeamsCall(worker: ConnectedWorker, method: TeamsApiMethod, args: Record<string, unknown>) {
    const assignment = worker.assignment;
    if (!assignment || assignment.kind !== "teams") {
      throw new Error("Worker without Teams assignment cannot call Teams API.");
    }
    if (
      method !== "sendMessage" &&
      method !== "updateMessage" &&
      method !== "stopMessage" &&
      method !== "deleteMessage"
    ) {
      throw new Error(`Teams method ${method} is not allowed.`);
    }
    if (args.conversationId !== assignment.thread.conversationId) {
      throw new Error(`Teams ${method} outside assigned conversation.`);
    }
    if (args.serviceUrl !== assignment.thread.serviceUrl) {
      throw new Error(`Teams ${method} serviceUrl mismatch.`);
    }
    if ((method === "updateMessage" || method === "deleteMessage") && (typeof args.activityId !== "string" || !args.activityId.trim())) {
      throw new Error(`Teams ${method} requires activityId.`);
    }
  }

  server.on("upgrade", (req, socket, head) => {
    // Node removes the HTTP error handler when it hands off the socket.
    socket.once("error", () => socket.destroy());
    if (starting || closing || req.url?.split("?")[0] !== "/cloud-worker") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n", () => socket.destroy());
      return;
    }
    const pending = consumePendingToken(req.headers.authorization);
    if (!pending) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => socket.destroy());
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const workerProfile = profiles.get(pending.profile) ?? defaultProfile;
      const worker: ConnectedWorker = {
        workerId: pending.workerId,
        token: pending.token,
        profile: workerProfile.name,
        taskId: pending.taskId,
        ws,
        allowedMcpServers: new Set(),
        readyReceived: false,
        storageIntents: new Set(),
        supportsClose: false,
        closedCleanly: false,
        stoppedByCoordinator: false,
        assignFailed: false,
        pendingCalls: new Map(),
      };
      workersById.set(worker.workerId, worker);
      workersByToken.set(worker.token, worker);

      // Detect half-open connections even while no RPC is pending. A lost
      // heartbeat is a transport failure, never proof that an executor stopped.
      let awaitingPong = false;
      const heartbeat = setInterval(() => {
        if (awaitingPong) return ws.terminate();
        if (ws.readyState !== WebSocket.OPEN) return;
        awaitingPong = true;
        ws.ping();
      }, 30_000);
      heartbeat.unref();
      ws.on("pong", () => { awaitingPong = false; });
      ws.once("close", () => clearInterval(heartbeat));

      ws.on("message", async raw => {
        let msg: WorkerToCoordinatorMessage;
        try {
          msg = JSON.parse(String(raw)) as WorkerToCoordinatorMessage;
        } catch {
          return;
        }
        try {
          if (msg.type === "ready-pool") {
            if (worker.readyReceived || msg.workerId !== worker.workerId) return;
            worker.readyReceived = true;
            worker.supportsClose = Boolean(msg.gracefulClose);
            worker.supportsRecovery = msg.recovery === true;
            worker.isolatedChat = msg.isolatedChat === true;
            worker.supportsWithdrawal = msg.withdrawal === true;
            offerWorker(workerProfile, pending, worker);
            return;
          }
          if (msg.type === "assigned") {
            const call = worker.pendingCalls.get(`assign:${msg.assignmentId}`);
            if (call) {
              worker.pendingCalls.delete(`assign:${msg.assignmentId}`);
              clearTimeout(call.timer);
              call.resolve(undefined);
            }
            return;
          }
          if (msg.type === "assign-failed") {
            worker.assignFailed = true;
            worker.closedCleanly = true;
            const errMessage = msg.error || "Worker assignment failed.";
            recordWorkerFailure({
              kind: "assign",
              agent: worker.assignment?.agent ?? "unknown",
              threadKey: worker.assignment?.threadKey ?? "",
              workerId: worker.workerId,
              error: errMessage,
            });
            const call = worker.pendingCalls.get(`assign:${msg.assignmentId}`);
            if (call) {
              worker.pendingCalls.delete(`assign:${msg.assignmentId}`);
              clearTimeout(call.timer);
              call.reject(Object.assign(new Error(errMessage), { workerFailureRecorded: true }));
            }
            return;
          }
          if (msg.type === "result") {
            const call = worker.pendingCalls.get(msg.id);
            if (!call) return;
            worker.pendingCalls.delete(msg.id);
            clearTimeout(call.timer);
            if (msg.ok) call.resolve(msg.result);
            else {
              const err =
                typeof msg.status === "number" && msg.status >= 400 && msg.status < 500
                  ? new CommandApiError(msg.status, msg.error ?? "Worker command failed.")
                  : Object.assign(new Error(msg.error ?? "Worker command failed."), ...(typeof msg.status === "number" ? [{ status: msg.status }] : []));
              call.reject(err);
            }
            return;
          }
          if ((msg.type === "storage" || msg.type === "artifact-put" || msg.type === "artifact-get") &&
              (!worker.assignment || msg.agent !== worker.assignment.agent ||
               (worker.assignment.kind !== "schedule" && msg.chat !== undefined && msg.chat !== "1" && msg.chat !== 1))) {
            throw new Error("Store outside worker assignment.");
          }
          if (msg.type === "storage") {
            const assignment = worker.assignment;
            if (!assignment) throw new Error("Unassigned worker storage request.");
            if (msg.chat !== undefined && !chatNumber(msg.chat)) throw new Error("Invalid chat store identifier.");
            const fullStoreId = storeIdFor(assignment.storePrefix, msg.agent, msg.chat);
            const pending = pendingStorage.get(assignment.threadKey) ?? new Set<Promise<void>>();
            pendingStorage.set(assignment.threadKey, pending);
            const call = (async () => {
              if (worker.released) throw new Error("Worker already released.");
              const sessionId = msg.request.session;
              const intent = JSON.stringify([fullStoreId, sessionId]);
              if (msg.request.method === "open" && sessionId) {
                // Even a failed native open may have durably registered its intent.
                worker.storageIntents.add(intent);
                await cloudStore.recordSessionOpen(worker.workerId, fullStoreId, sessionId, worker.taskId ?? null, assignment.threadKey);
              }
              // The registration survives a disconnect even if this open was a replay.
              if (assignment.kind === "http-chat" && msg.request.method === "open" && worker.ws.readyState !== WebSocket.OPEN) return;
              const reply = await storageService.request(fullStoreId, msg.request);
              if (msg.request.method === "close" && reply.status === "ok" && sessionId) {
                await cloudStore.recordSessionClosed(worker.workerId, fullStoreId, sessionId);
                worker.storageIntents.delete(intent);
              }
              sendToWorker(worker, { type: "storage-reply", id: msg.id, reply });
            })();
            pending.add(call);
            try { await call; } finally {
              pending.delete(call);
              if (!pending.size) pendingStorage.delete(assignment.threadKey);
            }
            return;
          }
          if (msg.type === "usage-delivery") {
            if (worker.assignment && (worker.assignment.kind ?? "slack") === "slack")
              await usage?.delivered(worker.assignment, msg.work, msg.createdAt);
            return;
          }
          if (msg.type === "artifact-put") {
            const assignment = worker.assignment;
            if (!assignment) throw new Error("Unassigned worker artifact upload.");
            const fullStoreId = storeIdFor(assignment.storePrefix, msg.agent, msg.chat);
            await putPostgresArtifact(pgOptions, fullStoreId, msg.conversationId, msg.artifact, Buffer.from(msg.bytes, "base64"));
            sendToWorker(worker, { type: "artifact-reply", id: msg.id, ok: true });
            return;
          }
          if (msg.type === "artifact-get") {
            const assignment = worker.assignment;
            if (!assignment) throw new Error("Unassigned worker artifact download.");
            const fullStoreId = storeIdFor(assignment.storePrefix, msg.agent, msg.chat);
            const found = await getPostgresArtifact(pgOptions, fullStoreId, msg.conversationId, msg.artifactId);
            sendToWorker(worker, {
              type: "artifact-reply",
              id: msg.id,
              ok: !!found,
              ...(found
                ? { artifact: found.artifact, bytes: Buffer.from(found.bytes).toString("base64") }
                : { error: "Artifact not found." }),
            });
            return;
          }
          if (msg.type === "slack-api") {
            const assignment = worker.assignment;
            if (!assignment || (assignment.kind && assignment.kind !== "slack")) {
              throw new Error("Worker without Slack assignment cannot call Slack API.");
            }
            await validateScopedSlackCall(worker, msg.method, msg.args);
            const conn = slackConns.get(assignment.connectionId);
            if (!conn) throw new Error("Slack connection not found.");
            try {
              const [ns, fn, sub] = msg.method.split(".");
              const target = sub
                ? (conn.webClient as any)[ns!][fn!][sub]
                : (conn.webClient as any)[ns!][fn!];
              const result = await target.call(sub ? (conn.webClient as any)[ns!][fn!] : (conn.webClient as any)[ns!], msg.args);
              sendToWorker(worker, { type: "slack-api-reply", id: msg.id, ok: true, result });
            } catch (error) {
              const info = extractSlackError(error);
              sendToWorker(worker, {
                type: "slack-api-reply",
                id: msg.id,
                ok: false,
                error: info.message,
                code: info.code,
                retryAfter: info.retryAfter,
              });
            }
            return;
          }
          if (msg.type === "google-chat-api") {
            const assignment = worker.assignment;
            if (!assignment || assignment.kind !== "google-chat") {
              throw new Error("Worker without Google Chat assignment cannot call Google Chat API.");
            }
            validateScopedGoogleChatCall(worker, msg.method, msg.args);
            const conn = googleChatConns.get(assignment.connectionId);
            if (!conn) throw new Error("Google Chat connection not found.");
            try {
              let result: unknown;
              if (msg.method === "message") {
                result = await conn.api.message(
                  String(msg.args.space),
                  String(msg.args.thread),
                  String(msg.args.text),
                  String(msg.args.key),
                  Boolean(msg.args.edit),
                );
              } else if (msg.method === "stopMessage") {
                await conn.api.stopMessage(String(msg.args.name), String(msg.args.thread));
              } else {
                await conn.api.deleteMessage(String(msg.args.name));
              }
              sendToWorker(worker, { type: "google-chat-api-reply", id: msg.id, ok: true, result });
            } catch (error) {
              const status = error instanceof GoogleApiError ? error.status : 500;
              const retryAfter = error instanceof GoogleApiError ? error.retryAfter : 30_000;
              sendToWorker(worker, {
                type: "google-chat-api-reply",
                id: msg.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                status,
                retryAfter,
              });
            }
            return;
          }
          if (msg.type === "teams-api") {
            const assignment = worker.assignment;
            if (!assignment || assignment.kind !== "teams") {
              throw new Error("Worker without Teams assignment cannot call Teams API.");
            }
            validateScopedTeamsCall(worker, msg.method, msg.args);
            const conn = teamsConns.get(assignment.connectionId);
            if (!conn) throw new Error("Teams connection not found.");
            try {
              let result: unknown;
              if (msg.method === "sendMessage") {
                result = await conn.api.sendMessage(
                  String(msg.args.serviceUrl),
                  String(msg.args.conversationId),
                  String(msg.args.text ?? ""),
                  typeof msg.args.replyToId === "string" ? msg.args.replyToId : undefined,
                  typeof msg.args.botId === "string" ? msg.args.botId : assignment.thread.botId,
                );
              } else if (msg.method === "updateMessage") {
                result = await conn.api.updateMessage(
                  String(msg.args.serviceUrl),
                  String(msg.args.conversationId),
                  String(msg.args.activityId),
                  String(msg.args.text ?? ""),
                  typeof msg.args.botId === "string" ? msg.args.botId : assignment.thread.botId,
                );
              } else if (msg.method === "stopMessage") {
                result = await conn.api.stopMessage(
                  String(msg.args.serviceUrl),
                  String(msg.args.conversationId),
                  typeof msg.args.activityId === "string" ? msg.args.activityId : undefined,
                  typeof msg.args.replyToId === "string" ? msg.args.replyToId : undefined,
                  typeof msg.args.botId === "string" ? msg.args.botId : assignment.thread.botId,
                );
              } else {
                await conn.api.deleteMessage(
                  String(msg.args.serviceUrl),
                  String(msg.args.conversationId),
                  String(msg.args.activityId),
                );
              }
              sendToWorker(worker, { type: "teams-api-reply", id: msg.id, ok: true, result });
            } catch (error) {
              const status = error instanceof TeamsApiError ? error.status : 500;
              const retryAfter = error instanceof TeamsApiError ? error.retryAfter : 30_000;
              sendToWorker(worker, {
                type: "teams-api-reply",
                id: msg.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                status,
                retryAfter,
              });
            }
            return;
          }
          if (msg.type === "mcp-call") {
            if (!worker.allowedMcpServers.has(msg.server)) {
              sendToWorker(worker, { type: "mcp-reply", id: msg.id, ok: false, error: `MCP server ${msg.server} is not granted to this worker.` });
              return;
            }
            try {
              const route = mcpBridge.usageFor(msg.server, msg.toolName);
              const capture = route && worker.assignment
                ? await usage?.beginTool(worker.assignment, msg.usage, msg.toolName, route) : undefined;
              const result = await mcpBridge.callTool(msg.server, msg.toolName, msg.args);
              await capture?.(result);
              if (result._meta) delete result._meta["dispatch/usage"];
              sendToWorker(worker, { type: "mcp-reply", id: msg.id, ok: true, result });
            } catch (error) {
              sendToWorker(worker, {
                type: "mcp-reply",
                id: msg.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
            return;
          }
          if (msg.type === "stream" && worker.assignment) {
            // A worker draining under a thread lock may itself be awaiting this receipt.
            const { threadKey } = worker.assignment;
            const pending = pendingStorage.get(threadKey) ?? new Set<Promise<void>>();
            pendingStorage.set(threadKey, pending);
            const write = cloudStore.updateThreadStream(threadKey, msg.key, msg.ts, msg.done);
            pending.add(write);
            try {
              await write;
              sendToWorker(worker, { type: "event-saved", eventId: msg.eventId });
            } catch {
              // Reject the pending acknowledgment and recover from the native delivery checkpoint.
              worker.ws.close();
            } finally {
              pending.delete(write);
              if (!pending.size) pendingStorage.delete(threadKey);
            }
            return;
          }
          if (msg.type === "released") {
            // Unlike "closing", this arrives only after executor shutdown and checkpoint.
            if (!worker.storageIntents.size) worker.released = true;
            return;
          }
          if (msg.type === "idle" && worker.assignment && worker.released) {
            if (worker.assignment.kind === "http-chat") {
              const chatId = worker.assignment.chatId;
              const threadKey = worker.assignment.threadKey;
              await serializeThread(threadKey, async () => {
                const current = await cloudStore.getHttpChat(chatId);
                if (!current) return;
                if (current.activeWorkerId === worker.workerId && !current.needsCancel) {
                  current.active = false;
                  current.activeWorkerId = null;
                  current.activeTaskId = null;
                  await cloudStore.upsertHttpChat(current);
                }
              });
              return;
            }
            const threadKey = worker.assignment.threadKey;
            await serializeThread(threadKey, async () => {
              const current = await cloudStore.getThread(threadKey);
              if (!current) return;
              if (current.activeWorkerId === worker.workerId && !current.needsCancel &&
                  (worker.lastSlackReceive ?? current.input.key) === msg.key && !current.deferredInputs?.length) {
                // A clean release alone does not establish settlement (e.g. a native wait).
                if (current.wakeSenders && !(await readSlackReceipt(current).catch(() => ({ pending: true }))).pending) {
                  delete current.wakeSenders;
                }
                current.active = false;
                current.activeWorkerId = null;
                current.activeTaskId = null;
                await cloudStore.upsertThread(current);
              }
            });
            return;
          }
          if (msg.type === "schedule-done") {
            const assignment = worker.assignment;
            if (assignment?.kind !== "schedule" || assignment.threadKey !== msg.runKey ||
                assignment.agent !== msg.agent || assignment.schedule.id !== msg.scheduleId) return;
            const entry = runtimeSchedules.get(`${msg.agent}:${msg.scheduleId}`);
            if (entry) await serializeThread(`schedule:${entry.key}`, async () => {
              if (entry.uncertain) await readSchedule(entry);
              if (entry.state.activeRunKey !== msg.runKey || entry.state.activeWorkerId !== worker.workerId) return;
              if (!worker.released) return;
              if (msg.held) {
                await saveSchedule(entry, { lastStatus: "held", lastError: "Check the held native submission.", activeTaskId: null, activeWorkerId: null });
                return;
              }
              await finishSchedule(entry, msg.ok ? "ok" : "error", msg.ok ? null : "Scheduled run failed.");
            });
            return;
          }
          if (msg.type === "closing") {
            worker.closedCleanly = true;
            return;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (msg.type === "schedule-done") {
            console.error("Could not save schedule completion; retaining the run key.");
          } else if (msg.type === "storage") {
            sendToWorker(worker, { type: "storage-reply", id: msg.id, reply: { status: "fatal", error: message } });
          } else if (msg.type === "artifact-put" || msg.type === "artifact-get") {
            sendToWorker(worker, { type: "artifact-reply", id: msg.id, ok: false, error: message });
          } else if (msg.type === "slack-api") {
            sendToWorker(worker, { type: "slack-api-reply", id: msg.id, ok: false, error: message });
          } else if (msg.type === "google-chat-api") {
            sendToWorker(worker, { type: "google-chat-api-reply", id: msg.id, ok: false, error: message, status: 500, retryAfter: 30_000 });
          } else if (msg.type === "mcp-call") {
            sendToWorker(worker, { type: "mcp-reply", id: msg.id, ok: false, error: message });
          }
        }
      });

      ws.on("error", () => {});
      ws.on("close", () => {
        workersById.delete(worker.workerId);
        workersByToken.delete(worker.token);
        const poolIdx = workerProfile.warmPool.indexOf(worker);
        if (poolIdx >= 0) {
          workerProfile.warmPool.splice(poolIdx, 1);
          replenishWarmPool(workerProfile);
        }
        for (const [id, call] of worker.pendingCalls) {
          worker.pendingCalls.delete(id);
          clearTimeout(call.timer);
          call.reject(new Error("Worker disconnected."));
        }
        const assignment = worker.binding;
        if (!assignment) return;
        pendingBindings.set(worker.workerId, worker);
        if (assignment.kind === "http-chat") {
          if (httpWorkers.get(assignment.chatId) === worker) httpWorkers.delete(assignment.chatId);
        } else if (threadWorkers.get(assignment.threadKey) === worker) threadWorkers.delete(assignment.threadKey);
        reconcileDisconnect(worker, assignment);
      });
    });
  });

  async function checkSchedulePrefix(assignment: ScheduleWorkerAssignment, current: CloudScheduleRecord) {
    const open = await PostgresStorage.listUnclosedSessions(pgOptions, assignment.storePrefix);
    if (!open.length) return;
    // A later occurrence may legitimately own the shared workspace. An idle
    // worker's release cannot vouch for sessions it never opened.
    const registered = current.activeWorkerId && current.activeTaskId && current.activeRunKey
      ? await cloudStore.listUnclosedSessionsForThread(current.activeRunKey) : [];
    if (open.some(o => !registered.some(r => r.workerId === current.activeWorkerId && r.taskId === current.activeTaskId &&
        r.storeId === o.storeId && r.sessionId === o.sessionId))) throw new Error("Unregistered schedule session.");
  }

  function recheckBinding(workerId: string) {
    const worker = pendingBindings.get(workerId);
    if (worker?.binding) reconcileDisconnect(worker, worker.binding, true);
  }

  function reconcileDisconnect(worker: ConnectedWorker, assignment: WorkerAssignment, retry = false) {
    const key = assignment.threadKey;
    const entry = assignment.kind === "schedule" ? runtimeSchedules.get(`${assignment.agent}:${assignment.schedule.id}`) : undefined;
    if (assignment.kind === "schedule" && !entry) return;
    const lock = entry ? `schedule:${entry.key}` : key;
    // A delivery retry can succeed without checking an unpublished binding.
    // Retry the exact cleanup independently, always under the same route lock.
    const cleanup = async () => {
      if (pendingBindings.get(worker.workerId) !== worker) return;
      await Promise.allSettled(pendingStorage.get(key) ?? []);
      const current = entry ? await readSchedule(entry) : assignment.kind === "http-chat"
        ? await cloudStore.getHttpChat(assignment.chatId, true) : await cloudStore.getThread(key, true);
      if (!current) throw new Error("Missing disconnected worker route.");
      if (assignment.kind === "schedule" && "scheduleId" in current) {
        await checkSchedulePrefix(assignment, current);
      }
      if (current.activeWorkerId !== worker.workerId) {
        if (current.activeTaskId === worker.taskId || (await cloudStore.listUnclosedSessionsForWorker(worker.workerId)).length) {
          throw new Error("Unresolved disconnected worker.");
        }
        pendingBindings.delete(worker.workerId);
        // The last clear may have committed without its acknowledgement.
        // Never let this callback disturb a different occurrence or owner.
        if (current.activeWorkerId || current.activeTaskId || ("activeRunKey" in current && current.activeRunKey !== key)) return;
      } else if (current.activeTaskId !== worker.taskId || current.agentId !== assignment.agent ||
          ("activeRunKey" in current ? current.activeRunKey !== key : current.threadKey !== key || current.storePrefix !== assignment.storePrefix)) {
        throw new Error("Disconnected worker binding changed.");
      } else if (worker.released) {
        const clear = { activeTaskId: null, activeWorkerId: null };
        if ("scheduleId" in current) await saveSchedule(entry!, clear);
        else if ("chatId" in current) await cloudStore.upsertHttpChat({ ...current, ...clear });
        else await cloudStore.upsertThread({ ...current, ...clear });
        pendingBindings.delete(worker.workerId);
      }
      if (entry) {
        if ("command" in entry.schedule && !retry) await reconcileSchedule(entry).catch(() => retrySchedule(entry));
        else retrySchedule(entry);
      } else if ("active" in current && (current.active || current.needsCancel)) {
        if ("chatId" in current) retryHttp(current);
        else retryThread(key);
      }
    };
    const reschedule = () => retryWork(lock, cleanup, false, worker);
    if (retry) reschedule();
    else void serializeThread(lock, cleanup).catch(reschedule);
  }

  async function receiveThreadInput(connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    await admitSlackThread(connectionId, input, acknowledge);
  }

  function slackTail(record: CloudThreadRecord) {
    return (record.slackTail ?? record.input) as SlackThreadInput;
  }

  function readSlackReceipt(record: CloudThreadRecord, nextKey?: string) {
    return slackReceipt(pgOptions, storeIdFor(record.storePrefix, record.agentId), slackTail(record), namespace, nextKey);
  }

  // Bind a conditional request to its original sender and reviewed predecessor.
  function bridgeCheckpoint(input: SlackThreadInput, expected: IdleThread | "absent") {
    const prior = expected === "absent" ? null : [expected.key, expected.latest, expected.interruption];
    return createHash("sha256").update(JSON.stringify([input.agent, input.user, input.key, prior])).digest("hex");
  }

  async function withdrawSlackThread(connectionId: string, input: SlackThreadInput, expected: IdleThread | "absent"):
    Promise<"withdrawn" | "pending" | "conflict"> {
    if (closing) throw new Error("Coordinator closing.");
    const threadKey = `${connectionId}:${input.team}:${input.channel}:${input.thread}`;
    const checkpoint = bridgeCheckpoint(input, expected);
    const latest = expected === "absent" ? input.thread : expected.latest;
    if (expected === "absent" ? input.threaded || input.timestamp !== latest : !input.threaded || expected.key === input.key) {
      return "conflict";
    }
    return serializeThread(threadKey, async () => {
      const current = await cloudStore.getThread(threadKey);
      if (current) requireRoute(current, input);
      const prior = await cloudStore.withdrawnInput(threadKey, input.key);
      if (prior !== undefined) return prior === checkpoint ? "withdrawn" : "conflict";
      if (await cloudStore.hasPendingHandoff(threadKey)) throw new SlackHandoffPending();
      if (current) {
        if (current.needsCancel) {
          retryThread(threadKey);
          return "pending";
        }
        if (current.input.timestamp !== latest) return "conflict";
        const tail = slackTail(current);
        const matches = (item: CloudThreadRecord["input"]) => item.key === input.key && item.timestamp === latest &&
          "bridgeCheckpoint" in item && item.bridgeCheckpoint === checkpoint;
        const buffered = current.deferredInputs ?? [];
        if (buffered.some(item => !matches(item))) return "conflict";
        if (matches(tail) || buffered.length) {
          if (!matches(tail) && (expected === "absent" || tail.key !== expected.key)) return "conflict";
          if (current.cancelledThrough >= latest || (!current.active && !current.activeWorkerId && !current.activeTaskId &&
              !buffered.length && !(await readSlackReceipt(current)).pending)) {
            await cloudStore.withdrawInput(threadKey, input.key, checkpoint);
            return "withdrawn";
          }
          // Persist before probing or suspending an owner. A lost close or
          // buffer-clear reply must not let ordinary recovery deliver this key.
          current.stopInput = { ...input, timestamp: latest, key: `withdraw:${checkpoint}`, text: "stop",
            withdrawal: { key: input.key, checkpoint } };
          current.needsCancel = true;
          current.active = false;
          startupReceipts.delete(threadKey);
          await cloudStore.upsertThread(current).catch(reconcileOnError(threadKey));
          return finishWithdrawal(current).catch(reconcileOnError(threadKey));
        }
        if (expected === "absent" || tail.key !== expected.key || current.active ||
            current.activeWorkerId || current.activeTaskId || current.cancelledThrough >= latest) return "conflict";
        const receipt = await readSlackReceipt(current, input.key);
        if (receipt.pending || receipt.interruption !== expected.interruption) return "conflict";
      } else if (expected !== "absent") return "conflict";
      // The delayed handler hasn't admitted anything. Fence just this key;
      // do not create a chat, advance the Stop watermark or send a message.
      await cloudStore.withdrawInput(threadKey, input.key, checkpoint);
      return "withdrawn";
    });
  }

  async function finishWithdrawal(record: CloudThreadRecord): Promise<"withdrawn" | "pending"> {
    const withdrawal = withdrawing(record);
    if (!withdrawal || record.transport !== "slack") throw new Error("Missing withdrawal intent.");
    const { threadKey } = record;
    const buffered = record.deferredInputs?.filter(item => item.key === withdrawal.key) ?? [];
    if (slackTail(record).key !== withdrawal.key && !buffered.length) throw new Error("Missing withdrawal input.");
    const stop = coveringStop(record);
    if (stop || !buffered.length || await receivedAfterFence(record, buffered, true)) {
      if (!await cancelNativeThreadState(record, stop ? "Slack Stop requested" : "Slack withdrawal requested")) {
        retryThread(threadKey);
        return "pending";
      }
      record.streams = (await cloudStore.getThread(threadKey))?.streams ?? {};
      const conn = slackConns.get(record.connectionId);
      if (stop) {
        if (conn) await acknowledgeSlackStop(record, conn, stop);
        record.deferredInputs = record.deferredInputs?.filter(item => item.key !== withdrawal.key);
        advanceStop(record);
        await finishStop(record, false, withdrawal);
        return "withdrawn";
      }
      if (conn) await clearSlackStreams(record, conn.webClient);
    }
    record.needsCancel = false;
    record.activeWorkerId = null;
    record.activeTaskId = null;
    delete record.wakeSenders;
    delete record.stopInput;
    // A late first delivery is distinct work, even below this wake's timestamp.
    record.deferredInputs = record.deferredInputs?.filter(item => item.key !== withdrawal.key);
    record.active = !!record.deferredInputs?.length;
    const stopping = advanceStop(record);
    await cloudStore.upsertThread(record, withdrawal);
    if (stopping) {
      retryThread(threadKey);
      return "withdrawn";
    }
    threadRetryDelay.delete(threadKey);
    if (record.active) retryThread(threadKey);
    await deliverActiveThread(record);
    return "withdrawn";
  }

  async function admitSlackThread(
    connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>,
    expected?: IdleThread | "absent",
  ): Promise<boolean> {
    if (closing) throw new Error("Coordinator closing.");
    const threadKey = `${connectionId}:${input.team}:${input.channel}:${input.thread}`;
    if (input.runtimeWake || input.continuedUser !== undefined || Object.hasOwn(Object.prototype, input.key)) return false;
    if (expected === "absent" && (input.threaded || input.thread !== input.timestamp)) return false;
    if (expected && (isSlackStopCommand(input.text) || (expected !== "absent" && !input.threaded))) return false;
    const stampedInput: SlackThreadInput & { bridgeCheckpoint?: string } = { ...input, admittedAt: input.admittedAt ?? Date.now() };
    if (expected) stampedInput.bridgeCheckpoint = bridgeCheckpoint(input, expected);
    else delete stampedInput.bridgeCheckpoint;
    return serializeThread(threadKey, async () => {
      if (await cloudStore.hasPendingHandoff(threadKey)) throw new SlackHandoffPending();
      if (await cloudStore.withdrawnInput(threadKey, input.key)) return false;
      const existing = await cloudStore.getThread(threadKey);
      if (existing && withdrawing(existing)?.key === input.key) return false;
      if (expected === "absent") {
        if (existing) return false;
        return applySlackInput(threadKey, connectionId, stampedInput, undefined, acknowledge);
      }
      if (existing) requireRoute(existing, stampedInput);
      // Check inside the same critical section as Stop, incoming messages and worker recovery.
      if (expected && (!existing || existing.transport !== "slack" || existing.agentId !== input.agent ||
          existing.teamId !== input.team || existing.channelId !== input.channel || existing.threadTs !== input.thread ||
          existing.connectionId !== connectionId || existing.active || existing.needsCancel || existing.deferredInputs?.length ||
          existing.activeWorkerId || existing.activeTaskId ||
          slackTail(existing).key !== expected.key || existing.input.timestamp !== expected.latest ||
          existing.cancelledThrough >= expected.latest || input.key === expected.key)) return false;
      if (expected && existing) {
        const receipt = await readSlackReceipt(existing, input.key);
        if (receipt.pending || receipt.interruption !== expected.interruption) return false;
        // A runtime wake must not advance the external input/Stop watermark.
        stampedInput.timestamp = expected.latest;
        const previous = slackTail(existing);
        if (previous.runtimeWake && previous.user !== stampedInput.user) return false;
        stampedInput.runtimeWake = true;
        const original = previous.runtimeWake ? previous.continuedUser : previous.user;
        if (!original) return false;
        stampedInput.continuedUser = original;
        existing.wakeSenders = [original, stampedInput.user];
      }
      const existingInput = existing?.input as SlackThreadInput | undefined;
      const nextInput = existingInput ? { ...stampedInput, agent: existingInput.agent, profile: existingInput.profile } : stampedInput;
      if (existing) {
        const queued = existing.deferredInputs?.find(item => item.key === input.key);
        if (queued && ("transport" in queued || !sameSlackInput(queued, nextInput))) return false;
        if (!await slackKeyAvailable(pgOptions, storeIdFor(existing.storePrefix, existing.agentId), namespace,
            nextInput, !expected)) return false;
      }
      return applySlackInput(threadKey, connectionId, nextInput, existing, acknowledge);
    });
  }

  async function applySlackInput(
    threadKey: string, connectionId: string, stampedInput: SlackThreadInput,
    existing: CloudThreadRecord | undefined, acknowledge?: () => Promise<unknown>,
  ): Promise<boolean> {
    const record: CloudThreadRecord = existing
      ? { ...existing, active: true }
      : {
          threadKey,
          transport: "slack",
          connectionId,
          teamId: stampedInput.team,
          channelId: stampedInput.channel,
          threadTs: stampedInput.thread,
          agentId: stampedInput.agent,
          storePrefix: threadStorePrefix(storeNamespace, threadKey),
          active: true,
          needsCancel: false,
          cancelledThrough: "",
          streams: {},
          input: stampedInput,
          activeWorkerId: null,
          activeTaskId: null,
        };
    return admitThreadInput(record, stampedInput, acknowledge);
  }

  function chatKey(connectionId: string, input: GoogleChatInput | TeamsInput) {
    return input.transport === "teams" ? `teams:${connectionId}:${input.tenantId}:${input.conversationId}`
      : `gchat:${connectionId}:${input.project}:${input.space}:${input.thread}`;
  }

  async function receiveChatInput(connectionId: string, input: GoogleChatInput | TeamsInput, acknowledge?: () => Promise<unknown>) {
    if (closing) throw new Error("Coordinator closing.");
    const key = chatKey(connectionId, input);
    await serializeThread(key, () => admitChatInput(key, connectionId, input, acknowledge));
  }

  async function admitChatInput(
    threadKey: string, connectionId: string, input: GoogleChatInput | TeamsInput, acknowledge?: () => Promise<unknown>,
  ) {
    const existing = await cloudStore.getThread(threadKey);
    if (existing) requireRoute(existing, input);
    const record: CloudThreadRecord = existing ? { ...existing, active: true } : {
      threadKey, transport: input.transport, connectionId,
      teamId: input.transport === "teams" ? input.tenantId : input.project,
      channelId: input.transport === "teams" ? input.channelId : input.space,
      threadTs: input.transport === "teams" ? input.conversationId : input.thread,
      agentId: input.agent, storePrefix: threadStorePrefix(storeNamespace, threadKey),
      active: true, needsCancel: false, cancelledThrough: "", streams: {}, input,
      activeWorkerId: null, activeTaskId: null,
    };
    await admitThreadInput(record, input, acknowledge);
  }

  function chatStop(text: string) {
    return /^(?:\/?stop|cancel)[.!]?$/i.test(text);
  }

  // Keep only a fingerprint with the claim. A crash before the thread save
  // must still allow an authenticated retry of that exact message or Stop.
  function handoffDigest(input: TeamsInput | SlackThreadInput, stop: boolean) {
    const canonical = JSON.stringify([stop, input], (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
    return createHash("sha256").update(canonical).digest("hex");
  }

  // During review an event ID alone cannot authenticate a retry. Compare the
  // original parsed input under the thread lock, excluding only the local clock.
  function checkReviewInput(record: CloudThreadRecord | undefined, input: TeamsInput | SlackThreadInput, stop: boolean, retry: boolean) {
    if (record) requireRoute(record, input);
    const controls = record?.stopInput && !withdrawing(record) ? [record.stopInput] : [];
    controls.push(...record?.queuedStops ?? []);
    const inputs = record ? [record.input, ...(record.deferredInputs ?? [])] : [];
    if (record?.slackTail) inputs.push(record.slackTail);
    const original = (stop ? controls : inputs).find(item => item.key === input.key);
    if ((retry && !original) || (original &&
        !isDeepStrictEqual({ ...original, admittedAt: undefined }, { ...input, admittedAt: undefined }))) {
      throw new Error("Cannot verify original channel input.");
    }
    if (controls.some(item => item.key === input.key ? !stop : item.timestamp === input.timestamp) ||
        (stop && inputs.some(item => item.key === input.key ? !original : item.timestamp === input.timestamp))) {
      throw new Error("Ambiguous Stop order.");
    }
  }

  // Keep the routing decision and the saved input under the same thread lock.
  // A Teams retry can have a fresh local timestamp, even after a later Stop.
  async function handoffChat(
    eventKey: string, connectionId: string, input: GoogleChatInput | TeamsInput,
    receipt: () => Promise<void>, teams?: { stop: boolean; fallback: boolean; failed: () => void },
  ) {
    const threadKey = chatKey(connectionId, input);
    const stop = teams?.stop ?? chatStop(input.text);
    await serializeThread(threadKey, async () => {
      const digest = input.transport === "teams" ? handoffDigest(input, stop) : undefined;
      const claim = await cloudStore.beginChatHandoff(eventKey, connectionId, threadKey, input.timestamp, stop, digest);
      if (input.transport === "teams") {
        const verified = claim?.redelivery && await cloudStore.verifyHandoff(eventKey, connectionId, threadKey,
          handoffDigest({ ...input, timestamp: claim.timestamp ?? input.timestamp }, stop));
        if (review) {
          if (claim && claim.timestamp !== input.timestamp) throw new Error("Unverified Teams event time.");
          checkReviewInput(await cloudStore.getThread(threadKey), input, stop, !claim || (claim.redelivery && !verified));
        }
      }
      if (!claim) return receipt();
      const acknowledge = async () => {
        try {
          await cloudStore.completeChatHandoff(eventKey, connectionId, threadKey);
        } catch (error) {
          retryThread(threadKey);
          // Report the missing receipt even when the saved Stop must run.
          if (!teams) throw error;
          return teams.failed();
        }
        retryThread(threadKey);
        await receipt();
      };
      if (claim.timestamp === null && teams?.fallback) {
        const record = await cloudStore.getThread(threadKey);
        if (!stop || !record || record.stopInput?.key !== input.key) throw new Error("Unknown legacy chat event order.");
        requireRoute(record, input);
        return acknowledge();
      }
      const original = { ...input, timestamp: claim.timestamp ?? input.timestamp };
      if (!stop) return admitChatInput(threadKey, connectionId, original, acknowledge);
      if (original.transport === "teams") {
        await applyTeamsStop(threadKey, connectionId, original, acknowledge, undefined, claim.redelivery).catch(reconcileOnError(threadKey));
      } else {
        await applyGoogleChatStop(threadKey, connectionId, original, acknowledge, undefined, claim.redelivery).catch(reconcileOnError(threadKey));
      }
    });
  }

  async function admitThreadInput(record: CloudThreadRecord, input: CloudThreadRecord["input"], acknowledge?: () => Promise<unknown>): Promise<boolean> {
    if (input.timestamp <= record.cancelledThrough) {
      await acknowledge?.();
      return false;
    }
    requireRoute(record, input);
    // Buffer without advancing the last delivered timestamp past a possible Stop.
    const pending = record.deferredInputs ??= [];
    const fresh = !pending.some(item => item.key === input.key);
    if (fresh) pending.push(input);
    // Even a late, lower-timestamp message can run on this conversation.
    // It ends exclusive cancellation rights before it can reach the worker.
    for (const item of [record.input, ...pending]) {
      if ("bridgeCheckpoint" in item && pending.some(other => other.key !== item.key)) delete item.bridgeCheckpoint;
    }
    const reserve = fresh && record.transport !== "google-chat" && !("runtimeWake" in input && input.runtimeWake);
    await cloudStore.upsertThread(record, reserve ? { key: input.key, kind: "startup" } : undefined)
      .catch(reconcileOnError(record.threadKey));
    await acknowledge?.().catch(error => {
      if (review) return review.block("input receipt");
      console.error("Could not acknowledge a saved input:", error);
    });
    // A different connection may still fail startup. Keep accepted input
    // durable but defer new execution until the coordinator can serve it.
    if (starting) {
      retryThread(record.threadKey);
      return true;
    }
    try {
      await continueThread(record);
      return true;
    } catch (error) {
      retryThread(record.threadKey);
      if (!(error as { workerFailureRecorded?: boolean } | null)?.workerFailureRecorded) {
        recordWorkerFailure({
          kind: "receive", agent: record.agentId, threadKey: record.threadKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  async function deliverActiveThread(record: CloudThreadRecord): Promise<void> {
    // Leave buffered input for recovery rather than reusing a draining worker.
    if (!record.active || starting || closing) return;
    // Even a new input resumes the native store before receive. An earlier
    // routing receipt may still turn out to be a Stop on any channel.
    if (await cloudStore.hasPendingHandoff(record.threadKey)) return;
    requireRoute(record);
    const inputs = record.deferredInputs ?? [];
    inputs.sort((a, b) => record.transport === "slack" ? compareSlackTs(a.timestamp, b.timestamp)
      : a.timestamp.localeCompare(b.timestamp));
    const worker = await acquireWorkerForThread(record);
    const previous = record.slackTail ?? record.input;
    for (const input of inputs) {
      if (closing) return;
      if (input.timestamp <= record.cancelledThrough) continue;
      if (await cloudStore.hasPendingHandoff(record.threadKey)) return;
      if (worker.closedCleanly || worker.stoppedByCoordinator) throw new Error("Worker is closing.");
      if (record.transport === "google-chat") {
        await callWorker(worker, { type: "receive-google-chat", input: input as GoogleChatInput });
      } else if (record.transport === "teams") {
        await callWorker(worker, { type: "receive-teams", input: input as TeamsInput });
      } else {
        await callWorker(worker, { type: "receive", input: input as SlackThreadInput });
        worker.lastSlackReceive = input.key;
        // Only a new native admission can replace a same-time wake.
        if (input.timestamp <= record.input.timestamp) continue;
      }
      if (input.timestamp >= record.input.timestamp) record.input = input;
    }
    if (record.deferredInputs?.length) {
      if (record.transport === "slack" && worker.lastSlackReceive) {
        const tail = await slackInboxTail(pgOptions, storeIdFor(record.storePrefix, record.agentId), namespace,
          previous as SlackThreadInput, inputs.filter(item => item.timestamp > record.cancelledThrough) as SlackThreadInput[]);
        if (tail.timestamp === record.input.timestamp) {
          record.input = tail;
          delete record.slackTail;
        } else record.slackTail = tail;
      }
      // If interrupted before this write, the transport resubmits with the same native request keys.
      record.deferredInputs = [];
      await cloudStore.upsertThread(record);
      startupReceipts.delete(record.threadKey);
    }
  }

  async function continueThread(record: CloudThreadRecord): Promise<void> {
    if (record.needsCancel) {
      if (withdrawing(record)) {
        await finishWithdrawal(record);
        return;
      }
      // Only a previously admitted Stop may fence an owner after revocation.
      const input = record.stopInput ?? {
        ...record.input,
        timestamp: record.cancelledThrough || record.input.timestamp,
        key: `${record.input.key}:stop:${record.cancelledThrough}`,
      };
      if (record.transport === "google-chat") {
        await applyGoogleChatStop(record.threadKey, record.connectionId, input as GoogleChatInput, undefined, record);
      } else if (record.transport === "teams") {
        await applyTeamsStop(record.threadKey, record.connectionId, input as TeamsInput, undefined, record);
      } else {
        await applySlackStop(record.threadKey, record.connectionId, input as SlackThreadInput, undefined, record);
      }
      return;
    }
    await deliverActiveThread(record);
  }

  function retryWork(lock: string, operation: () => Promise<void>, keepDelay = false, key: RetryKey = lock) {
    if (closing || threadRetries.has(key)) return;
    const waitMs = Math.min((threadRetryDelay.get(key) ?? 2_500) * 2, 300_000);
    threadRetryDelay.set(key, waitMs);
    const timer = setTimeout(() => {
      threadRetries.delete(key);
      if (closing) return;
      void serializeThread(lock, operation).then(() => {
        if (!keepDelay && !threadRetries.has(key)) threadRetryDelay.delete(key);
      }).catch(error => {
        console.error(`Recovery pending for ${opaqueRoute(lock)}.`);
        retryWork(lock, operation, keepDelay, key);
      });
    }, waitMs);
    timer.unref();
    threadRetries.set(key, timer);
  }

  function retryThread(threadKey: string) {
    if (starting) {
      startupThreads.add(threadKey);
      return;
    }
    retryWork(threadKey, async () => {
      const record = await cloudStore.getThread(threadKey);
      if (record && (record.needsCancel || record.deferredInputs?.length || (record.active && !threadWorkers.has(threadKey)))) {
        await continueThread(record);
      }
    });
  }

  async function cancelNativeThreadState(record: CloudThreadRecord, reason: string): Promise<boolean> {
    let cancelledNative = false;
    const worker = threadWorkers.get(record.threadKey);
    if (!ownsThread(record)) {
      // Even native cancellation can call a channel API. Fence only; keep Stop pending.
      worker?.ws.terminate();
      try {
        await fenceOwner(record, resolveProfileForAgent(record.agentId).launcher);
      } catch {
        console.error("Could not verify termination of the revoked thread owner.");
      }
      return false;
    }
    // Never apply a conversation-wide Stop to an existing chat for a
    // continuation. Quiesce the old owner and reopen without scheduling.
    const exclusive = withdrawing(record)?.continuation;
    if (worker && exclusive) {
      await suspendChannel(record, worker);
    } else if (worker) {
      worker.stoppedByCoordinator = true;
      try {
        await callWorker(worker, { type: "cancel" }, 20_000);
        cancelledNative = worker.released === true;
      } catch {
        worker.ws.close();
      }
      if (threadWorkers.get(record.threadKey) === worker) {
        threadWorkers.delete(record.threadKey);
      }
    }
    if (!cancelledNative && !closing && !starting) {
      try {
        const profile = resolveProfileForAgent(record.agentId);
        await checkChannelOwner(record, profile.launcher);
        const cancelWorker = await acquireRawWorker(record.threadKey, profile);
        cancelWorker.stoppedByCoordinator = true;
        try {
          await assignWorkerToThread(cancelWorker, record);
          await callWorker(cancelWorker, { type: "close" }, 20_000);
          cancelledNative = cancelWorker.released === true;
        } finally {
          if (!cancelWorker.assignFailed) cancelWorker.ws.close();
          if (threadWorkers.get(record.threadKey) === cancelWorker) threadWorkers.delete(record.threadKey);
        }
      } catch {
        console.error(`${reason}. Native cancellation remains pending.`);
      }
    }
    return cancelledNative;
  }

  async function findSlackDelivery(
    webClient: WebClient,
    channel: string,
    thread: string,
    deliveryHash: string,
    shouldStop?: () => boolean,
  ): Promise<{ status: "found"; ts?: string } | { status: "missing" | "aborted" | "error" }> {
    if (typeof webClient.conversations?.replies !== "function") return { status: "error" };
    const eventType = `${config.namespace ?? "dispatch"}_agent_reply`;
    let cursor: string | undefined;
    const seen = new Set<string>();
    try {
      do {
        if (shouldStop?.()) return { status: "aborted" };
        const page = (await webClient.conversations.replies({
          channel,
          ts: thread,
          limit: 100,
          include_all_metadata: true,
          ...(cursor ? { cursor } : {}),
        })) as {
          messages?: Array<{ ts?: string; metadata?: { event_type?: string; event_payload?: { delivery?: string } } }>;
          response_metadata?: { next_cursor?: string };
        };
        const match = page.messages?.find(
          m => m.metadata?.event_type === eventType && m.metadata?.event_payload?.delivery === deliveryHash,
        );
        if (match) {
          return { status: "found", ts: match.ts };
        }
        const next = page.response_metadata?.next_cursor || undefined;
        if (!next) break;
        if (seen.has(next)) return { status: "error" };
        seen.add(next);
        cursor = next;
      } while (cursor);
    } catch {
      return { status: "error" };
    }
    return shouldStop?.() ? { status: "aborted" } : { status: "missing" };
  }

  function hasNewerInput(record: CloudThreadRecord, timestamp: string): boolean {
    return record.active && (record.input.timestamp > timestamp || !!record.deferredInputs?.some(item => item.timestamp > timestamp));
  }

  // The receive may have committed even if clearing the buffer failed. A
  // whole-conversation Stop would abort newer work that the native inbox
  // will then deduplicate, not run again. Check every newer buffered key.
  async function stopPredatesDelivery(record: CloudThreadRecord, timestamp: string) {
    const buffered = record.deferredInputs ?? [];
    if (record.input.timestamp > timestamp && !buffered.some(item => item.key === record.input.key)) return true;
    const newer = buffered.filter(item => item.timestamp > timestamp);
    return newer.length > 0 && receivedAfterFence(record, newer);
  }

  async function suspendChannel(record: CloudThreadRecord, worker: ConnectedWorker, suspend = true) {
    if (worker.workerId !== record.activeWorkerId || worker.taskId !== record.activeTaskId) {
      throw new Error("Changed channel owner.");
    }
    if (!worker.released) await callWorker(worker, { type: "close", suspend }, 20_000);
    if (!worker.released) throw new Error("Channel checkpoint pending.");
    threadWorkers.delete(record.threadKey);
    record.activeWorkerId = null;
    record.activeTaskId = null;
    await cloudStore.upsertThread(record);
  }

  async function receivedAfterFence(record: CloudThreadRecord, inputs: CloudThreadRecord["input"][], suspend = false) {
    const storeId = storeIdFor(record.storePrefix, record.agentId);
    const received = async () => {
      const stores = await PostgresStorage.listStores(pgOptions, storeId);
      if (!stores.length) return false;
      return PostgresStorage.readSnapshot({ ...pgOptions, storeId }, async db => {
        const inbox = await readDocument(db, `${namespace}.${record.transport}-inbox`);
        if (!inbox) return false;
        const { tasks } = inbox;
        if (!tasks || typeof tasks !== "object" || Array.isArray(tasks)) {
          throw new Error("Invalid channel inbox.");
        }
        return inputs.some(item => Object.hasOwn(tasks, item.key));
      });
    };
    if (await received()) return true;
    // Absence is not proof while a receive can still commit. Suspend, never
    // cancel, the exact executor first. An unresolved owner keeps the Stop
    // unacknowledged, and the provider's handoff keeps recovery on hold.
    const worker = threadWorkers.get(record.threadKey);
    if (review) {
      // During intake-only startup even fencing an executor is out of scope.
      if (worker || record.activeTaskId || record.activeWorkerId || pendingStorage.has(record.threadKey) ||
          (await cloudStore.listUnclosedSessionsForThread(record.threadKey)).length) {
        throw new Error("Cannot verify an earlier delivery during startup review.");
      }
      return received();
    }
    if (worker) await suspendChannel(record, worker, suspend);
    else await fenceOwner(record, resolveProfileForAgent(record.agentId).launcher);
    return received();
  }

  async function coveredChatStop(record: CloudThreadRecord, input: GoogleChatInput | TeamsInput, redelivery: boolean, acknowledge?: () => Promise<unknown>) {
    requireRoute(record, input);
    if (record.stopInput?.key === input.key || input.timestamp <= record.cancelledThrough) {
      if (record.needsCancel) retryThread(record.threadKey);
      await acknowledge?.();
      return true;
    }
    if (record.needsCancel) {
      if (input.transport === "teams" && (review || record.queuedStops?.length)) {
        await queueStop(record, input, acknowledge);
        return true;
      }
      retryThread(record.threadKey);
      throw new Error("Earlier cancellation still pending.");
    }
    if (await stopPredatesDelivery(record, input.timestamp)) {
      if (review || redelivery) throw new Error("Pending Stop predates delivered input.");
      await acknowledge?.();
      return true;
    }
    return false;
  }

  // Either Stop write or the first buffered input can commit without a reply.
  // Reconcile the saved route. Never replay the caller's snapshot.
  function reconcileOnError(threadKey: string) {
    return (error: unknown): never => {
      retryThread(threadKey);
      throw error;
    };
  }

  async function stopGoogleChatThread(connectionId: string, input: GoogleChatInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    if (closing) throw new Error("Coordinator closing.");
    const threadKey = `gchat:${connectionId}:${input.project}:${input.space}:${input.thread}`;
    await serializeThread(threadKey, () => applyGoogleChatStop(threadKey, connectionId, input, acknowledge).catch(reconcileOnError(threadKey)));
  }

  async function applyGoogleChatStop(threadKey: string, connectionId: string, input: GoogleChatInput, acknowledge?: () => Promise<unknown>, savedStop?: CloudThreadRecord, redelivery = false): Promise<void> {
    const conn = googleChatConns.get(connectionId);
    const existing = savedStop ?? await cloudStore.getThread(threadKey);
    if (existing && !savedStop && await coveredChatStop(existing, input, redelivery, acknowledge)) return;
    const hadNativeState = Boolean(existing);
    const record: CloudThreadRecord = existing
      ? {
          ...existing,
          active: hasNewerInput(existing, input.timestamp),
          needsCancel: true,
          cancelledThrough: input.timestamp,
          stopInput: input,
        }
      : {
          threadKey,
          transport: "google-chat",
          connectionId,
          teamId: input.project,
          channelId: input.space,
          threadTs: input.thread,
          agentId: input.agent,
          storePrefix: threadStorePrefix(storeNamespace, threadKey),
          active: false,
          needsCancel: false,
          cancelledThrough: input.timestamp,
          streams: {},
          input,
          stopInput: input,
          activeWorkerId: null,
          activeTaskId: null,
        };
    if (!existing) requireRoute(record);
    await cloudStore.upsertThread(record);
    // Provider redelivery is no longer needed once the Stop is recoverable from storage.
    // Failure to send the receipt must still allow the saved Stop to run.
    await acknowledge?.().catch(error => console.error("Could not acknowledge a saved Stop:", error));
    const cancelledNative = hadNativeState
      ? await cancelNativeThreadState(record, "Google Chat Stop requested")
      : true;
    if (!cancelledNative) {
      retryThread(threadKey);
      return;
    }
    record.streams = (await cloudStore.getThread(threadKey))?.streams ?? {};
    let stoppedStream = !conn;
    if (conn) {
      const names = [...new Set(Object.values(record.streams))].sort();
      const targetName = names[0] ?? `${input.space}/messages/${googleMessageId(`${input.key}:stopped`)}`;
      stoppedStream = await conn.api.stopMessage(targetName, input.thread).then(() => true, () => false);
    }
    if (stoppedStream) {
      for (const [key, ts] of Object.entries(record.streams)) await cloudStore.updateThreadStream(threadKey, key, ts, true);
    }
    threadRetryDelay.delete(threadKey);
    record.needsCancel = false;
    record.activeWorkerId = null;
    record.activeTaskId = null;
    await cloudStore.upsertThread(record);
    await resumeAfterStop(record);
  }

  // Under the thread lock, keep the original intent and its grants until it
  // settles. A later Stop can cover intervening buffered input, not the first Stop.
  async function queueStop(record: CloudThreadRecord, input: TeamsInput | SlackThreadInput, acknowledge?: () => Promise<unknown>) {
    if (!withdrawing(record) && record.stopInput?.timestamp !== record.cancelledThrough) {
      throw new Error("Missing original cancellation intent.");
    }
    const queue = record.queuedStops ??= [];
    const prior = queue.find(stop => stop.key === input.key);
    if (prior && !isDeepStrictEqual(prior, input)) throw new Error("Conflicting Stop.");
    if (!prior) {
      if (queue.length >= 32 || queue.some(stop => stop.timestamp === input.timestamp)) {
        throw new Error("Cannot safely queue another Stop.");
      }
      queue.push(input);
      queue.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      await cloudStore.upsertThread(record, { key: input.key, kind: "stop" });
    }
    retryThread(record.threadKey);
    await acknowledge?.();
  }

  // Save the next human Stop with the preceding Stop or withdrawal receipt.
  // A crash must not leave a resumable gap between them.
  function advanceStop(record: CloudThreadRecord) {
    const next = record.queuedStops?.shift();
    if (!next) return false;
    record.active = hasNewerInput(record, next.timestamp);
    record.stopInput = next;
    record.cancelledThrough = next.timestamp;
    record.needsCancel = true;
    return true;
  }

  async function finishStop(record: CloudThreadRecord, deferResume = false, withdrawal?: { key: string; checkpoint: string }) {
    threadRetryDelay.delete(record.threadKey);
    record.activeWorkerId = null;
    record.activeTaskId = null;
    if (advanceStop(record)) {
      await cloudStore.upsertThread(record, withdrawal);
      return continueThread(record);
    }
    record.needsCancel = false;
    if (record.transport === "slack") delete record.wakeSenders;
    await cloudStore.upsertThread(record, withdrawal);
    if (deferResume) {
      if (record.active) retryThread(record.threadKey);
    } else await resumeAfterStop(record);
  }

  async function stopTeamsThread(connectionId: string, input: TeamsInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    if (closing) throw new Error("Coordinator closing.");
    const threadKey = `teams:${connectionId}:${input.tenantId}:${input.conversationId}`;
    await serializeThread(threadKey, () => applyTeamsStop(threadKey, connectionId, input, acknowledge).catch(reconcileOnError(threadKey)));
  }

  async function applyTeamsStop(threadKey: string, connectionId: string, input: TeamsInput, acknowledge?: () => Promise<unknown>, savedStop?: CloudThreadRecord, redelivery = false): Promise<void> {
    const conn = teamsConns.get(connectionId);
    const existing = savedStop ?? await cloudStore.getThread(threadKey);
    if (existing && !savedStop && await coveredChatStop(existing, input, redelivery, acknowledge)) return;
    const hadNativeState = Boolean(existing);
    const record: CloudThreadRecord = existing
      ? {
          ...existing,
          active: hasNewerInput(existing, input.timestamp),
          needsCancel: true,
          cancelledThrough: input.timestamp,
          stopInput: input,
        }
      : {
          threadKey,
          transport: "teams",
          connectionId,
          teamId: input.tenantId,
          channelId: input.channelId,
          threadTs: input.conversationId,
          agentId: input.agent,
          storePrefix: threadStorePrefix(storeNamespace, threadKey),
          active: false,
          needsCancel: !!review,
          cancelledThrough: input.timestamp,
          streams: {},
          input,
          stopInput: input,
          activeWorkerId: null,
          activeTaskId: null,
        };
    if (!existing) requireRoute(record);
    await cloudStore.upsertThread(record, savedStop ? undefined : { key: input.key, kind: "stop" });
    await acknowledge?.().catch(error => {
      if (review) return review.block("Teams receipt");
      console.error("Could not acknowledge a saved Teams Stop:", error);
    });
    if (review) return retryThread(threadKey);
    const cancelledNative = hadNativeState
      ? await cancelNativeThreadState(record, "Teams Stop requested")
      : true;
    if (!cancelledNative) {
      retryThread(threadKey);
      return;
    }
    record.streams = (await cloudStore.getThread(threadKey))?.streams ?? {};
    if (conn) {
      const target = Object.values(record.streams).filter(Boolean).sort()[0];
      await postNotice(threadKey, input.key, "stop", () =>
        conn.api.stopMessage(input.serviceUrl, input.conversationId, target, input.activityId, input.botId));
    }
    // A later Stop must not edit the earlier turn's activity, even if its
    // acknowledgment is uncertain. Native cancellation has already finished.
    for (const [key, ts] of Object.entries(record.streams)) await cloudStore.updateThreadStream(threadKey, key, ts, true);
    await finishStop(record);
  }

  async function stopThread(connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    await requestSlackStop(connectionId, input, acknowledge);
  }

  async function requestSlackStop(connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<"stopped" | "superseded" | "pending"> {
    if (closing) throw new Error("Coordinator closing.");
    const threadKey = `${connectionId}:${input.team}:${input.channel}:${input.thread}`;
    cancelStartupForStop(threadKey, input);
    return serializeThread(threadKey, () => applySlackStop(threadKey, connectionId, input, acknowledge).catch(reconcileOnError(threadKey)));
  }

  function cancelStartupForStop(threadKey: string, input: SlackThreadInput) {
    const activeStartup = activeStartupProgress.get(threadKey);
    if (activeStartup && input.timestamp >= activeStartup.latestPendingTs) {
      requireRoute(activeStartup.record, input);
      activeStartup.cancel();
    }
  }

  async function clearSlackStreams(record: CloudThreadRecord, client: WebClient) {
    for (const [streamKey, ts] of Object.entries(record.streams)) {
      const stopped = await client.chat.stopStream({ channel: record.channelId, ts }).then(
        () => true,
        err => ["message_not_in_streaming_state", "message_not_found"].includes(extractSlackError(err).code ?? ""),
      );
      if (stopped) await cloudStore.updateThreadStream(record.threadKey, streamKey, ts, true);
    }
  }

  async function applySlackStop(
    threadKey: string, connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>,
    savedStop?: CloudThreadRecord, options?: { redelivery?: boolean; deferResume?: boolean },
  ): Promise<"stopped" | "superseded" | "pending"> {
    const conn = slackConns.get(connectionId);
    let existing = savedStop ?? await cloudStore.getThread(threadKey);
    if (existing && !savedStop) {
      requireRoute(existing, input);
      if (existing.needsCancel) {
        // Never replace the saved intent or resume between two Stops.
        if (input.timestamp <= existing.cancelledThrough) {
          retryThread(threadKey);
          await acknowledge?.();
          return "pending";
        }
        if (review || existing.queuedStops?.length || withdrawing(existing)) {
          if (!validStop(input)) throw new Error("Invalid queued Slack Stop.");
          if (withdrawing(existing) && await stopPredatesDelivery(existing, input.timestamp)) {
            if (review || options?.redelivery) throw new Error("Pending Stop predates delivered input.");
            await acknowledge?.();
            return "superseded";
          }
          await queueStop(existing, input, acknowledge);
          if (!review && coveringStop(existing)) {
            await finishWithdrawal(existing);
            if (!existing.needsCancel && existing.cancelledThrough === input.timestamp) return "stopped";
          }
          return "pending";
        }
        const prior = existing.stopInput as SlackThreadInput | undefined;
        if (!prior) {
          retryThread(threadKey);
          return "pending";
        }
        await applySlackStop(threadKey, connectionId, prior, undefined, existing, { deferResume: true });
        existing = await cloudStore.getThread(threadKey);
        if (!existing || existing.needsCancel) return "pending";
      }
    }
    const older = existing && !savedStop && input.timestamp > existing.cancelledThrough &&
      await stopPredatesDelivery(existing, input.timestamp);
    // A legacy coordinator may have advanced input while this revision was
    // pending. The timestamp alone doesn't establish a safe supersession.
    if ((review || options?.redelivery) && older && existing && input.timestamp > existing.cancelledThrough) {
      review?.block("Slack Stop order");
      return "pending";
    }
    if (existing && (input.timestamp < existing.cancelledThrough ||
      (input.timestamp === existing.cancelledThrough && !existing.needsCancel) || older)) {
      await acknowledge?.();
      if (existing.needsCancel && input.timestamp <= existing.cancelledThrough) return "pending";
      return input.timestamp === existing.cancelledThrough ? "stopped" : "superseded";
    }
    startupReceipts.delete(threadKey);
    const hadNativeState = Boolean(existing);
    const record: CloudThreadRecord = existing
      ? {
          ...existing,
          active: hasNewerInput(existing, input.timestamp),
          needsCancel: true,
          cancelledThrough: input.timestamp,
          stopInput: input,
        }
      : {
          threadKey,
          transport: "slack",
          connectionId,
          teamId: input.team,
          channelId: input.channel,
          threadTs: input.thread,
          agentId: input.agent,
          storePrefix: threadStorePrefix(storeNamespace, threadKey),
          active: false,
          needsCancel: !!review,
          cancelledThrough: input.timestamp,
          streams: {},
          input,
          stopInput: input,
          activeWorkerId: null,
          activeTaskId: null,
        };
    if (!existing) requireRoute(record);
    await cloudStore.upsertThread(record, savedStop ? undefined : { key: input.key, kind: "stop" });
    // Provider redelivery is no longer needed once the Stop is recoverable from storage.
    // Failure to send the receipt must still allow the saved Stop to run.
    await acknowledge?.().catch(error => {
      if (review) return review.block("receipt");
      console.error("Could not acknowledge a saved Stop:", error);
    });
    if (review) {
      retryThread(threadKey);
      return "pending";
    }
    const cancelledNative = hadNativeState
      ? await cancelNativeThreadState(record, "Slack Stop requested")
      : true;
    if (!cancelledNative) {
      retryThread(threadKey);
      return "pending";
    }
    record.streams = (await cloudStore.getThread(threadKey))?.streams ?? {};
    if (conn) await acknowledgeSlackStop(record, conn, input);
    await finishStop(record, options?.deferResume);
    return "stopped";
  }

  async function acknowledgeSlackStop(record: CloudThreadRecord, conn: SlackConnectionRuntime, input: SlackThreadInput) {
    await clearSlackStreams(record, conn.webClient);
    const stopHash = createHash("sha256").update(`stop:${input.channel}:${input.thread}:${input.key}`).digest("hex");
    const lookup = await findSlackDelivery(conn.webClient, input.channel, input.thread, stopHash);
    if (lookup.status === "missing") {
      await postNotice(record.threadKey, input.key, "stop", async () => {
        const reply = await conn.webClient.chat.postMessage({
          channel: input.channel, thread_ts: input.thread, text: "Stopped.",
          metadata: { event_type: `${config.namespace ?? "dispatch"}_agent_reply`, event_payload: { delivery: stopHash } },
        });
        return reply.ts;
      });
    }
    await conn.webClient.assistant.threads
      .setStatus({ channel_id: input.channel, thread_ts: input.thread, status: "" })
      .catch(() => {});
  }

  async function resumeAfterStop(record: CloudThreadRecord): Promise<void> {
    if (record.active) retryThread(record.threadKey);
    await deliverActiveThread(record);
  }

  // 7. Start Slack Socket Mode connections (two-pass so every workspace bot learns all peer bot IDs and display names before listeners start)
  function compareSlackTs(a: string, b: string): number {
    const [aSec = "0", aFrac = ""] = a.split(".");
    const [bSec = "0", bFrac = ""] = b.split(".");
    const secDiff = BigInt(aSec) - BigInt(bSec);
    if (secDiff !== 0n) return secDiff < 0n ? -1 : 1;
    const width = Math.max(aFrac.length, bFrac.length);
    const fracA = aFrac.padEnd(width, "0");
    const fracB = bFrac.padEnd(width, "0");
    return fracA < fracB ? -1 : fracA > fracB ? 1 : 0;
  }

  // A startup read may outlive its caller. Seal intake now, independently of
  // that read, but leave its storage open until it and the callbacks settle.
  function stopSlack() {
    slackShutdown.abort();
    const accepted = Promise.allSettled(slackEvents);
    const sockets = Promise.race([accepted, delay(10_000, undefined, { ref: false })]).then(() =>
      Promise.allSettled([...slackConns.values()].map(c => c.receiver?.close())));
    return { accepted, sockets };
  }
  function abortSetup() {
    closing = true;
    readinessAbort.abort();
    slackClose ??= stopSlack();
  }
  startup.signal.throwIfAborted();
  startup.signal.addEventListener("abort", abortSetup, { once: true });

  const workspaceBots = new Map<string, Map<string, { connId: string; displayName: string }>>();
  for (const [connId, connConfig] of Object.entries(config.slackConnections ?? {})) {
    startup.signal.throwIfAborted();
    let webClient: WebClient;
    let botUserId: string;
    let botToken: string | undefined;
    let appToken: string | undefined;
    if (connConfig.testClients) {
      webClient = connConfig.testClients.webClient;
      botUserId = connConfig.testClients.botUserId;
      botToken = (webClient as { token?: string }).token;
    } else {
      let creds: { botToken?: string; appToken?: string } = {};
      if (connConfig.credentialsFile) {
        creds = JSON.parse(await readFile(connConfig.credentialsFile, "utf8"));
      } else if (connConfig.credentialsEnv && process.env[connConfig.credentialsEnv]) {
        creds = JSON.parse(process.env[connConfig.credentialsEnv]!);
      }
      botToken = (connConfig.botTokenEnv ? process.env[connConfig.botTokenEnv] : undefined) ?? creds.botToken;
      appToken = (connConfig.appTokenEnv ? process.env[connConfig.appTokenEnv] : undefined) ?? creds.appToken;
      if (!botToken || !appToken) {
        throw new Error(`Slack connection ${connId} requires botToken and appToken.`);
      }
      webClient = new WebClient(botToken, {
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
        maxRequestConcurrency: Infinity,
        timeout: 15_000,
      });
      startup.signal.throwIfAborted();
      const auth = await webClient.auth.test();
      if (auth.team_id !== connConfig.config.teamId || !auth.user_id) {
        throw new Error(`Slack connection ${connId} token does not match teamId ${connConfig.config.teamId}.`);
      }
      botUserId = auth.user_id;
    }

    conversationalInterval(connConfig.config);
    const runtime: SlackConnectionRuntime = {
      id: connId,
      config: structuredClone(connConfig.config),
      botUserId,
      botToken,
      webClient,
      appToken,
    };
    slackConns.set(connId, runtime);
    let teamBots = workspaceBots.get(runtime.config.teamId);
    if (!teamBots) {
      teamBots = new Map();
      workspaceBots.set(runtime.config.teamId, teamBots);
    }
    teamBots.set(botUserId, {
      connId,
      displayName: runtime.config.displayName?.trim() || connId,
    });
  }

  for (const runtime of slackConns.values()) {
    const teamBots = workspaceBots.get(runtime.config.teamId);
    const peerIds = new Set<string>(runtime.config.peerBotUserIds ?? []);
    const peerNames: Record<string, string> = { ...(runtime.config.peerBotNames ?? {}) };
    if (teamBots) {
      for (const [peerId, info] of teamBots.entries()) {
        if (peerId === runtime.botUserId) continue;
        peerIds.add(peerId);
        if (!peerNames[peerId]) peerNames[peerId] = info.displayName;
      }
    }
    peerIds.delete(runtime.botUserId);
    delete peerNames[runtime.botUserId];
    runtime.config = {
      ...runtime.config,
      ...(peerIds.size ? { peerBotUserIds: [...peerIds] } : {}),
      ...(Object.keys(peerNames).length ? { peerBotNames: peerNames } : {}),
    };
  }

  async function initializeSlackThreadRouteFromHistory(
    primary: SlackConnectionRuntime,
    teamId: string,
    channelId: string,
    threadTs: string,
    beforeTs: string,
    knownBots: ReadonlySet<string>,
  ): Promise<SlackThreadRouteRecord | undefined> {
    const candidates: SlackConnectionRuntime[] = [primary];
    for (const conn of slackConns.values()) {
      if (conn.id !== primary.id && conn.config.teamId === teamId && (conn.config.channels[channelId] || conn.config.channels["*"])) {
        candidates.push(conn);
      }
    }
    let messages: Array<{ ts?: string; user?: string; bot_id?: string; text?: string }> | null = null;
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        const collected: Array<{ ts?: string; user?: string; bot_id?: string; text?: string }> = [];
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        do {
          const page = await candidate.webClient.conversations.replies({
            channel: channelId,
            ts: threadTs,
            limit: 200,
            ...(cursor ? { cursor } : {}),
          });
          for (const msg of page.messages ?? []) collected.push(msg);
          const next = page.response_metadata?.next_cursor || undefined;
          if (next && seenCursors.has(next)) break;
          if (next) seenCursors.add(next);
          cursor = next;
        } while (cursor);
        messages = collected;
        break;
      } catch (error) {
        lastError = error;
        const code = (error as { data?: { error?: string } })?.data?.error;
        if (code === "not_in_channel" || code === "channel_not_found") continue;
        if (code === "thread_not_found") return undefined;
        break;
      }
    }
    if (!messages) {
      if (lastError) throw lastError;
      return undefined;
    }
    const prior = messages
      .filter((m): m is { ts: string; user?: string; bot_id?: string; text?: string } =>
        typeof m.ts === "string" && compareSlackTs(m.ts, beforeTs) < 0,
      )
      .sort((a, b) => compareSlackTs(b.ts, a.ts));

    for (const msg of prior) {
      const sender = msg.user ?? (msg as { bot_profile?: { user_id?: string } }).bot_profile?.user_id;
      if (!sender) continue;
      const isKnownBot = knownBots.has(sender);
      if (msg.bot_id && !isKnownBot) continue;
      const parsed = parseSlackBotMentions(msg.text ?? "", knownBots);
      const addressed = isKnownBot
        ? parsed.addressedBotIds.filter(id => id !== sender)
        : parsed.addressedBotIds;
      if (addressed.length > 0) {
        return cloudStore.upsertSlackThreadRoute(teamId, channelId, threadTs, addressed, msg.ts);
      }
    }

    const root = prior.find(m => m.ts === threadTs);
    if (root?.user && knownBots.has(root.user)) {
      return cloudStore.upsertSlackThreadRoute(teamId, channelId, threadTs, [root.user], root.ts);
    }
    return undefined;
  }

  for (const runtime of slackConns.values()) {
    const connId = runtime.id;
    const botUserId = runtime.botUserId;
    if (!runtime.appToken) continue;

    async function handleEvent(body: Parameters<typeof inspectSlackEvent>[0], ack: () => Promise<void>) {
      try {
        const inspected = inspectSlackEvent(body, runtime.config, botUserId);
        if (!inspected) { await ack(); return; }

        // The native Slack adapter parses control words again. A peer's
        // command is not user input and cannot resolve a pending human Stop.
        if (inspected.fromPeerBot && isSlackStopCommand(inspected.input?.text ?? "")) return ack();
        review?.observe(inspected);
        if (review && [inspected.timestamp, inspected.editedMessageTs, inspected.thread].some(ts =>
            ts !== undefined && !/^\d{10}\.\d{6}$/.test(ts))) throw new Error("Invalid Slack event time.");
        let fresh = false;
        const threadKey = `${connId}:${inspected.team}:${inspected.channel}:${inspected.thread}`;
        const eventKey = `slack:${connId}:${inspected.team}:${inspected.channel}:${inspected.editedMessageTs ?? inspected.timestamp}`;

        const isHumanStop = !!inspected.input && !inspected.fromPeerBot && isSlackStopCommand(inspected.input.text);
        const routed = inspected.input && (inspected.editedMessageTs || (!inspected.direct && inspected.addressedBotIds.length === 0))
          ? { ...inspected.input, routed: true }
          : inspected.input;
        const digest = routed && handoffDigest(routed, isHumanStop);
        const handoff = async (input: SlackThreadInput | null) => {
          if (!input || (!inspected.direct && inspected.addressedBotIds.length && !inspected.mentioned)) return ack();
          const editTs = inspected.editedMessageTs ? inspected.timestamp : undefined;
          if (isHumanStop) cancelStartupForStop(threadKey, input);
          await serializeThread(threadKey, async () => {
            // Claim and finish under the same thread lock. Neither a bridge key
            // nor a competing delivery can stand in for this provider revision.
            const revision = await cloudStore.pendingSlackRevision(eventKey, connId, threadKey, botUserId, editTs);
            // A newer edit can precede the original Stop. Absence of a pending
            // row alone does not prove receipt of a directed message or Stop.
            if (!revision && !review) return ack();
            const existing = await cloudStore.getThread(threadKey);
            const directed = isHumanStop || input.direct || input.mentioned;
            const verified = revision && await cloudStore.verifyHandoff(revision, connId, threadKey, handoffDigest(input, isHumanStop));
            if (review) {
              // A later Stop replaces the earlier control. Its exact completed
              // revision can authenticate a duplicate for ACK only, never replay.
              const covered = !revision && isHumanStop && existing && input.timestamp < existing.cancelledThrough &&
                await cloudStore.hasCompletedSlackRevision(eventKey, connId, threadKey, botUserId, editTs, handoffDigest(input, true));
              checkReviewInput(existing, input, isHumanStop, revision ? !verified : directed && !covered);
            } else if (existing) requireRoute(existing, input);
            if (!revision) return ack();
            const acknowledge = async () => {
              await cloudStore.completeHandoff(revision, editTs, threadKey).catch(reconcileOnError(threadKey));
              // Covered inputs and Stops can also release the last hold.
              if (existing?.needsCancel || (existing?.active && (isHumanStop || input.timestamp <= existing.cancelledThrough))) {
                retryThread(threadKey);
              }
              await ack();
            };
            if (isHumanStop) {
              await applySlackStop(threadKey, connId, input, acknowledge, undefined, { redelivery: !fresh }).catch(reconcileOnError(threadKey));
            } else {
              const profile = existing ? (existing.input as SlackThreadInput).profile : input.profile;
              await applySlackInput(threadKey, connId, { ...input, profile, admittedAt: Date.now() }, existing, acknowledge);
            }
          });
        };

        if (inspected.direct && !inspected.editedMessageTs) {
          if (!inspected.input) { await ack(); return; }
          fresh = await serializeThread(threadKey, () => cloudStore.recordSlackEvent(eventKey, connId, threadKey, "admit", [botUserId], digest));
          await handoff(inspected.input);
          return;
        }

        if (!inspected.threaded && !inspected.editedMessageTs && inspected.addressedBotIds.length === 0) {
          await ack();
          return;
        }

        // The inner lock must not alias a connection named "slack-route".
        // Release it before handoff, which can wait for a worker launch.
        const routeLockKey = JSON.stringify([inspected.team, inspected.channel, inspected.thread]);
        await serializeThread(threadKey, () => serializeThread(routeLockKey, async () => {
          const knownBots = new Set<string>([
            botUserId,
            ...(runtime.config.peerBotUserIds ?? []),
            ...Object.keys(runtime.config.peerBotNames ?? {}),
          ]);

          if (inspected.editedMessageTs) {
            if (!inspected.input || (inspected.addressedBotIds.length && !inspected.mentioned)) return;
            const addressed = inspected.direct || inspected.mentioned;
            // If the edit arrives first, use only a route already in force for the original.
            const route = !addressed && inspected.threaded
              ? await cloudStore.getSlackThreadRoute(inspected.team, inspected.channel, inspected.thread) : undefined;
            const eligible = addressed || !!inspected.previouslyMentioned || !!(route &&
              compareSlackTs(route.sourceTs, inspected.editedMessageTs) <= 0 && route.recipients.includes(botUserId));
            fresh = await cloudStore.recordSlackEdit(eventKey, connId, threadKey, inspected.timestamp, botUserId, eligible, addressed, digest);
            if (fresh && !inspected.direct && inspected.mentioned) {
              await cloudStore.upsertSlackThreadRoute(inspected.team, inspected.channel, inspected.thread,
                inspected.addressedBotIds, inspected.editedMessageTs);
            }
            return;
          }

          if (inspected.addressedBotIds.length > 0) {
            await cloudStore.upsertSlackThreadRoute(
              inspected.team,
              inspected.channel,
              inspected.thread,
              inspected.addressedBotIds,
              inspected.timestamp,
            );
            const decision: "admit" | "ignore" = inspected.mentioned && inspected.input ? "admit" : "ignore";
            fresh = await cloudStore.recordSlackEvent(
              eventKey,
              connId,
              threadKey,
              decision,
              inspected.addressedBotIds,
              decision === "admit" ? digest : undefined,
            );
            return;
          }

          // Untagged human reply in a thread (including image-only replies).
          let route = await cloudStore.getSlackThreadRoute(inspected.team, inspected.channel, inspected.thread);
          if (!route) {
            // The original recipient is durable even if history is unavailable.
            if (await cloudStore.pendingSlackRevision(eventKey, connId, threadKey, botUserId)) return;
            const existingThreads = await cloudStore.listThreadsForSlackThread(
              inspected.team,
              inspected.channel,
              inspected.thread,
            );
            const botStarted = Boolean(inspected.parentUser && knownBots.has(inspected.parentUser));
            if (existingThreads.length === 0 && !botStarted) return;
            route = await initializeSlackThreadRouteFromHistory(
              runtime,
              inspected.team,
              inspected.channel,
              inspected.thread,
              inspected.timestamp,
              knownBots,
            );
          }
          // A later address cannot tell us who owned an earlier untagged reply.
          // Retry only a saved original decision; handoff still checks the revision.
          if (review && route && (!/^\d{10}\.\d{6}$/.test(route.sourceTs) ||
              compareSlackTs(route.sourceTs, inspected.thread) < 0 || compareSlackTs(route.sourceTs, inspected.timestamp) >= 0)) {
            if (await cloudStore.hasOriginalSlackDecision(eventKey, connId, threadKey, botUserId, !!inspected.input)) return;
            throw new Error("Cannot verify Slack route at reply time.");
          }
          if (!route || route.recipients.length === 0) return;

          const decision: "admit" | "ignore" = route.recipients.includes(botUserId) && inspected.input ? "admit" : "ignore";
          fresh = await cloudStore.recordSlackEvent(
            eventKey,
            connId,
            threadKey,
            decision,
            route.recipients,
            decision === "admit" ? digest : undefined,
          );
        }));

        await handoff(routed ?? null);
      } catch (error) {
        if (review) return review.block("Slack handoff");
        console.error(`Slack event error (${connId}):`, error instanceof Error ? error.message : String(error));
      }
    }

    startup.signal.throwIfAborted();
    const receiver = slackReceiver(connId, runtime.appToken, slackShutdown.signal, startup, (body, ack) => {
      // Socket Mode does not await listeners. A DM can still be routing before
      // it takes any lock; a channel reply can be between two different locks.
      if (closing || (starting && startup.signal.aborted)) return;
      review?.invalidate();
      const event = Promise.resolve().then(() => handleEvent(body, ack));
      slackEvents.add(event);
      void event.catch(() => review?.block("Slack receipt")).finally(() => slackEvents.delete(event));
    }, () => review?.block("Slack disconnect"));

    runtime.receiver = receiver;
    await receiver.waitForGreeting();
    const peerCount = runtime.config.peerBotUserIds?.length ?? 0;
    console.log(
      `Cloud Coordinator Slack connected: ${connId} (bot ${botUserId}, ${Object.keys(runtime.config.channels).length} channel route(s), ${peerCount} peer bot(s)).`,
    );
  }

  // 7b. Verify Google Chat now, start pulling only after startup commits.
  const startPolling: (() => void)[] = [];
  for (const [connId, connConfig] of Object.entries(config.googleChatConnections ?? {})) {
    startup.signal.throwIfAborted();
    let api: GoogleChatConnectionRuntime["api"];
    if (connConfig.testApi) {
      api = connConfig.testApi;
    } else {
      let rawCreds: string | undefined;
      if (connConfig.credentialsFile) {
        rawCreds = await readFile(connConfig.credentialsFile, "utf8");
      } else if (connConfig.credentialsEnv && process.env[connConfig.credentialsEnv]) {
        rawCreds = process.env[connConfig.credentialsEnv];
      }
      if (!rawCreds) throw new Error(`Google Chat connection ${connId} requires credentialsFile or credentialsEnv.`);
      const creds = JSON.parse(rawCreds) as GoogleCredentials;
      if (creds.project_id !== connConfig.config.projectId) throw new Error("Google Chat credentials project mismatch.");
      api = new GoogleChatApi(creds, { verifySender: connConfig.config.verifySender });
    }
    const abort = new AbortController();
    const runtime: GoogleChatConnectionRuntime = { id: connId, config: connConfig.config, api, abort };
    googleChatConns.set(connId, runtime);

    if (api.pull && api.acknowledge) {
      startup.signal.throwIfAborted();
      if (api.verify) await api.verify(connConfig.config.subscription);
      const pullOnce = async () => {
        const batch = await api.pull!(connConfig.config.subscription, abort.signal);
        // Reject a late pull, but finish an accepted batch: a later item may be a Stop.
        if (closing) return;
        for (const item of batch.receivedMessages ?? []) {
          const ack = async () => {
            if (!closing) await api.acknowledge!(connConfig.config.subscription, [item.ackId], abort.signal);
          };
          let input: GoogleChatInput | null = null;
          try {
            input = parseGoogleChatInteraction(JSON.parse(Buffer.from(item.message.data, "base64").toString("utf8")), connConfig.config);
          } catch {
            console.error(`Discarding malformed Google Chat event ${item.message.messageId} (${connId}).`);
          }
          try {
            if (input) {
              await handoffChat(`gchat:${connId}:${input.message}`, connId, input, ack);
              continue;
            }
            await ack();
          } catch (error) {
            console.error(`Google Chat event ${item.message.messageId} (${connId}) remains pending:`, error instanceof Error ? error.message : String(error));
          }
        }
      };
      const poll = async () => {
        while (!closing && !abort.signal.aborted) {
          try {
            await pullOnce();
          } catch (error) {
            if (closing || abort.signal.aborted) return;
            const waitMs = error instanceof GoogleApiError ? error.retryAfter : 30_000;
            console.error(`Google Chat pull failed (${connId}):`, error instanceof Error ? error.message : String(error));
            await delay(waitMs, undefined, { signal: abort.signal }).catch(() => {});
          }
        }
      };
      startPolling.push(() => { runtime.polling = poll(); });
      console.log(`Cloud Coordinator Google Chat connected: ${connId} (${Object.keys(connConfig.config.spaces).length} space route(s)).`);
    }
  }

  // 7c. Start Microsoft Teams webhook connections & optional dedicated webhook listener
  const teamsWebhookEntries = Object.entries(config.teamsConnections ?? {});
  const teamsByWebhookPath = new Map<string, TeamsConnectionRuntime>();
  for (const [connId, connConfig] of teamsWebhookEntries) {
    startup.signal.throwIfAborted();
    let api: TeamsRelayApi;
    let verifyToken: (authHeader: string | undefined, serviceUrl?: string) => Promise<unknown>;
    if (connConfig.testApi && connConfig.testVerifyToken) {
      api = connConfig.testApi;
      verifyToken = connConfig.testVerifyToken;
    } else {
      let rawCreds: string | undefined;
      if (connConfig.credentialsFile) {
        rawCreds = await readFile(connConfig.credentialsFile, "utf8");
      } else if (connConfig.credentialsEnv && process.env[connConfig.credentialsEnv]) {
        rawCreds = process.env[connConfig.credentialsEnv];
      }
      if (!rawCreds && (!connConfig.testApi || !connConfig.testVerifyToken)) {
        throw new Error(`Teams connection ${connId} requires credentialsFile or credentialsEnv.`);
      }
      const creds = rawCreds ? (JSON.parse(rawCreds) as TeamsCredentials) : undefined;
      if (creds && creds.clientId !== connConfig.config.appId) {
        throw new Error(`Teams connection ${connId} credentials clientId does not match config.appId.`);
      }
      api = connConfig.testApi ?? new TeamsApi(creds!, { serviceUrlOptions: connConfig.serviceUrlOptions });
      if (connConfig.testVerifyToken) {
        verifyToken = connConfig.testVerifyToken;
      } else {
        const verifier = new TeamsTokenVerifier({
          clientId: creds!.clientId,
          tenantId: creds!.tenantId,
          serviceUrlOptions: connConfig.serviceUrlOptions,
        });
        verifyToken = (authHeader, serviceUrl) => verifier.verifyAuthorization(authHeader, serviceUrl);
      }
    }
    const defaultPath = teamsWebhookEntries.length === 1 ? "/api/messages" : `/webhooks/teams/${connId}`;
    const webhookPath = connConfig.webhookPath ?? defaultPath;
    if (teamsByWebhookPath.has(webhookPath)) {
      throw new Error(`Duplicate Teams webhook path: ${webhookPath}`);
    }
    const runtime: TeamsConnectionRuntime = {
      id: connId,
      config: connConfig.config,
      webhookPath,
      api,
      verifyToken,
      ...(connConfig.serviceUrlOptions ? { serviceUrlOptions: connConfig.serviceUrlOptions } : {}),
      warmUpMessage: connConfig.warmUpMessage ?? "Warming up, give me a moment...",
    };
    teamsConns.set(connId, runtime);
    teamsByWebhookPath.set(webhookPath, runtime);
    console.log(
      `Cloud Coordinator Teams registered: ${connId} (path=${webhookPath}, conversations=${Object.keys(connConfig.config.conversations ?? {}).length}, tenants=${Object.keys(connConfig.config.tenants ?? {}).length}).`,
    );
  }

  let boundTeamsWebhookPort: number | undefined;
  startup.signal.throwIfAborted();
  if (config.teamsWebhook && teamsConns.size > 0) {
    const healthPath = config.teamsWebhook.healthPath ?? "/health";
    // Join concurrent retries at the receipt, not the end of worker startup or cancellation.
    const receipts = new Map<string, { stop: boolean; input: TeamsInput; result: Promise<boolean> }>();
    const handleWebhook = async (req: IncomingMessage, res: ServerResponse) => {
      const sendJson = (status: number, body: Record<string, unknown>) => {
        if (res.headersSent || res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method === "GET" && reqPath === healthPath) {
        return sendJson(200, { ok: true, teamsConnections: [...teamsConns.keys()] });
      }
      const conn = teamsByWebhookPath.get(reqPath);
      if (!conn) {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== "POST") return sendJson(405, { error: "Method not allowed" });
      const accepted = () => sendJson(200, { ok: true });
      let authenticated = false;
      const failed = () => {
        review?.block("Teams handoff");
        console.error(`Teams webhook failed (${conn.id}).`);
        sendJson(500, { error: "Internal error" });
      };
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 256 * 1024) return sendJson(413, { error: "Payload too large" });
          chunks.push(Buffer.from(chunk));
        }
        const activity = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const rawServiceUrl = typeof activity?.serviceUrl === "string" ? activity.serviceUrl : undefined;
        await conn.verifyToken(req.headers.authorization, rawServiceUrl);
        authenticated = true;
        if (rawServiceUrl) {
          validateTeamsServiceUrl(rawServiceUrl, conn.serviceUrlOptions);
        }
        const input = parseTeamsInteraction(activity, conn.config, conn.serviceUrlOptions);
        if (input) {
          review?.observe(input);
          const eventKey = `teams:${conn.id}:${input.conversationId}:${input.activityId}`;
          const key = JSON.stringify([conn.id, input.tenantId, input.conversationId, input.activityId]);
          const stop = chatStop(input.text);
          const time = activity.timestamp ?? activity.localTimestamp;
          const fallback = typeof time !== "string" || !Number.isFinite(Date.parse(time));
          if (review && (fallback || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(time))) return failed();
          const pending = receipts.get(key);
          if (pending) {
            if (pending.stop !== stop || (review && !isDeepStrictEqual(pending.input, input))) return failed();
            return await pending.result ? accepted() : failed();
          }
          let settle!: (ok: boolean) => void;
          receipts.set(key, { stop, input, result: new Promise<boolean>(resolve => { settle = resolve; }) });
          const success = () => { settle(true); accepted(); };
          try {
            await handoffChat(eventKey, conn.id, input, async () => success(), {
              stop, fallback, failed: () => { settle(false); failed(); },
            });
            return;
          } finally {
            settle(false);
            receipts.delete(key);
          }
        }
        accepted();
      } catch (error) {
        if (authenticated && review) failed();
        else if (error instanceof TeamsAuthError) sendJson(401, { error: "Unauthorized" });
        else if (error instanceof SyntaxError) sendJson(400, { error: "Invalid JSON" });
        else failed();
      }
    };
    teamsWebhookServer = createHttpServer((req, res) => {
      if (closing || (starting && !review && req.method !== "GET")) {
        res.writeHead(503, { connection: "close" }).end();
        return;
      }
      // The request socket can close before verification or dispatch finishes.
      let receipt: Promise<void> | undefined;
      if (review && req.method === "POST") {
        review.invalidate();
        receipt = new Promise<void>(resolve => res.once("close", () => {
          if (!res.writableFinished) review?.block("Teams connection closed before receipt");
          resolve();
        }));
      }
      const event = handleWebhook(req, res).then(() => receipt);
      teamsEvents.add(event);
      void event.catch(() => {
        review?.block("Teams receipt");
        res.destroy();
      }).finally(() => teamsEvents.delete(event));
    });
    teamsWebhookServer.on("connection", track);
    await new Promise<void>((resolveTeams, rejectTeams) => {
      teamsWebhookServer!.once("error", rejectTeams);
      teamsWebhookServer!.listen(config.teamsWebhook!.port, config.teamsWebhook!.host ?? "0.0.0.0", () => resolveTeams());
    });
    startup.signal.throwIfAborted();
    boundTeamsWebhookPort = (teamsWebhookServer.address() as { port: number }).port;
    console.log(`Cloud Coordinator Teams webhook listener listening on ${config.teamsWebhook.host ?? "0.0.0.0"}:${boundTeamsWebhookPort}.`);
  }

  // 8. Native Cloud Coordinator schedules and startup recovery
  async function acquireRawWorker(
    waitKey: string,
    profile: ProfileRuntime = defaultProfile,
    onColdLaunch?: () => void,
  ): Promise<ConnectedWorker> {
    if (starting || closing) throw new Error("Coordinator is not serving.");
    while (profile.warmPool.length > 0) {
      const candidate = profile.warmPool.shift()!;
      if (candidate.ws.readyState === WebSocket.OPEN) {
        replenishWarmPool(profile);
        return candidate;
      }
    }
    onColdLaunch?.();
    const waitPromise = new Promise<ConnectedWorker>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        profile.waitingForWorker.delete(waitKey);
        rejectWait(new Error(`Timed out waiting for launched worker (${profile.name}) for ${waitKey}.`));
      }, 180_000);
      profile.waitingForWorker.set(waitKey, { resolve: resolveWait, reject: rejectWait, timer });
    });
    try {
      const [worker] = await Promise.all([waitPromise, launchWorkerProcess(profile, "direct", waitKey)]);
      return worker;
    } finally {
      const waiter = profile.waitingForWorker.get(waitKey);
      if (waiter) {
        clearTimeout(waiter.timer);
        profile.waitingForWorker.delete(waitKey);
      }
    }
  }

  // A lost acknowledgement can mean the write committed. Reload under the
  // schedule lock before a tick or retry can overwrite the saved occurrence.
  async function readSchedule(entry: RuntimeScheduleEntry) {
    const saved = await cloudStore.getSchedule(entry.agentId, entry.schedule.id);
    if (!saved) throw new Error("Missing schedule.");
    updateSchedule(entry, saved);
    return saved;
  }

  async function saveSchedule(entry: RuntimeScheduleEntry, updates: Partial<CloudScheduleRecord>) {
    if (entry.uncertain) throw new Error("Schedule needs reconciliation.");
    const state = { ...entry.state, ...updates };
    entry.uncertain = true;
    await cloudStore.upsertSchedule(state);
    updateSchedule(entry, state);
  }

  function updateSchedule(entry: RuntimeScheduleEntry, state: CloudScheduleRecord) {
    const previous = entry.state.activeRunKey;
    if (previous && (state.lastStatus !== "running" || state.activeRunKey !== previous)) threadRetryDelay.delete(previous);
    entry.state = state;
    entry.uncertain = false;
  }

  async function finishSchedule(entry: RuntimeScheduleEntry, status: string, error: string | null) {
    await saveSchedule(entry, {
      lastStatus: status, lastError: error, lastRunAt: Date.now(),
      activeRunKey: null, activeWorkerId: null, activeTaskId: null, activeSignature: entry.signature,
    });
    console.log(`Cloud Coordinator schedule ${entry.key}: ${status}.`);
  }

  function retrySchedule(entry: RuntimeScheduleEntry) {
    const { activeRunKey } = entry.state;
    if (!activeRunKey || closing || entry.state.lastStatus !== "running") return;
    retryWork(`schedule:${entry.key}`, async () => {
      if (entry.uncertain) await readSchedule(entry);
      if (entry.state.activeRunKey === activeRunKey) await reconcileSchedule(entry);
    }, true, activeRunKey);
  }

  async function reconcileSchedule(entry: RuntimeScheduleEntry) {
    const { activeRunKey: runKey, activeSignature, activeTaskId, activeWorkerId } = entry.state;
    if (!runKey || entry.state.lastStatus !== "running") return;
    // A delayed retry must not stop the worker that recovered this occurrence.
    const connected = activeWorkerId && workersById.get(activeWorkerId);
    if (connected && connected.assignment?.threadKey === runKey && connected.taskId === activeTaskId &&
        !connected.assignFailed && connected.ws.readyState === WebSocket.OPEN) return;
    const profile = resolveProfileForAgent(entry.agentId);
    // A different occurrence can share a workspace. Never forget the previous owner
    // merely because the definition changed or the interrupted work was a command.
    if (activeWorkerId && !activeTaskId) {
      const previous = await cloudStore.listUnclosedSessionsForWorker(activeWorkerId);
      if (!previous.some(item => item.threadKey === runKey && item.taskId)) {
        await saveSchedule(entry, { lastStatus: "held", lastError: "Previous worker identity cannot be verified." });
        return;
      }
    }
    const stopped = activeTaskId ? await ensureTaskStopped(activeTaskId, profile.launcher) : undefined;
    const binding = activeWorkerId && pendingBindings.get(activeWorkerId)?.binding;
    if (binding && binding.kind === "schedule") await checkSchedulePrefix(binding, entry.state);
    await retireStoppedSessionsForThread(runKey, profile.launcher, activeTaskId);
    // A local worker killed while a detached command runs cannot prove the
    // command died too. Definition drift may have replaced that command.
    if (activeTaskId && !stopped?.processTreeStopped && ("command" in entry.schedule || activeSignature !== entry.signature)) {
      await saveSchedule(entry, { lastStatus: "held", lastError: "Check the previous program and its children before reuse." });
      return;
    }
    if (activeTaskId || activeWorkerId) {
      try {
        await saveSchedule(entry, { activeWorkerId: null, activeTaskId: null });
      } catch (error) {
        if (activeWorkerId) recheckBinding(activeWorkerId);
        throw error;
      }
      if (activeWorkerId) pendingBindings.delete(activeWorkerId);
    }
    if (activeSignature && activeSignature !== entry.signature) {
      await finishSchedule(entry, "interrupted", `Schedule changed. Check ${runKey}.`);
    } else if ("command" in entry.schedule) {
      await finishSchedule(entry, "interrupted", `Program interrupted. Check ${runKey}.`);
    } else if (!closing) {
      await dispatchOccurrence(entry);
    }
  }

  async function dispatchOccurrence(entry: RuntimeScheduleEntry) {
    entry.pendingClaim = undefined;
    const { activeRunKey: runKey, activeSignature } = entry.state;
    if (!runKey || closing) return;
    const scheduledAt = Number(runKey.split(":").at(-1));
    if (!Number.isSafeInteger(scheduledAt) || scheduledAt <= 0 || runKey !== `schedule:${entry.key}:${scheduledAt}` ||
        (activeSignature && entry.signature !== activeSignature)) {
      await finishSchedule(entry, "interrupted", "Schedule or execution scope changed. Check the original occurrence.");
      return;
    }
    const profile = resolveProfileForAgent(entry.agentId);
    const fresh = "input" in entry.schedule && entry.schedule.instance.mode === "new";
    const storePrefix = threadStorePrefix(storeNamespace, fresh ? runKey : `schedule:${entry.key}`);
    let worker: ConnectedWorker | undefined;
    try {
      const mcpTools = mcpBridge.describe(await getAgentMcpServers(entry.agentId));
      authorizedPrefixes.add(storePrefix);
      worker = await acquireRawWorker(runKey, profile);
      if (!worker.supportsRecovery) throw new Error("Schedules require an upgraded worker.");
      const assignment: ScheduleWorkerAssignment = {
        kind: "schedule", assignmentId: randomUUID(), threadKey: runKey, storePrefix,
        agent: entry.agentId, schedule: entry.schedule, scheduledAt, receiptOnly: !activeSignature,
        gatewayAliases: aliasesFor(entry.agentId), mcpTools, idleMs: profile.idleMs,
        namespace: config.namespace, workspaceSync: profile.workspaceSync,
      };
      if (!worker.taskId) throw new Error("Missing worker task identity.");
      bindOwner(worker, assignment);
      await saveSchedule(entry, { activeWorkerId: worker.workerId, activeTaskId: worker.taskId });
      worker.assignment = assignment;
      worker.allowedMcpServers = new Set(mcpTools.map(t => t.server));
      await sendAssignment(worker, assignment);
      console.log(`Cloud Coordinator dispatched schedule ${entry.key} (${runKey}) to worker ${worker.workerId}.`);
    } catch (error) {
      if (!worker?.assignFailed) worker?.ws.close();
      if (closing) return;
      if (!(error as { workerFailureRecorded?: boolean } | null)?.workerFailureRecorded) {
        recordWorkerFailure({ kind: "schedule", agent: entry.agentId, threadKey: runKey, error: "Schedule assignment failed." });
      }
      retrySchedule(entry);
    }
  }

  // Serialize ticks, manual triggers, completion and recovery on the same schedule key.
  async function runScheduledEntry(entry: RuntimeScheduleEntry, manual = false) {
    await serializeThread(`schedule:${entry.key}`, async () => {
      if (closing || starting) return;
      const now = Date.now();
      if (entry.uncertain) await readSchedule(entry);
      if (entry.state.lastStatus === "held") {
        if (manual) throw new Error("Schedule held for reconciliation.");
        return;
      }
      const { nextAt, activeRunKey } = entry.state;
      if (!manual && (nextAt === null || nextAt > now)) return;
      if (entry.schedule.endAt && now >= Date.parse(entry.schedule.endAt)) {
        if (manual) throw new Error("Schedule expired.");
        return saveSchedule(entry, { nextAt: null });
      }
      const due = manual ? now : resolveInitialScheduleNextAt(entry.schedule, nextAt, now);
      const next = manual ? nextAt : nextScheduleAt(entry.schedule, now);
      if (activeRunKey || due === null || due > now) {
        if (!manual) await saveSchedule(entry, { nextAt: next });
        return;
      }
      // One durable write advances the calendar and claims the exact occurrence.
      const runKey = `schedule:${entry.key}:${due}`;
      // A later tick can claim the same key before a failed write is checked.
      // Revoke the old attempt even if its callback is already waiting here.
      entry.pendingClaim = undefined;
      try {
        await saveSchedule(entry, {
          nextAt: next, activeRunKey: runKey, activeSignature: entry.signature,
          activeWorkerId: null, activeTaskId: null, lastStatus: "running", lastError: null,
        });
      } catch (error) {
        // A first launch and recovery have different authority. A stale check
        // must neither replay a program nor suppress recovery of a prompt.
        const attempt = Symbol();
        entry.pendingClaim = attempt;
        retryWork(`schedule:${entry.key}`, async () => {
          if (entry.pendingClaim !== attempt) return;
          const saved = await readSchedule(entry);
          entry.pendingClaim = undefined;
          if (saved.lastStatus === "running" && saved.activeRunKey === runKey && saved.activeSignature === entry.signature &&
              !saved.activeWorkerId && !saved.activeTaskId) await dispatchOccurrence(entry);
        }, false, attempt);
        throw error;
      }
      await dispatchOccurrence(entry);
    });
  }

  function resolveInitialScheduleNextAt(
    schedule: AgentSchedule,
    savedNextAt: number | null | undefined,
    now: number,
  ): number | null {
    if (schedule.endAt && now >= Date.parse(schedule.endAt)) return null;
    if (savedNextAt == null) return nextScheduleAt(schedule, now);
    if (savedNextAt > now) return savedNextAt;
    const currentMinute = Math.floor(now / 60_000) * 60_000;
    if (savedNextAt >= currentMinute) return savedNextAt;
    if (schedule.missed === "latest") {
      const latest = prevScheduleAt(schedule, now);
      if (latest !== null && latest >= savedNextAt) return latest;
    }
    return nextScheduleAt(schedule, now);
  }

  startup.signal.throwIfAborted();
  for (const agentId of new Set(config.scheduledAgents ?? [])) {
    const loaded = await loadAgent(config.definitionsRoot, agentId);
    for (const schedule of loaded.schedules ?? []) {
      const key = `${agentId}:${schedule.id}`;
      startup.signal.throwIfAborted();
      const saved = await cloudStore.getSchedule(agentId, schedule.id);
      const now = Date.now();
      const signature = createHash("sha256").update(JSON.stringify([
        storeNamespace, config.namespace ?? "dispatch", resolveProfileForAgent(agentId).name, resolveProfileForAgent(agentId).workspaceSync, schedule,
      ])).digest("hex");
      const changed = saved?.activeSignature && saved.activeSignature !== signature;
      const held = saved?.lastStatus === "held";
      const baseNext = review || held ? saved?.nextAt ?? null : resolveInitialScheduleNextAt(schedule, changed ? null : saved?.nextAt, now);
      const resume = saved?.lastStatus === "running" && saved.activeRunKey;
      const retain = resume || held;
      const state: CloudScheduleRecord = {
        agentId, scheduleId: schedule.id, nextAt: baseNext,
        lastRunAt: saved?.lastRunAt ?? null,
        lastStatus: !resume && saved?.lastStatus === "running" ? "interrupted" : saved?.lastStatus ?? null,
        lastError: saved?.lastError ?? null,
        activeRunKey: retain ? saved.activeRunKey : null,
        activeWorkerId: retain ? saved.activeWorkerId : null,
        activeTaskId: retain ? saved.activeTaskId : null,
        activeSignature: retain ? saved.activeSignature : signature,
      };
      startup.signal.throwIfAborted();
      if (review) {
        // A bootstrap handoff is not first activation or a schedule change.
        // Keep the original calendar and ownership intact through the hold.
        const occurrence = Number(saved?.activeRunKey?.split(":").at(-1));
        if (!saved || saved.activeSignature !== signature ||
            (saved.lastStatus === "running" && (!Number.isSafeInteger(occurrence) || occurrence <= 0 ||
              saved.activeRunKey !== `schedule:${key}:${occurrence}`)) ||
            (!retain && (saved.activeRunKey || saved.activeTaskId || saved.activeWorkerId))) {
          throw new Error("Startup review requires compatible saved schedules and occurrence keys.");
        }
      } else if (!held) await cloudStore.upsertSchedule(state);
      const entry = { key, agentId, schedule, state, signature };
      runtimeSchedules.set(key, entry);
      console.log(`Cloud Coordinator registered schedule ${key} (${schedule.cron} ${schedule.timezone}, missed=${schedule.missed}, next=${state.nextAt ? new Date(state.nextAt).toISOString() : "none"}).`);
    }
  }

  // All fallible setup precedes execution. Include input and Stops saved
  // while the reads were in flight. Re-read each key under its normal lock.
  startup.signal.throwIfAborted();
  for (const saved of await cloudStore.listRecoverableThreads()) {
    if (review && !ownsThread(saved)) {
      review.block("unverified recovery route or Stop");
    }
    startupThreads.add(saved.threadKey);
  }
  startup.signal.throwIfAborted();
  const recoverableHttp = await cloudStore.listRecoverableHttpChats();
  startup.signal.throwIfAborted();
  const boot = review?.boot;
  if (review) {
    if (!(await gatewayCheck).ok) review.block("gateway readiness");
    const settled = () => connected() && !slackEvents.size && !teamsEvents.size;
    const checkpoint = await review.wait(settled, boot => cloudStore.confirmStartup(boot));
    // No await from this check to the startup transition. A new envelope or
    // webhook invalidates approval even if it has already been saved.
    if (!settled()) throw new Error("Coordinator intake changed before release.");
    const now = Date.now();
    for (const { state, schedule } of runtimeSchedules.values()) {
      if (state.lastStatus !== "held") state.nextAt = resolveInitialScheduleNextAt(schedule, state.nextAt, now);
    }
    review.commit(checkpoint);
    review = undefined;
    console.log(`DISPATCH_STARTUP_RELEASED ${checkpoint}`);
  } else if (!connected()) throw new Error("Slack connection lost during coordinator startup.");
  startup.signal.removeEventListener("abort", abortSetup);
  starting = false;
  if (boot) {
    // Only after the synchronous release. Join cleanup before closing the
    // store; a missing receipt requires review on the next start, not replay.
    const cleanup = cloudStore.finishStartup(boot).catch(() => {
      console.error("Startup marker cleanup unconfirmed. Verify before the next start.");
    });
    resources.defer(() => cleanup);
  }
  for (const threadKey of startupThreads) {
    void serializeThread(threadKey, async () => {
      const record = await cloudStore.getThread(threadKey);
      if (!record || threadWorkers.has(threadKey)) return;
      try {
        await continueThread(record);
      } catch (error) {
        if (!(error as { workerFailureRecorded?: boolean } | null)?.workerFailureRecorded) {
          recordWorkerFailure({ kind: "startup-recovery", agent: record.agentId, threadKey, error: error instanceof Error ? error.message : String(error) });
        }
        throw error;
      }
    }).catch(() => {
      console.error(`Startup recovery pending for ${opaqueRoute(threadKey)}.`);
      retryThread(threadKey);
    });
  }
  startupThreads.clear();
  for (const record of recoverableHttp) {
    void serializeThread(record.threadKey, () => resumeHttp(record)).catch(error => {
      retryHttp(record);
      const message = error instanceof Error ? error.message : String(error);
      console.error(`HTTP chat recovery pending for ${opaqueRoute(record.threadKey)}.`);
      if (!(error as { workerFailureRecorded?: boolean } | null)?.workerFailureRecorded) {
        recordWorkerFailure({ kind: "startup-recovery", agent: record.agentId, threadKey: record.threadKey, error: message });
      }
    });
  }
  for (const entry of runtimeSchedules.values()) {
    if (entry.state.lastStatus === "running" && entry.state.activeRunKey) {
      void serializeThread(`schedule:${entry.key}`, () => reconcileSchedule(entry)).catch(() => retrySchedule(entry));
    }
  }
  for (const start of startPolling) start();
  if (runtimeSchedules.size > 0) {
    scheduleTimer = setInterval(() => {
      if (closing) return;
      const now = Date.now();
      for (const entry of runtimeSchedules.values()) {
        if (entry.state.nextAt === null || entry.state.nextAt > now) continue;
        void runScheduledEntry(entry).catch(err => console.error(`Schedule tick error for ${entry.key}:`, err));
      }
    }, 15_000);
  }

  replenishWarmPool();
  usage?.start();

  return {
    port: boundPort,
    origin: effectiveOrigin,
    ca: tlsMaterial?.ca,
    ...(boundTeamsWebhookPort !== undefined ? { teamsWebhookPort: boundTeamsWebhookPort } : {}),
    receiveThreadInput,
    admitSlackThread,
    withdrawSlackThread,
    requestSlackStop,
    async slackThreadStatus(connectionId: string, team: string, channel: string, thread: string, agent: string, receipt = false) {
      const threadKey = [connectionId, team, channel, thread].join(":");
      const value = await cloudStore.getThread(threadKey);
      if (await cloudStore.hasPendingHandoff(threadKey)) throw new SlackHandoffPending();
      if (!value) return null;
      if (value.transport !== "slack" || value.agentId !== agent || value.channelId !== channel ||
          value.teamId !== team || value.connectionId !== connectionId || value.threadTs !== thread) throw new Error("Unexpected Slack route.");
      if (receipt) requireRoute(value);
      return { active: value.active, cancelling: value.needsCancel, cancelledThrough: value.cancelledThrough,
        latest: value.input.timestamp, key: slackTail(value).key,
        ...(receipt && !value.active && !value.needsCancel
          ? value.activeWorkerId || value.activeTaskId || value.deferredInputs?.length
            ? { pending: true } : await readSlackReceipt(value)
          : {}) };
    },
    stopThread,
    receiveGoogleChatInput: (id: string, input: GoogleChatInput, ack?: () => Promise<unknown>) => receiveChatInput(id, input, ack),
    stopGoogleChatThread,
    receiveTeamsInput: (id: string, input: TeamsInput, ack?: () => Promise<unknown>) => receiveChatInput(id, input, ack),
    stopTeamsThread,
    triggerSchedule: async (agentId: string, scheduleId: string) => {
      const entry = runtimeSchedules.get(`${agentId}:${scheduleId}`);
      if (!entry) throw new Error(`Unknown schedule ${agentId}:${scheduleId}`);
      await runScheduledEntry(entry, true);
    },
    status: () => ({
      ready: ready(),
      activeThreads: threadWorkers.size,
      activeHttpChats: httpWorkers.size,
      warmWorkers: totalWarmWorkers(),
      workerProfiles: profileStatusSummary(),
      connectedWorkers: workersById.size,
      slackConnections: [...slackConns.keys()],
      slackStates: slackStates(),
      googleChatConnections: [...googleChatConns.keys()],
      teamsConnections: [...teamsConns.keys()],
      commandApi: Boolean(config.commandApi),
      schedules: getSchedulesStatus(),
      gateway: gatewayReadiness,
      ...(usage ? { usage: usage.status() } : {}),
      workerFailures: {
        countsByAgent: Object.fromEntries(workerFailureCountsByAgent),
        recent: recentWorkerFailures,
      },
    }),
    close: coordinatorClose(drain),
  };

  async function finishBinding(worker: ConnectedWorker, assignment: WorkerAssignment, remaining: () => number) {
    const { workerId, taskId, released } = worker;
    const { threadKey, agent, storePrefix } = assignment;
    if (!taskId) throw new Error("Missing shutdown task identity.");
    const schedule = assignment.kind === "schedule" ? assignment.schedule : undefined;
    const lock = schedule ? `schedule:${agent}:${schedule.id}` : threadKey;
    const verifyStopped = async () => {
      const status = await launcherCall(launcherForProfile(worker.profile).describe(taskId), remaining());
      if (status.stopped !== true || status.lastStatus !== "STOPPED") throw new Error("Worker termination unverified.");
    };
    return serializeThread(lock, async () => {
      const current = schedule ? await cloudStore.getSchedule(agent, schedule.id)
        : assignment.kind === "http-chat" ? await cloudStore.getHttpChat(assignment.chatId, true)
        : await cloudStore.getThread(threadKey, true);
      if (!current) throw new Error("Missing shutdown binding.");
      if (assignment.kind === "schedule" && "scheduleId" in current) await checkSchedulePrefix(assignment, current);
      if (current.activeWorkerId === null && current.activeTaskId === null) {
        if ((await cloudStore.listUnclosedSessionsForWorker(workerId)).length) {
          throw new Error("Unresolved worker session after disconnect.");
        }
        // A failed owner write can disconnect before assignment. If its cleanup
        // retry lost the race with shutdown, there was no checkpoint to release.
        if (released || worker.assignment || worker.storageIntents.size) return Boolean(released);
        if ("chatId" in current) {
          checkHttpRoute(current);
          if (current.threadKey !== threadKey) throw new Error("HTTP route changed at shutdown.");
          await checkHttpSessions(current);
        } else if ((await cloudStore.listUnclosedSessionsForThread(threadKey)).length ||
                   (await PostgresStorage.listUnclosedSessions(pgOptions, storePrefix)).length) {
          throw new Error("Unresolved shutdown session.");
        }
        await verifyStopped();
        return true;
      }
      if (current.activeWorkerId !== workerId || current.activeTaskId !== taskId || current.agentId !== agent ||
          ("threadKey" in current ? current.threadKey !== threadKey || current.storePrefix !== storePrefix
            : current.activeRunKey !== threadKey || current.activeSignature !==
              (assignment.kind === "schedule" && assignment.receiptOnly ? null : runtimeSchedules.get(`${agent}:${current.scheduleId}`)?.signature))) {
        throw new Error("Worker binding changed at shutdown.");
      }
      let sessions: UnclosedWorkerSession[];
      if ("chatId" in current) {
        checkHttpRoute(current);
        await nativeHttpChat(pgOptions, namespace, current);
        sessions = await checkHttpSessions(current);
      } else {
        if ("threadKey" in current) requireRoute(current);
        sessions = await cloudStore.listUnclosedSessionsForThread(threadKey);
        if (sessions.some(s => s.workerId !== workerId || s.taskId !== taskId || !s.storeId.startsWith(`${storePrefix}:`))) {
          throw new Error("Unrecognized storage owner at shutdown.");
        }
      }
      if (!released) {
        // A stop request is not proof. Programs also need the process-tree
        // fence in reconcileSchedule; never clear those pointers here.
        if (schedule && "command" in schedule) throw new Error("Program still requires reconciliation.");
        await verifyStopped();
        await retireSessions(sessions);
      } else if (sessions.length) throw new Error("Released worker still owns storage.");
      current.activeWorkerId = null;
      current.activeTaskId = null;
      if ("scheduleId" in current) await cloudStore.upsertSchedule(current);
      else if ("chatId" in current) await cloudStore.upsertHttpChat(current);
      else await cloudStore.upsertThread(current);
      return Boolean(released);
    });
  }

  async function drain(remaining: () => number) {
    closing = true;
    // An assigned worker can disconnect during intake grace, before the close RPC.
    const workers = [...workersById.values()];
    const bindings = [...workers, ...pendingBindings.values()];
    const unoffered = new Set<string>();
    const shutdown: Promise<unknown>[] = [...launches];
    for (const profile of profiles.values()) {
      for (const pending of profile.unoffered) {
        clearTimeout(pending.launchCheck);
        pendingTokens.delete(pending.token);
        unoffered.add(pending.token);
        workersByToken.get(pending.token)?.ws.terminate();
        if (pending.taskId !== undefined) shutdown.push(stopUnoffered(profile, pending));
      }
    }
    const launched = Promise.allSettled(shutdown);
    // Commands and upgrades are sealed, but assigned workers can still need
    // a fresh authenticated HTTP connection for a file or model request.
    const closeListener = (listener?: typeof server) => new Promise<void>(resolve => {
      if (listener?.listening) listener.close(() => resolve());
      else resolve();
    });
    const closed = [healthServer, commandServer, teamsWebhookServer].map(closeListener);
    if (starting) closed.push(closeListener(server));
    readinessAbort.abort();
    const { accepted, sockets } = slackClose ??= stopSlack();
    if (scheduleTimer) clearInterval(scheduleTimer);
    for (const timer of threadRetries.values()) clearTimeout(timer);
    threadRetries.clear();
    for (const activeStartup of activeStartupProgress.values()) activeStartup.cancel();
    activeStartupProgress.clear();
    for (const profile of profiles.values()) {
      clearTimeout(profile.warmRetry);
      for (const [, waiter] of profile.waitingForWorker) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Coordinator closing."));
      }
      profile.waitingForWorker.clear();
    }
    for (const conn of googleChatConns.values()) conn.abort.abort();
    const grace = delay(Math.min(10_000, remaining()), undefined, { ref: false });
    const intakeClosed = Promise.allSettled([
      sockets,
      ...teamsEvents,
      ...[...googleChatConns.values()].map(c => c.polling),
      ...threadLocks.values(),
    ]);
    await Promise.race([intakeClosed, grace]);
    // Suspend connected workers and close their stores cleanly while WSS is still open.
    const suspended = await Promise.allSettled(
      workers.map(async w => {
        if (unoffered.has(w.token)) return;
        if (w.released) return w.ws.close();
        if (!w.assignment && w.ws.readyState === WebSocket.CLOSED) return;
        w.stoppedByCoordinator = true;
        w.closedCleanly = true;
        try {
          if (w.supportsClose) {
            await callWorker(w, { type: "close" }, remaining());
          } else if (w.taskId) {
            // Older workers already handle launcher SIGTERM by closing their native stores.
            const disconnected = new Promise<void>(resolve => {
              if (w.ws.readyState === WebSocket.CLOSED) resolve();
              else w.ws.once("close", () => resolve());
            });
            await launcherCall(launcherForProfile(w.profile).stop(w.taskId, "Coordinator shutdown"), remaining());
            await Promise.race([disconnected, delay(remaining(), undefined, { ref: false })]);
          }
        } catch (error) {
          // A worker finishing independently can release before the RPC disconnects.
          if (!w.released) {
            console.error(`Worker ${w.workerId} failed to acknowledge shutdown.`);
            throw error;
          }
        } finally {
          w.ws.close();
          if (w.supportsClose && w.taskId && !w.released) {
            await launcherCall(launcherForProfile(w.profile).stop(w.taskId, "Coordinator shutdown"), remaining());
          }
        }
      }),
    );
    await new Promise<void>(r => wss.close(() => r()));
    if (!starting) closed.push(closeListener(server));
    // The grace period bounds worker suspension delay, not the storage fence.
    const force = setTimeout(() => {
      for (const socket of connections) socket.destroy();
    }, Math.min(1_000, remaining())).unref();
    await Promise.all(closed);
    clearTimeout(force);
    const [, receivers] = await Promise.all([accepted, sockets]);
    await intakeClosed;
    await Promise.allSettled(commands);
    await Promise.allSettled(threadLocks.values());
    await Promise.allSettled(startupNotices);
    await Promise.allSettled([...pendingStorage.values()].flatMap(calls => [...calls]));

    // Read back even successful releases. A binding can commit after disconnect,
    // and a failed owner-clear write has no retry once shutdown starts.
    const reconciled = await Promise.allSettled(bindings.map(w => !w.binding || finishBinding(w, w.binding, remaining)));
    await resources.disposeAsync();
    if (reconciled.some(result => result.status === "rejected")) throw new Error("Worker ownership unresolved at shutdown.");
    if (reconciled.some(result => result.status === "fulfilled" && !result.value) || suspended.some(result => result.status === "rejected")) {
      throw new Error("Worker shutdown incomplete.");
    }
    if ((await launched).some(result => result.status === "rejected")) throw new Error("Worker launch unresolved at shutdown.");
    if (receivers.some(result => result.status === "rejected")) throw new Error("Slack shutdown incomplete.");
  }
}
