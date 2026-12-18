import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { BudgetDenied, type CloudUsageConfig } from "./cloud-usage.js";
import { managedPassword } from "./database-secret.js";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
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
import { conversationalInterval, inspectSlackEvent, parseSlackBotMentions, type SlackApiMethod, type SlackConfig, type SlackThreadInput } from "@dispatch/slack";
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
  interaction as parseTeamsInteraction,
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
import { CloudCoordinatorStore, type CloudHttpChatRecord, type CloudScheduleRecord, type CloudThreadRecord, type SlackThreadRouteRecord } from "./cloud-store.js";
import { resolveTlsMaterial, type TlsConfig } from "./cloud-tls.js";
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
  createdAt: number;
}

interface ConnectedWorker {
  workerId: string;
  token: string;
  profile: string;
  taskId?: string;
  ws: WebSocket;
  assignment?: WorkerAssignment;
  allowedMcpServers: Set<string>;
  supportsClose: boolean;
  supportsRecovery?: boolean;
  released?: boolean;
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
  warmLaunching: Set<string>;
  waitingForWorker: Map<string, { resolve(w: ConnectedWorker): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>;
}

interface SlackConnectionRuntime {
  id: string;
  config: SlackConfig;
  botUserId: string;
  botToken?: string;
  webClient: WebClient;
  socket?: SocketModeClient;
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

/**
 * Long-term company-neutral Dispatch Cloud Coordinator:
 * - Owns PostgreSQL storage (layout 2), Slack Socket Mode connections, inference gateway authentication, and shared MCP servers.
 * - Spawns isolated per-thread ECS Fargate (or local) workers with zero privileged credentials.
 * - Keeps an optional outbound-connected warm spare pool for sub-second cold starts and bursts horizontally without limits.
 * - Recovers crashed/OOM workers safely by verifying task termination (ECS DescribeTasks lastStatus=STOPPED) before retiring remote sessions.
 */
export async function startCloudCoordinator(config: CloudCoordinatorConfig) {
  const storeNamespace = config.storeNamespace ?? "cloud";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(storeNamespace)) {
    throw new Error("storeNamespace must be lowercase alphanumeric/hyphen.");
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
  const cloudStore = await CloudCoordinatorStore.open(pgOptions);
  const authorizedPrefixes = new Set<string>();
  const storageService = new PostgresStorageService(pgOptions, id => {
    const match = /^([a-z][a-z0-9-]+):([A-Za-z0-9._-]+)(?::chat:([1-9][0-9]{0,15}))?$/.exec(id);
    return !!match && authorizedPrefixes.has(match[1]!);
  });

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
  const mcpBridge = await CloudMcpBridge.open(config.mcpServers, config.definitionsRoot, !!usage);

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
    warmLaunching: new Set(),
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
      warmLaunching: new Set(),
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
      [...profiles.values()].map(p => [p.name, { warmWorkers: p.warmPool.length, launching: p.warmLaunching.size }]),
    );

  // 6. Setup TLS / HTTP server for Worker WSS + Model Proxy
  const listenHost = config.listen.host ?? "0.0.0.0";
  const insecureLoopback = Boolean(config.listen.allowInsecureLoopback);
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
  const threadLocks = new Map<string, Promise<unknown>>();
  const threadRetries = new Map<string, NodeJS.Timeout>();
  const threadRetryDelay = new Map<string, number>();
  const activeStartupProgress = new Map<string, { latestPendingTs: string; cancel: () => void }>();
  // A receipt lives only until this thread's pending inputs are admitted or cancelled.
  type StartupReceipt = { key: string; sentAt?: number };
  const startupReceipts = new Map<string, StartupReceipt>();
  const slackConns = new Map<string, SlackConnectionRuntime>();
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
  }
  const runtimeSchedules = new Map<string, RuntimeScheduleEntry>();
  let scheduleTimer: ReturnType<typeof setInterval> | undefined;
  let closing = false;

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
    // Every durable claim needs an exact registered owner. An open intent may
    // outlive its claim, but can only be reconciled by the normal owner fence.
    const sessions = await cloudStore.listUnclosedSessionsForThread(record.threadKey);
    const open = await PostgresStorage.listUnclosedSessions(pgOptions, record.storePrefix);
    const base = storeIdFor(record.storePrefix, record.agentId);
    if ((record.activeWorkerId === null) !== (record.activeTaskId === null) ||
        (record.activeWorkerId && workersById.has(record.activeWorkerId)) ||
        open.some(o => !sessions.some(s => s.storeId === o.storeId && s.sessionId === o.sessionId)) ||
        sessions.some(s => s.workerId !== record.activeWorkerId || s.taskId !== record.activeTaskId ||
          (s.storeId !== base && !s.storeId.startsWith(`${base}:chat:`)))) {
      conflict("Unrecognized HTTP conversation session. Reconcile the original owner.");
    }
    if (!record.activeTaskId) return native;
    const { launcher } = resolveProfileForAgent(record.agentId);
    if (record.creatingNamespace !== undefined) {
      const status = await launcherCall(launcher.describe(record.activeTaskId));
      if (!status.stopped || status.lastStatus === "MISSING") conflict("Cannot verify that the previous HTTP worker stopped.");
    }
    await fenceOwner(record, launcher);
    return nativeHttpChat(pgOptions, namespace, record, send);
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
    if (!worker.supportsRecovery || !worker.taskId) {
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
      creating: record.creatingNamespace !== undefined,
      stopBeforeResume: record.needsCancel,
      observeOnly: !record.active,
      gatewayAliases: aliasesFor(record.agentId),
      mcpTools,
      idleMs: profile.idleMs,
      namespace: config.namespace,
      ...(profile.workspaceSync ? { workspaceSync: profile.workspaceSync } : {}),
    };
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

  const healthPayload = () =>
    JSON.stringify({
      ok: true,
      slackConnections: [...slackConns.keys()],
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
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(healthPayload());
      return;
    }
    if (req.url === "/v1/commands" && config.commandApi && !config.commandApi.port && !config.healthPort) {
      void handleCommandApi(req, res);
      return;
    }
    if (req.url?.startsWith("/model/v1/")) {
      void handleModelProxy(req, res);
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

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(config.listen.port, listenHost, () => resolveListen());
  });

  const boundPort = (server.address() as { port: number }).port;
  const effectiveOrigin =
    config.publicOrigin ?? `${tlsMaterial ? "https" : "http"}://127.0.0.1:${boundPort}`;

  let healthServer: ReturnType<typeof createHttpServer> | undefined;
  let commandServer: ReturnType<typeof createHttpServer> | undefined;
  const commandOnHealth = Boolean(config.commandApi && config.healthPort && (!config.commandApi.port || config.commandApi.port === config.healthPort));
  if (config.healthPort) {
    healthServer = createHttpServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(healthPayload());
      } else if (commandOnHealth && req.url === "/v1/commands") {
        void handleCommandApi(req, res);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolveHealth, rejectHealth) => {
      healthServer!.once("error", rejectHealth);
      healthServer!.listen(config.healthPort!, config.healthHost ?? "0.0.0.0", () => resolveHealth());
    });
  }
  if (config.commandApi?.port && !commandOnHealth) {
    commandServer = createHttpServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(healthPayload());
      } else if (req.url === "/v1/commands") {
        void handleCommandApi(req, res);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolveCmd, rejectCmd) => {
      commandServer!.once("error", rejectCmd);
      commandServer!.listen(config.commandApi!.port!, config.commandApi!.host ?? "0.0.0.0", () => resolveCmd());
    });
  }

  // Run time-bounded gateway readiness inspection off the liveness startup path.
  void checkGatewayReadiness();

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
      | { type: "close" },
    timeoutMs = 60_000,
  ): Promise<unknown> {
    return new Promise((resolveCall, rejectCall) => {
      if (worker.ws.readyState !== WebSocket.OPEN) {
        rejectCall(new Error("Worker WebSocket is not open."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        // A timeout is not an admission boundary. Keep HTTP commands fenced
        // until their late result or the owner's actual disconnect.
        if (msg.type !== "http-command") worker.pendingCalls.delete(id);
        rejectCall(new Error(`Worker RPC ${msg.type} timed out.`));
      }, timeoutMs);
      worker.pendingCalls.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      sendToWorker(worker, { ...msg, id } as CoordinatorToWorkerMessage);
    });
  }

  async function launchWorkerProcess(
    profile: ProfileRuntime,
    mode: "warm" | "direct",
    reservedThreadKey?: string,
  ): Promise<string> {
    const workerId = `w-${randomUUID().slice(0, 12)}`;
    const token = randomBytes(32).toString("hex");
    const pending: PendingToken = { workerId, token, profile: profile.name, mode, reservedThreadKey, createdAt: Date.now() };
    pendingTokens.set(token, pending);
    if (mode === "warm") profile.warmLaunching.add(workerId);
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
      pending.taskId = launched.taskId;
      // If the worker already connected while RunTask was returning (fast local spawn), attach taskId now.
      const connected = workersById.get(workerId);
      if (connected) connected.taskId = launched.taskId;
      return workerId;
    } catch (error) {
      pendingTokens.delete(token);
      profile.warmLaunching.delete(workerId);
      throw error;
    }
  }

  function replenishWarmPool(targetProfile?: ProfileRuntime) {
    if (closing) return;
    const targets = targetProfile ? [targetProfile] : [...profiles.values()];
    for (const profile of targets) {
      if (profile.warmPoolSize <= 0) continue;
      const deficit = profile.warmPoolSize - (profile.warmPool.length + profile.warmLaunching.size);
      for (let i = 0; i < deficit; i++) {
        void launchWorkerProcess(profile, "warm").catch(error => {
          console.error(
            `Failed to launch warm spare worker (${profile.name}):`,
            error instanceof Error ? error.message : String(error),
          );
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
    if (status.stopped) return status;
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
      for (const s of group) {
        authorizedPrefixes.add(s.storeId.split(":")[0]!);
        await storageService.retireRemoteSession(s.storeId, s.sessionId, { openIntent: true });
        await cloudStore.recordSessionClosed(s.workerId, s.storeId, s.sessionId);
      }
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
    if ("chatId" in record) await cloudStore.upsertHttpChat(record);
    else await cloudStore.upsertThread(record);
  }

  async function sendAssignment(worker: ConnectedWorker, assignment: WorkerAssignment) {
    if (closing || worker.closedCleanly || worker.ws.readyState !== WebSocket.OPEN || !worker.taskId) {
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

  async function buildAssignment(record: CloudThreadRecord): Promise<SlackWorkerAssignment | GoogleChatWorkerAssignment | TeamsWorkerAssignment> {
    const profile = resolveProfileForAgent(record.agentId);
    const mcpServerNames = await getAgentMcpServers(record.agentId);
    const mcpTools = mcpBridge.describe(mcpServerNames);
    authorizedPrefixes.add(record.storePrefix);
    if (record.transport === "google-chat") {
      const conn = googleChatConns.get(record.connectionId);
      if (!conn) throw new Error(`Unknown Google Chat connection ${record.connectionId}`);
      return {
        kind: "google-chat",
        assignmentId: randomUUID(),
        threadKey: record.threadKey,
        connectionId: record.connectionId,
        storePrefix: record.storePrefix,
        agent: record.agentId,
        thread: record.input as GoogleChatInput,
        googleChatConfig: conn.config,
        cancelPending: record.needsCancel,
        gatewayAliases: aliasesFor(record.agentId),
        mcpTools,
        idleMs: profile.idleMs,
        namespace: config.namespace,
        ...(profile.workspaceSync ? { workspaceSync: profile.workspaceSync } : {}),
      };
    }
    if (record.transport === "teams") {
      const conn = teamsConns.get(record.connectionId);
      if (!conn) throw new Error(`Unknown Teams connection ${record.connectionId}`);
      const thread = record.input as TeamsInput;
      return {
        kind: "teams",
        assignmentId: randomUUID(),
        threadKey: record.threadKey,
        connectionId: record.connectionId,
        storePrefix: record.storePrefix,
        agent: record.agentId,
        thread,
        teamsConfig: teamsThreadConfig(conn.config, { ...thread, agent: record.agentId }),
        ...(conn.serviceUrlOptions ? { serviceUrlOptions: conn.serviceUrlOptions } : {}),
        cancelPending: record.needsCancel,
        gatewayAliases: aliasesFor(record.agentId),
        mcpTools,
        idleMs: profile.idleMs,
        namespace: config.namespace,
        ...(profile.workspaceSync ? { workspaceSync: profile.workspaceSync } : {}),
      };
    }
    const conn = slackConns.get(record.connectionId);
    if (!conn) throw new Error(`Unknown Slack connection ${record.connectionId}`);
    return {
      kind: "slack",
      assignmentId: randomUUID(),
      threadKey: record.threadKey,
      connectionId: record.connectionId,
      storePrefix: record.storePrefix,
      agent: record.agentId,
      thread: record.input as SlackThreadInput,
      slackConfig: conn.config,
      cancelPending: record.needsCancel,
      gatewayAliases: aliasesFor(record.agentId),
      mcpTools,
      idleMs: profile.idleMs,
      namespace: config.namespace,
      ...(profile.workspaceSync ? { workspaceSync: profile.workspaceSync } : {}),
    };
  }

  async function assignWorkerToThread(worker: ConnectedWorker, record: CloudThreadRecord): Promise<ConnectedWorker> {
    if (!worker.taskId || !worker.supportsRecovery || (record.needsCancel && !worker.supportsClose)) {
      worker.stoppedByCoordinator = true;
      if (worker.taskId) await launcherCall(launcherForProfile(worker.profile).stop(worker.taskId, "Recovery requires an upgraded worker")).catch(() => {});
      worker.ws.close();
      throw new Error("Waiting for a worker that supports native recovery.");
    }
    const assignment = await buildAssignment(record);
    assignment.resumeOnly = !record.deferredInputs?.length;
    worker.assignment = assignment;
    worker.allowedMcpServers = new Set(assignment.mcpTools.map(t => t.server));
    threadWorkers.set(record.threadKey, worker);
    record.activeWorkerId = worker.workerId;
    record.activeTaskId = worker.taskId;
    await cloudStore.upsertThread(record);
    await sendAssignment(worker, assignment);
    return worker;
  }

  async function acquireWorkerForThread(record: CloudThreadRecord): Promise<ConnectedWorker> {
    const existing = threadWorkers.get(record.threadKey);
    if (existing && existing.ws.readyState === WebSocket.OPEN && !existing.closedCleanly) return existing;

    if (record.transport === "slack") {
      const connection = slackConns.get(record.connectionId)?.config;
      const thread = record.input as SlackThreadInput;
      const route = thread.direct ? connection?.directMessagesAgent : connection?.channels[thread.channel] ?? connection?.channels["*"];
      if (!connection || connection.teamId !== record.teamId || thread.team !== record.teamId ||
          thread.channel !== record.channelId || thread.thread !== record.threadTs || thread.agent !== record.agentId ||
          (typeof route === "string" ? route : route?.agent) !== record.agentId ||
          (Array.isArray(connection.allowedUsers) && !connection.allowedUsers.includes(thread.user))) {
        throw new Error("The saved Slack route is no longer authorized.");
      }
    }
    const profile = resolveProfileForAgent(record.agentId);
    // Cold-startup status and durable progress apply only to genuinely pending,
    // uncancelled user inputs, never to recovery of sleeping or already-delivered threads.
    const pendingInputs = record.transport === "slack" && record.active && !record.needsCancel
      ? (record.deferredInputs ?? []).filter((item): item is SlackThreadInput => item.timestamp > record.cancelledThrough)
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

    let startupController: { latestPendingTs: string; cancel: () => void } | undefined;
    if (teamsConn && pendingTeamsInput) {
      const latestPendingTs = pendingTeamsInputs.reduce(
        (max, item) => (item.timestamp > max ? item.timestamp : max),
        pendingTeamsInput.timestamp,
      );
      startupController = { latestPendingTs, cancel: cancelStartupProgress };
      activeStartupProgress.set(record.threadKey, startupController);
    } else if (slackConn && pendingInput) {
      const latestPendingTs = pendingInputs.reduce(
        (max, item) => (item.timestamp > max ? item.timestamp : max),
        pendingInput.timestamp,
      );
      startupController = { latestPendingTs, cancel: cancelStartupProgress };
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
            receipt.sentAt = Date.now();
            stampPendingAdmittedAt(receipt.sentAt);
            try {
              await slackConn.webClient.chat.postMessage({
                channel: record.channelId, thread_ts: record.threadTs, text,
                blocks: [{ type: "markdown", text }], parse: "none", mrkdwn: false,
                unfurl_links: false, unfurl_media: false,
                metadata: { event_type: `${config.namespace ?? "dispatch"}_agent_reply`, event_payload: { delivery: startupHash } },
              });
            } catch {
              delete receipt.sentAt;
              return;
            }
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
            if (!isStartupAborted()) void postCheckpoint().catch(() => {});
          }, Math.max(1_000, due - Date.now()));
          progressTimer.unref?.();
        }
      }
    }

    const onColdLaunch = teamsConn && pendingTeamsInput
      ? () => {
          if (isStartupAborted()) return;
          const teamsStartupKey = createHash("sha256")
            .update(`teams-startup:${record.threadKey}:${pendingTeamsInput.key}`)
            .digest("hex");
          const previous = startupReceipts.get(record.threadKey);
          const receipt: StartupReceipt = previous?.key === teamsStartupKey ? previous : { key: teamsStartupKey };
          startupReceipts.set(record.threadKey, receipt);
          if (teamsConn.warmUpMessage !== false && !receipt.sentAt) {
            receipt.sentAt = Date.now();
            void teamsConn.api
              .sendMessage(
                pendingTeamsInput.serviceUrl,
                pendingTeamsInput.conversationId,
                teamsConn.warmUpMessage,
                pendingTeamsInput.activityId,
                pendingTeamsInput.botId,
              )
              .catch(() => {
                delete receipt.sentAt;
              });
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
      // Ensure any previous crashed/orphaned worker for this thread is provably STOPPED & retired before launching replacement.
      await fenceOwner(record, profile.launcher);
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
    if (closing || req.url?.split("?")[0] !== "/cloud-worker") {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const pending = consumePendingToken(req.headers.authorization);
    if (!pending) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const workerProfile = profiles.get(pending.profile) ?? defaultProfile;
      workerProfile.warmLaunching.delete(pending.workerId);
      const worker: ConnectedWorker = {
        workerId: pending.workerId,
        token: pending.token,
        profile: workerProfile.name,
        taskId: pending.taskId,
        ws,
        allowedMcpServers: new Set(),
        supportsClose: false,
        closedCleanly: false,
        stoppedByCoordinator: false,
        assignFailed: false,
        pendingCalls: new Map(),
      };
      workersById.set(worker.workerId, worker);
      workersByToken.set(worker.token, worker);

      ws.on("message", async raw => {
        let msg: WorkerToCoordinatorMessage;
        try {
          msg = JSON.parse(String(raw)) as WorkerToCoordinatorMessage;
        } catch {
          return;
        }
        try {
          if (msg.type === "ready-pool") {
            worker.supportsClose = Boolean(msg.gracefulClose);
            worker.supportsRecovery = Boolean(msg.recovery);
            // Check if a thread launched this worker directly or is waiting for one in the SAME profile
            const reservedKey = pending.reservedThreadKey;
            if (reservedKey && workerProfile.waitingForWorker.has(reservedKey)) {
              const waiter = workerProfile.waitingForWorker.get(reservedKey)!;
              workerProfile.waitingForWorker.delete(reservedKey);
              clearTimeout(waiter.timer);
              waiter.resolve(worker);
              return;
            }
            // Otherwise if any thread is waiting in the SAME profile, hand it over immediately
            const nextWaiter = workerProfile.waitingForWorker.entries().next();
            if (!nextWaiter.done) {
              const [k, waiter] = nextWaiter.value;
              workerProfile.waitingForWorker.delete(k);
              clearTimeout(waiter.timer);
              waiter.resolve(worker);
              return;
            }
            workerProfile.warmPool.push(worker);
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
          if (worker.assignment?.kind === "http-chat" &&
              (msg.type === "storage" || msg.type === "artifact-put" || msg.type === "artifact-get") &&
              (msg.agent !== worker.assignment.agent || (worker.assignment.creating && msg.chat !== undefined && String(msg.chat) !== "1"))) {
            throw new Error("Store outside assigned HTTP conversation.");
          }
          if (msg.type === "storage") {
            const assignment = worker.assignment;
            if (!assignment) throw new Error("Unassigned worker storage request.");
            if (msg.chat !== undefined && !chatNumber(msg.chat)) throw new Error("Invalid chat store identifier.");
            const fullStoreId = storeIdFor(assignment.storePrefix, msg.agent, msg.chat);
            const pending = pendingStorage.get(assignment.threadKey) ?? new Set<Promise<void>>();
            pendingStorage.set(assignment.threadKey, pending);
            const call = (async () => {
              const sessionId = (msg.request as { session?: string }).session;
              if (msg.request.method === "open" && sessionId) {
                await cloudStore.recordSessionOpen(worker.workerId, fullStoreId, sessionId, worker.taskId ?? null, assignment.threadKey);
              }
              // The registration survives a disconnect even if this open was a replay.
              if (assignment.kind === "http-chat" && msg.request.method === "open" && worker.ws.readyState !== WebSocket.OPEN) return;
              const reply = await storageService.request(fullStoreId, msg.request);
              if (msg.request.method === "close" && reply.status === "ok" && sessionId) {
                await cloudStore.recordSessionClosed(worker.workerId, fullStoreId, sessionId);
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
            worker.released = true;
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
              if (current.activeWorkerId === worker.workerId && !current.needsCancel && current.input.key === msg.key && !current.deferredInputs?.length) {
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
        const assignment = worker.assignment;
        if (!assignment) return;
        const key = assignment.threadKey;
        if (assignment.kind === "schedule") {
          const entry = runtimeSchedules.get(`${assignment.agent}:${assignment.schedule.id}`);
          if (entry) void serializeThread(`schedule:${entry.key}`, async () => {
            if (entry.state.activeRunKey !== key || entry.state.activeWorkerId !== worker.workerId) return;
            if (worker.released) await saveSchedule(entry, { activeWorkerId: null, activeTaskId: null });
            if ("command" in entry.schedule) await reconcileSchedule(entry);
            else retrySchedule(entry);
          }).catch(() => retrySchedule(entry));
          return;
        }
        const http = assignment.kind === "http-chat";
        if (http) {
          if (httpWorkers.get(assignment.chatId) === worker) httpWorkers.delete(assignment.chatId);
        } else if (threadWorkers.get(key) === worker) threadWorkers.delete(key);
        const retry = () => http ? retryHttp(assignment) : retryThread(key);
        void serializeThread(key, async () => {
          if (http) {
            const current = await cloudStore.getHttpChat(assignment.chatId);
            if (!current || current.activeWorkerId !== worker.workerId) return;
            if (worker.released) await cloudStore.upsertHttpChat({ ...current, activeTaskId: null, activeWorkerId: null });
            if (current.active || current.needsCancel) retry();
          } else {
            const current = await cloudStore.getThread(key);
            if (!current || current.activeWorkerId !== worker.workerId) return;
            if (worker.released) await cloudStore.upsertThread({ ...current, activeTaskId: null, activeWorkerId: null });
            if (current.active || current.needsCancel) retry();
          }
        }).catch(retry);
      });
    });
  });

  async function receiveThreadInput(connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    await admitSlackThread(connectionId, input, acknowledge);
  }

  async function admitSlackThread(connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<boolean> {
    const threadKey = `${connectionId}:${input.team}:${input.channel}:${input.thread}`;
    const stampedInput: SlackThreadInput = { ...input, admittedAt: input.admittedAt ?? Date.now() };
    return serializeThread(threadKey, async () => {
      const existing = await cloudStore.getThread(threadKey);
      const existingInput = existing?.input as SlackThreadInput | undefined;
      const nextInput = existingInput ? { ...stampedInput, agent: existingInput.agent, profile: existingInput.profile } : stampedInput;
      const record: CloudThreadRecord = existing
        ? { ...existing, input: existing.input.timestamp > nextInput.timestamp ? existing.input : nextInput, active: true }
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
      return admitThreadInput(record, nextInput, acknowledge);
    });
  }

  async function receiveGoogleChatInput(connectionId: string, input: GoogleChatInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    const threadKey = `gchat:${connectionId}:${input.project}:${input.space}:${input.thread}`;
    await serializeThread(threadKey, async () => {
      const existing = await cloudStore.getThread(threadKey);
      const nextInput = existing ? { ...input, agent: existing.input.agent } : input;
      const record: CloudThreadRecord = existing
        ? { ...existing, input: existing.input.timestamp > nextInput.timestamp ? existing.input : nextInput, active: true }
        : {
            threadKey,
            transport: "google-chat",
            connectionId,
            teamId: input.project,
            channelId: input.space,
            threadTs: input.thread,
            agentId: input.agent,
            storePrefix: threadStorePrefix(storeNamespace, threadKey),
            active: true,
            needsCancel: false,
            cancelledThrough: "",
            streams: {},
            input,
            activeWorkerId: null,
            activeTaskId: null,
          };
      await admitThreadInput(record, nextInput, acknowledge);
    });
  }

  async function receiveTeamsInput(connectionId: string, input: TeamsInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    const threadKey = `teams:${connectionId}:${input.tenantId}:${input.conversationId}`;
    await serializeThread(threadKey, async () => {
      const existing = await cloudStore.getThread(threadKey);
      const nextInput = existing ? { ...input, agent: existing.input.agent } : input;
      const record: CloudThreadRecord = existing
        ? { ...existing, input: existing.input.timestamp > nextInput.timestamp ? existing.input : nextInput, active: true }
        : {
            threadKey,
            transport: "teams",
            connectionId,
            teamId: input.tenantId,
            channelId: input.channelId,
            threadTs: input.conversationId,
            agentId: input.agent,
            storePrefix: threadStorePrefix(storeNamespace, threadKey),
            active: true,
            needsCancel: false,
            cancelledThrough: "",
            streams: {},
            input,
            activeWorkerId: null,
            activeTaskId: null,
          };
      await admitThreadInput(record, nextInput, acknowledge);
    });
  }

  async function admitThreadInput(record: CloudThreadRecord, input: CloudThreadRecord["input"], acknowledge?: () => Promise<unknown>): Promise<boolean> {
    if (input.timestamp <= record.cancelledThrough) {
      await acknowledge?.();
      return false;
    }
    const pending = record.deferredInputs ??= [];
    if (!pending.some(item => item.key === input.key)) pending.push(input);
    await cloudStore.upsertThread(record);
    await acknowledge?.().catch(error => console.error("Could not acknowledge a saved input:", error));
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
    if (!record.active) return;
    const worker = await acquireWorkerForThread(record);
    // Only an unacknowledged handoff needs admission; otherwise resume the native store.
    const inputs = record.deferredInputs ?? [];
    for (const input of inputs) {
      if (input.timestamp <= record.cancelledThrough) continue;
      if (record.transport === "google-chat") {
        await callWorker(worker, { type: "receive-google-chat", input: input as GoogleChatInput });
      } else if (record.transport === "teams") {
        await callWorker(worker, { type: "receive-teams", input: input as TeamsInput });
      } else {
        await callWorker(worker, { type: "receive", input: input as SlackThreadInput });
      }
    }
    if (record.deferredInputs?.length) {
      // If interrupted before this write, the transport resubmits with the same native request keys.
      record.deferredInputs = [];
      await cloudStore.upsertThread(record);
      startupReceipts.delete(record.threadKey);
    }
  }

  async function continueThread(record: CloudThreadRecord): Promise<void> {
    if (record.needsCancel) {
      const input = record.stopInput ?? {
        ...record.input,
        timestamp: record.cancelledThrough || record.input.timestamp,
        key: `${record.input.key}:stop:${record.cancelledThrough}`,
      };
      if (record.transport === "google-chat") {
        await applyGoogleChatStop(record.threadKey, record.connectionId, input as GoogleChatInput);
      } else if (record.transport === "teams") {
        await applyTeamsStop(record.threadKey, record.connectionId, input as TeamsInput);
      } else {
        await applySlackStop(record.threadKey, record.connectionId, input as SlackThreadInput);
      }
      return;
    }
    await deliverActiveThread(record);
  }

  function retryWork(key: string, operation: () => Promise<void>, keepDelay = false) {
    if (closing || threadRetries.has(key)) return;
    const waitMs = Math.min((threadRetryDelay.get(key) ?? 2_500) * 2, 300_000);
    threadRetryDelay.set(key, waitMs);
    const timer = setTimeout(() => {
      threadRetries.delete(key);
      if (closing) return;
      void serializeThread(key, operation).then(() => {
        if (!keepDelay && !threadRetries.has(key)) threadRetryDelay.delete(key);
      }).catch(error => {
        console.error(`Recovery pending for ${opaqueRoute(key)}.`);
        retryWork(key, operation, keepDelay);
      });
    }, waitMs);
    timer.unref();
    threadRetries.set(key, timer);
  }

  function retryThread(threadKey: string) {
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
    if (worker) {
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
    if (!cancelledNative && !closing) {
      try {
        const profile = resolveProfileForAgent(record.agentId);
        await fenceOwner(record, profile.launcher);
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
    if (typeof webClient.conversations?.replies !== "function") return { status: "missing" };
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
        if (!next || seen.has(next)) break;
        seen.add(next);
        cursor = next;
      } while (cursor);
    } catch {
      return { status: "error" };
    }
    return shouldStop?.() ? { status: "aborted" } : { status: "missing" };
  }

  async function hasSlackStopDelivery(
    webClient: WebClient,
    channel: string,
    thread: string,
    deliveryHash: string,
  ): Promise<boolean> {
    return (await findSlackDelivery(webClient, channel, thread, deliveryHash)).status === "found";
  }

  async function stopGoogleChatThread(connectionId: string, input: GoogleChatInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    const threadKey = `gchat:${connectionId}:${input.project}:${input.space}:${input.thread}`;
    await serializeThread(threadKey, () => applyGoogleChatStop(threadKey, connectionId, input, acknowledge));
  }

  async function applyGoogleChatStop(threadKey: string, connectionId: string, input: GoogleChatInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    const conn = googleChatConns.get(connectionId);
    const existing = await cloudStore.getThread(threadKey);
    if (existing && (input.timestamp < existing.cancelledThrough ||
      (input.timestamp === existing.cancelledThrough && !existing.needsCancel) ||
      (input.timestamp < existing.input.timestamp && !existing.needsCancel))) {
      if (input.timestamp < existing.input.timestamp && input.timestamp > existing.cancelledThrough) {
        console.info(`Ignoring an older Stop after newer input on ${threadKey}.`);
      }
      await acknowledge?.();
      return;
    }
    const hadNativeState = Boolean(existing);
    const record: CloudThreadRecord = existing
      ? {
          ...existing,
          active: existing.active && existing.input.timestamp > input.timestamp,
          needsCancel: true,
          cancelledThrough: input.timestamp,
          stopInput: { ...input, agent: existing.input.agent },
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

  async function stopTeamsThread(connectionId: string, input: TeamsInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    const threadKey = `teams:${connectionId}:${input.tenantId}:${input.conversationId}`;
    await serializeThread(threadKey, () => applyTeamsStop(threadKey, connectionId, input, acknowledge));
  }

  async function applyTeamsStop(threadKey: string, connectionId: string, input: TeamsInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    const conn = teamsConns.get(connectionId);
    const existing = await cloudStore.getThread(threadKey);
    if (existing && (input.timestamp < existing.cancelledThrough ||
      (input.timestamp === existing.cancelledThrough && !existing.needsCancel) ||
      (input.timestamp < existing.input.timestamp && !existing.needsCancel))) {
      if (input.timestamp < existing.input.timestamp && input.timestamp > existing.cancelledThrough) {
        console.info(`Ignoring an older Stop after newer input on ${threadKey}.`);
      }
      await acknowledge?.();
      return;
    }
    const hadNativeState = Boolean(existing);
    const record: CloudThreadRecord = existing
      ? {
          ...existing,
          active: existing.active && existing.input.timestamp > input.timestamp,
          needsCancel: true,
          cancelledThrough: input.timestamp,
          stopInput: { ...input, agent: existing.input.agent },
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
          needsCancel: false,
          cancelledThrough: input.timestamp,
          streams: {},
          input,
          stopInput: input,
          activeWorkerId: null,
          activeTaskId: null,
        };
    await cloudStore.upsertThread(record);
    await acknowledge?.().catch(error => console.error("Could not acknowledge a saved Teams Stop:", error));
    const cancelledNative = hadNativeState
      ? await cancelNativeThreadState(record, "Teams Stop requested")
      : true;
    if (!cancelledNative) {
      retryThread(threadKey);
      return;
    }
    record.streams = (await cloudStore.getThread(threadKey))?.streams ?? {};
    let stoppedStream = !conn;
    if (conn) {
      const activityIds = [...new Set(Object.values(record.streams).filter(Boolean))].sort();
      const targetActivityId = activityIds[0];
      stoppedStream = await conn.api
        .stopMessage(input.serviceUrl, input.conversationId, targetActivityId, input.activityId, input.botId)
        .then(() => true, () => false);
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

  async function stopThread(connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<void> {
    await requestSlackStop(connectionId, input, acknowledge);
  }

  async function requestSlackStop(connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<"stopped" | "superseded" | "pending"> {
    const threadKey = `${connectionId}:${input.team}:${input.channel}:${input.thread}`;
    const activeStartup = activeStartupProgress.get(threadKey);
    if (activeStartup && input.timestamp >= activeStartup.latestPendingTs) {
      activeStartup.cancel();
    }
    return serializeThread(threadKey, () => applySlackStop(threadKey, connectionId, input, acknowledge));
  }

  async function applySlackStop(threadKey: string, connectionId: string, input: SlackThreadInput, acknowledge?: () => Promise<unknown>): Promise<"stopped" | "superseded" | "pending"> {
    const conn = slackConns.get(connectionId);
    const existing = await cloudStore.getThread(threadKey);
    const existingInput = existing?.input as SlackThreadInput | undefined;
    if (existing && (input.timestamp < existing.cancelledThrough ||
      (input.timestamp === existing.cancelledThrough && !existing.needsCancel) ||
      (input.timestamp < existing.input.timestamp && !existing.needsCancel))) {
      if (input.timestamp < existing.input.timestamp && input.timestamp > existing.cancelledThrough) {
        console.info(`Ignoring an older Stop after newer input on ${threadKey}.`);
      }
      await acknowledge?.();
      if (existing.needsCancel && input.timestamp <= existing.cancelledThrough) return "pending";
      return input.timestamp === existing.cancelledThrough ? "stopped" : "superseded";
    }
    startupReceipts.delete(threadKey);
    const hadNativeState = Boolean(existing);
    const record: CloudThreadRecord = existing
      ? {
          ...existing,
          active: existing.active && existing.input.timestamp > input.timestamp,
          needsCancel: true,
          cancelledThrough: input.timestamp,
          stopInput: { ...input, agent: existingInput!.agent, profile: existingInput!.profile },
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
          needsCancel: false,
          cancelledThrough: input.timestamp,
          streams: {},
          input,
          stopInput: input,
          activeWorkerId: null,
          activeTaskId: null,
        };
    await cloudStore.upsertThread(record);
    // Provider redelivery is no longer needed once the Stop is recoverable from storage.
    // Failure to send the receipt must still allow the saved Stop to run.
    await acknowledge?.().catch(error => console.error("Could not acknowledge a saved Stop:", error));
    const cancelledNative = hadNativeState
      ? await cancelNativeThreadState(record, "Slack Stop requested")
      : true;
    if (!cancelledNative) {
      retryThread(threadKey);
      return "pending";
    }
    record.streams = (await cloudStore.getThread(threadKey))?.streams ?? {};
    if (conn) {
      for (const [streamKey, ts] of Object.entries(record.streams)) {
        const stopped = await conn.webClient.chat.stopStream({ channel: input.channel, ts }).then(
          () => true,
          err => ["message_not_in_streaming_state", "message_not_found"].includes(extractSlackError(err).code ?? ""),
        );
        if (stopped) await cloudStore.updateThreadStream(threadKey, streamKey, ts, true);
      }
      const stopHash = createHash("sha256").update(`stop:${input.channel}:${input.thread}:${input.key}`).digest("hex");
      if (!(await hasSlackStopDelivery(conn.webClient, input.channel, input.thread, stopHash))) {
        await conn.webClient.chat
          .postMessage({
            channel: input.channel,
            thread_ts: input.thread,
            text: "Stopped.",
            metadata: {
              event_type: `${config.namespace ?? "dispatch"}_agent_reply`,
              event_payload: { delivery: stopHash },
            },
          })
          .catch(() => {});
      }
      await conn.webClient.assistant.threads
        .setStatus({ channel_id: input.channel, thread_ts: input.thread, status: "" })
        .catch(() => {});
    }
    threadRetryDelay.delete(threadKey);
    record.needsCancel = false;
    record.activeWorkerId = null;
    record.activeTaskId = null;
    await cloudStore.upsertThread(record);
    await resumeAfterStop(record);
    return "stopped";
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

  const workspaceBots = new Map<string, Map<string, { connId: string; displayName: string }>>();
  for (const [connId, connConfig] of Object.entries(config.slackConnections ?? {})) {
    let webClient: WebClient;
    let botUserId: string;
    let botToken: string | undefined;
    let socket: SocketModeClient | undefined;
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
      const appToken = (connConfig.appTokenEnv ? process.env[connConfig.appTokenEnv] : undefined) ?? creds.appToken;
      if (!botToken || !appToken) {
        throw new Error(`Slack connection ${connId} requires botToken and appToken.`);
      }
      webClient = new WebClient(botToken, {
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
        maxRequestConcurrency: Infinity,
        timeout: 15_000,
      });
      const auth = await webClient.auth.test();
      if (auth.team_id !== connConfig.config.teamId || !auth.user_id) {
        throw new Error(`Slack connection ${connId} token does not match teamId ${connConfig.config.teamId}.`);
      }
      botUserId = auth.user_id;
      socket = new SocketModeClient({ appToken });
    }

    conversationalInterval(connConfig.config);
    const runtime: SlackConnectionRuntime = {
      id: connId,
      config: structuredClone(connConfig.config),
      botUserId,
      botToken,
      webClient,
      socket,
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
    const socket = runtime.socket;
    if (!socket) continue;

    socket.on("slack_event", async ({ body, ack }) => {
      try {
        const inspected = inspectSlackEvent(body, runtime.config, botUserId);
        if (!inspected) { await ack(); return; }

        const threadKey = `${connId}:${inspected.team}:${inspected.channel}:${inspected.thread}`;
        const eventKey = `slack:${connId}:${inspected.team}:${inspected.channel}:${inspected.editedMessageTs ?? inspected.timestamp}`;

        const isHumanStop = !!inspected.input && !inspected.fromPeerBot && /^(?:\/?stop|cancel)[.!]?$/i.test(inspected.input.text);
        const handoff = async (input: SlackThreadInput | null) => {
          const editTs = inspected.editedMessageTs ? inspected.timestamp : undefined;
          if (!input || !await cloudStore.pendingHandoff(eventKey, botUserId, editTs)) {
            await ack();
            return;
          }
          const acknowledge = async () => {
            await cloudStore.completeHandoff(eventKey, editTs);
            await ack();
          };
          if (isHumanStop) await stopThread(connId, input, acknowledge);
          else await receiveThreadInput(connId, input, acknowledge);
        };

        if (inspected.direct && !inspected.editedMessageTs) {
          if (!inspected.input) { await ack(); return; }
          await cloudStore.recordSlackEvent(eventKey, connId, threadKey, "admit", [botUserId]);
          await handoff(inspected.input);
          return;
        }

        if (!inspected.threaded && !inspected.editedMessageTs && inspected.addressedBotIds.length === 0) {
          await ack();
          return;
        }

        const routeLockKey = `slack-route:${inspected.team}:${inspected.channel}:${inspected.thread}`;
        let shouldDispatch: SlackThreadInput | null = null;
        await serializeThread(routeLockKey, async () => {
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
            if (await cloudStore.recordSlackEdit(eventKey, connId, threadKey, inspected.timestamp, botUserId, eligible, addressed)) {
              if (!inspected.direct && inspected.mentioned) {
                await cloudStore.upsertSlackThreadRoute(inspected.team, inspected.channel, inspected.thread,
                  inspected.addressedBotIds, inspected.editedMessageTs);
              }
              shouldDispatch = { ...inspected.input, routed: true };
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
            const isNew = await cloudStore.recordSlackEvent(
              eventKey,
              connId,
              threadKey,
              decision,
              inspected.addressedBotIds,
            );
            if (isNew && decision === "admit" && inspected.input) {
              shouldDispatch = inspected.input;
            }
            return;
          }

          // Untagged human reply in a thread (including image-only replies).
          let route = await cloudStore.getSlackThreadRoute(inspected.team, inspected.channel, inspected.thread);
          if (!route) {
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
          if (!route || route.recipients.length === 0) return;

          const decision: "admit" | "ignore" = route.recipients.includes(botUserId) && inspected.input ? "admit" : "ignore";
          const isNew = await cloudStore.recordSlackEvent(
            eventKey,
            connId,
            threadKey,
            decision,
            route.recipients,
          );
          if (isNew && decision === "admit" && inspected.input) {
            shouldDispatch = { ...inspected.input, routed: true };
          }
        });

        const redelivered = inspected.input && (inspected.editedMessageTs || inspected.addressedBotIds.length === 0)
          ? { ...inspected.input, routed: true }
          : inspected.input;
        await handoff(shouldDispatch ?? redelivered ?? null);
      } catch (error) {
        console.error(`Slack event error (${connId}):`, error instanceof Error ? error.message : String(error));
      }
    });

    socket.on("error", error => console.error(`Slack Socket Mode (${connId}):`, error.message));
    await socket.start();
    const peerCount = runtime.config.peerBotUserIds?.length ?? 0;
    console.log(
      `Cloud Coordinator Slack connected: ${connId} (bot ${botUserId}, ${Object.keys(runtime.config.channels).length} channel route(s), ${peerCount} peer bot(s)).`,
    );
  }

  // 7b. Start Google Chat Pub/Sub pull connections
  for (const [connId, connConfig] of Object.entries(config.googleChatConnections ?? {})) {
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
      api = new GoogleChatApi(creds);
    }
    const abort = new AbortController();
    const runtime: GoogleChatConnectionRuntime = { id: connId, config: connConfig.config, api, abort };
    googleChatConns.set(connId, runtime);

    if (api.pull && api.acknowledge) {
      if (api.verify) await api.verify(connConfig.config.subscription);
      const pullOnce = async () => {
        const batch = await api.pull!(connConfig.config.subscription, abort.signal);
        for (const item of batch.receivedMessages ?? []) {
          let input: GoogleChatInput | null = null;
          try {
            input = parseGoogleChatInteraction(JSON.parse(Buffer.from(item.message.data, "base64").toString("utf8")), connConfig.config);
          } catch {
            console.error(`Discarding malformed Google Chat event ${item.message.messageId} (${connId}).`);
          }
          try {
            if (input) {
              const threadKey = `gchat:${connId}:${input.project}:${input.space}:${input.thread}`;
              const eventKey = `gchat:${connId}:${input.message}`;
              await cloudStore.recordSlackEvent(eventKey, connId, threadKey);
              if (await cloudStore.pendingHandoff(eventKey, null)) {
                const acknowledge = async () => {
                  await cloudStore.completeHandoff(eventKey);
                  await api.acknowledge!(connConfig.config.subscription, [item.ackId], abort.signal);
                };
                if (/^(?:\/?stop|cancel)[.!]?$/i.test(input.text)) await stopGoogleChatThread(connId, input, acknowledge);
                else await receiveGoogleChatInput(connId, input, acknowledge);
                continue;
              }
            }
            await api.acknowledge!(connConfig.config.subscription, [item.ackId], abort.signal);
          } catch (error) {
            abort.signal.throwIfAborted();
            console.error(`Google Chat event ${item.message.messageId} (${connId}) remains pending:`, error instanceof Error ? error.message : String(error));
          }
        }
      };
      runtime.polling = (async () => {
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
      })();
      console.log(`Cloud Coordinator Google Chat connected: ${connId} (${Object.keys(connConfig.config.spaces).length} space route(s)).`);
    }
  }

  // 7c. Start Microsoft Teams webhook connections & optional dedicated webhook listener
  const teamsWebhookEntries = Object.entries(config.teamsConnections ?? {});
  const teamsByWebhookPath = new Map<string, TeamsConnectionRuntime>();
  for (const [connId, connConfig] of teamsWebhookEntries) {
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

  let teamsWebhookServer: ReturnType<typeof createHttpServer> | undefined;
  let boundTeamsWebhookPort: number | undefined;
  if (config.teamsWebhook && teamsConns.size > 0) {
    const healthPath = config.teamsWebhook.healthPath ?? "/health";
    teamsWebhookServer = createHttpServer(async (req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (req.method === "GET" && reqPath === healthPath) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, teamsConnections: [...teamsConns.keys()] }));
        return;
      }
      const conn = teamsByWebhookPath.get(reqPath);
      if (!conn) {
        res.writeHead(404).end();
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
          if (total > 256 * 1024) {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Payload too large" }));
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        const activity = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        const rawServiceUrl = typeof activity?.serviceUrl === "string" ? activity.serviceUrl : undefined;
        await conn.verifyToken(req.headers.authorization, rawServiceUrl);
        if (rawServiceUrl) {
          validateTeamsServiceUrl(rawServiceUrl, conn.serviceUrlOptions);
        }
        const input = parseTeamsInteraction(activity, conn.config, conn.serviceUrlOptions);
        if (input) {
          const threadKey = `teams:${conn.id}:${input.tenantId}:${input.conversationId}`;
          const eventKey = `teams:${conn.id}:${input.conversationId}:${input.activityId}`;
          await cloudStore.recordSlackEvent(eventKey, conn.id, threadKey);
          if (await cloudStore.pendingHandoff(eventKey, null)) {
            // Acknowledge HTTP 200 immediately once durably persisted in PostgreSQL so Teams never hits its 15s webhook timeout during worker cold start.
            let settledAck!: () => void;
            const ackPromise = new Promise<void>(resolveAck => {
              settledAck = resolveAck;
            });
            const acknowledge = async () => {
              await cloudStore.completeHandoff(eventKey);
              settledAck();
            };
            const dispatchPromise = /^(?:\/?stop|cancel)[.!]?$/i.test(input.text)
              ? stopTeamsThread(conn.id, input, acknowledge)
              : receiveTeamsInput(conn.id, input, acknowledge);
            void dispatchPromise.catch(error => {
              console.error(`Teams dispatch error (${conn.id}, ${threadKey}):`, error instanceof Error ? error.message : String(error));
              settledAck();
            });
            await ackPromise;
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        if (error instanceof TeamsAuthError) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        if (error instanceof SyntaxError) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        console.error(`Teams webhook error (${conn.id}):`, error instanceof Error ? error.message : String(error));
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Internal error" }));
      }
    });
    await new Promise<void>((resolveTeams, rejectTeams) => {
      teamsWebhookServer!.once("error", rejectTeams);
      teamsWebhookServer!.listen(config.teamsWebhook!.port, config.teamsWebhook!.host ?? "0.0.0.0", () => resolveTeams());
    });
    boundTeamsWebhookPort = (teamsWebhookServer.address() as { port: number }).port;
    console.log(`Cloud Coordinator Teams webhook listener listening on ${config.teamsWebhook.host ?? "0.0.0.0"}:${boundTeamsWebhookPort}.`);
  }

  // 8. Startup recovery of any threads & HTTP chats active before a Coordinator restart + warm pool fill
  const recoverable = await cloudStore.listRecoverableThreads();
  for (const saved of recoverable) {
    authorizedPrefixes.add(saved.storePrefix);
    void serializeThread(saved.threadKey, async () => {
      const record = await cloudStore.getThread(saved.threadKey);
      if (!record) return;
      if (!threadWorkers.has(record.threadKey)) await continueThread(record);
    }).catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Startup recovery pending for ${opaqueRoute(saved.threadKey)}.`);
      retryThread(saved.threadKey);
      if (!(error as { workerFailureRecorded?: boolean } | null)?.workerFailureRecorded) {
        recordWorkerFailure({ kind: "startup-recovery", agent: saved.agentId, threadKey: saved.threadKey, error: message });
      }
    });
  }
  const recoverableHttp = await cloudStore.listRecoverableHttpChats();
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
  // 8b. Load and start native Cloud Coordinator schedules for configured agents
  async function acquireRawWorker(
    waitKey: string,
    profile: ProfileRuntime = defaultProfile,
    onColdLaunch?: () => void,
  ): Promise<ConnectedWorker> {
    if (closing) throw new Error("Coordinator closing.");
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

  async function saveSchedule(entry: RuntimeScheduleEntry, updates: Partial<CloudScheduleRecord>) {
    const state = { ...entry.state, ...updates };
    await cloudStore.upsertSchedule(state);
    entry.state = state;
  }

  async function finishSchedule(entry: RuntimeScheduleEntry, status: string, error: string | null) {
    await saveSchedule(entry, {
      lastStatus: status, lastError: error, lastRunAt: Date.now(),
      activeRunKey: null, activeWorkerId: null, activeTaskId: null, activeSignature: entry.signature,
    });
    threadRetryDelay.delete(`schedule:${entry.key}`);
    console.log(`Cloud Coordinator schedule ${entry.key}: ${status}.`);
  }

  function retrySchedule(entry: RuntimeScheduleEntry) {
    const { activeRunKey } = entry.state;
    if (!activeRunKey || closing || entry.state.lastStatus !== "running") return;
    retryWork(`schedule:${entry.key}`, async () => {
      if (entry.state.activeRunKey === activeRunKey) await reconcileSchedule(entry);
    }, true);
  }

  async function reconcileSchedule(entry: RuntimeScheduleEntry) {
    const { activeRunKey: runKey, activeSignature, activeTaskId, activeWorkerId } = entry.state;
    if (!runKey || entry.state.lastStatus !== "running") return;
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
    await retireStoppedSessionsForThread(runKey, profile.launcher, activeTaskId);
    // A local worker killed while a detached command runs cannot prove the
    // command died too. Definition drift may have replaced that command.
    if (activeTaskId && !stopped?.processTreeStopped && ("command" in entry.schedule || activeSignature !== entry.signature)) {
      await saveSchedule(entry, { lastStatus: "held", lastError: "Check the previous program and its children before reuse." });
      return;
    }
    if (activeTaskId || activeWorkerId) await saveSchedule(entry, { activeWorkerId: null, activeTaskId: null });
    if (activeSignature && activeSignature !== entry.signature) {
      await finishSchedule(entry, "interrupted", `Schedule changed. Check ${runKey}.`);
    } else if ("command" in entry.schedule) {
      await finishSchedule(entry, "interrupted", `Program interrupted. Check ${runKey}.`);
    } else if (!closing) {
      await dispatchOccurrence(entry);
    }
  }

  async function dispatchOccurrence(entry: RuntimeScheduleEntry) {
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
      if (closing) return;
      const now = Date.now();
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
      await saveSchedule(entry, {
        nextAt: next, activeRunKey: `schedule:${entry.key}:${due}`, activeSignature: entry.signature,
        activeWorkerId: null, activeTaskId: null, lastStatus: "running", lastError: null,
      });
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

  for (const agentId of new Set(config.scheduledAgents ?? [])) {
    const loaded = await loadAgent(config.definitionsRoot, agentId);
    for (const schedule of loaded.schedules ?? []) {
      const key = `${agentId}:${schedule.id}`;
      const saved = await cloudStore.getSchedule(agentId, schedule.id);
      const now = Date.now();
      const signature = createHash("sha256").update(JSON.stringify([
        storeNamespace, config.namespace ?? "dispatch", resolveProfileForAgent(agentId).name, resolveProfileForAgent(agentId).workspaceSync, schedule,
      ])).digest("hex");
      const changed = saved?.activeSignature && saved.activeSignature !== signature;
      const baseNext = resolveInitialScheduleNextAt(schedule, changed ? null : saved?.nextAt, now);
      const resume = saved?.lastStatus === "running" && saved.activeRunKey;
      const retain = resume || saved?.lastStatus === "held";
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
      await cloudStore.upsertSchedule(state);
      const entry = { key, agentId, schedule, state, signature };
      runtimeSchedules.set(key, entry);
      if (resume) void serializeThread(`schedule:${key}`, () => reconcileSchedule(entry)).catch(() => retrySchedule(entry));
      console.log(`Cloud Coordinator registered schedule ${key} (${schedule.cron} ${schedule.timezone}, missed=${schedule.missed}, next=${state.nextAt ? new Date(state.nextAt).toISOString() : "none"}).`);
    }
  }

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
    requestSlackStop,
    async slackThreadStatus(connectionId: string, team: string, channel: string, thread: string, agent: string) {
      const value = await cloudStore.getThread([connectionId, team, channel, thread].join(":"));
      if (!value) return null;
      if (value.transport !== "slack" || value.agentId !== agent || value.channelId !== channel ||
          value.teamId !== team || value.connectionId !== connectionId) throw new Error("Unexpected Slack route.");
      return { active: value.active, cancelling: value.needsCancel, cancelledThrough: value.cancelledThrough,
        latest: value.input.timestamp, key: value.input.key };
    },
    stopThread,
    receiveGoogleChatInput,
    stopGoogleChatThread,
    receiveTeamsInput,
    stopTeamsThread,
    triggerSchedule: async (agentId: string, scheduleId: string) => {
      const entry = runtimeSchedules.get(`${agentId}:${scheduleId}`);
      if (!entry) throw new Error(`Unknown schedule ${agentId}:${scheduleId}`);
      await runScheduledEntry(entry, true);
    },
    status: () => ({
      activeThreads: threadWorkers.size,
      activeHttpChats: httpWorkers.size,
      warmWorkers: totalWarmWorkers(),
      workerProfiles: profileStatusSummary(),
      connectedWorkers: workersById.size,
      slackConnections: [...slackConns.keys()],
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
    close: async () => {
      closing = true;
      const workerDeadline = Date.now() + 25_000;
      const remaining = () => Math.max(1, workerDeadline - Date.now());
      readinessAbort.abort();
      if (scheduleTimer) clearInterval(scheduleTimer);
      for (const timer of threadRetries.values()) clearTimeout(timer);
      threadRetries.clear();
      for (const activeStartup of activeStartupProgress.values()) activeStartup.cancel();
      activeStartupProgress.clear();
      for (const profile of profiles.values()) {
        for (const [, waiter] of profile.waitingForWorker) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error("Coordinator closing."));
        }
        profile.waitingForWorker.clear();
      }
      for (const conn of googleChatConns.values()) conn.abort.abort();
      const intakeClosed = Promise.allSettled([
        ...[...slackConns.values()].map(c => c.socket?.disconnect()),
        ...[...googleChatConns.values()].map(c => c.polling),
        ...threadLocks.values(),
      ]);
      await Promise.race([intakeClosed, delay(Math.min(10_000, remaining()), undefined, { ref: false })]);
      // Suspend connected workers and close their stores cleanly while WSS is still open.
      await Promise.allSettled(
        [...workersById.values()].map(async w => {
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
              await launcherCall(launcherForProfile(w.profile).stop(w.taskId, "Coordinator shutdown"), remaining()).catch(() => {});
              await Promise.race([disconnected, delay(remaining(), undefined, { ref: false })]);
              w.ws.close();
              return;
            }
          } catch (error) {
            console.error(`Worker ${w.workerId} failed to acknowledge shutdown:`, error);
          }
          w.ws.close();
          if (w.taskId && !w.released) await launcherCall(launcherForProfile(w.profile).stop(w.taskId, "Coordinator shutdown"), remaining()).catch(() => {});
        }),
      );
      await new Promise<void>(r => wss.close(() => r()));
      await Promise.allSettled(threadLocks.values());
      await Promise.allSettled([...pendingStorage.values()].flatMap(calls => [...calls]));
      await new Promise<void>(r => server.close(() => r()));
      if (healthServer) await new Promise<void>(r => healthServer!.close(() => r()));
      if (commandServer) await new Promise<void>(r => commandServer!.close(() => r()));
      if (teamsWebhookServer) await new Promise<void>(r => teamsWebhookServer!.close(() => r()));
      await mcpBridge.close();
      await storageService.close();
      await usage?.close();
      await cloudStore.close();
    },
  };
}
