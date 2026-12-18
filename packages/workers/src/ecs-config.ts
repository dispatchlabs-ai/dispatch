import http from "node:http";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { startCloudCoordinator, type CloudCoordinatorConfig } from "./cloud-coordinator.js";

/** Write connection files without exposing incomplete or world-readable credentials. */
export async function coordinatorSecretFiles(directory: string) {
  await mkdir(directory, { mode: 0o700, recursive: true });
  return async (name: string, value: string) => {
    if (!name || basename(name) !== name || name === "." || name === "..") throw Error("Expected a credential filename.");
    const file = join(directory, name);
    const tmp = join(directory, randomUUID());
    await writeFile(tmp, value, { mode: 0o600, flag: "wx" });
    try {
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    return file;
  };
}

const SECRET_KEY_PATTERN = /(token|secret|password|privatekey|apikey|credential|authorization)/i;

/** Recursively redact inline secret strings while preserving /tmp credential file paths. */
export function omitSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitSecrets);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key) && typeof val === "string" && !val.startsWith("/tmp/")) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = omitSecrets(val);
    }
  }
  return out;
}

export interface SlackChannelProfile {
  id: string;
  agent: string;
  instructions?: string;
  [key: string]: unknown;
}

export interface SlackChannelCatalog {
  teamId?: string;
  allowedUsers?: string[];
  allowedEmailDomain?: string;
  channels?: Record<string, SlackChannelProfile>;
}

export interface SelectSlackChannelsOptions {
  fallbackAgent?: string;
  includeWildcard?: boolean;
  wildcardInstructions?: string;
}

/** Select Slack channels from a catalog by wildcard "*", slug, channel ID, or ad-hoc channel IDs. */
export function selectSlackChannels(
  catalog: SlackChannelCatalog | null | undefined,
  filterRaw = "*",
  {
    fallbackAgent = "default",
    includeWildcard = false,
    wildcardInstructions,
  }: SelectSlackChannelsOptions = {},
): Record<string, SlackChannelProfile> {
  const trimmed = String(filterRaw ?? "").trim();
  const useAll = trimmed === "*";
  const selected =
    !useAll && trimmed
      ? new Set(trimmed.split(",").map(s => s.trim()).filter(Boolean))
      : null;

  const channels: Record<string, SlackChannelProfile> = {};
  for (const [id, profile] of Object.entries(catalog?.channels ?? {})) {
    if (useAll || (selected && (selected.has(id) || selected.has(profile.id)))) {
      channels[id] = profile;
    }
  }
  if (useAll && includeWildcard && !channels["*"]) {
    channels["*"] = {
      id: "default",
      agent: fallbackAgent,
      instructions:
        wildcardInstructions ??
        `Default Slack channel. Provide concise, evidence-backed answers.`,
    };
  }
  if (selected) {
    for (const token of selected) {
      if (/^[CG][A-Z0-9]{8,}$/.test(token) && !channels[token]) {
        channels[token] = {
          id: `ad-hoc-${token.toLowerCase()}`,
          agent: fallbackAgent,
          instructions: `${fallbackAgent} channel (${token}).`,
        };
      }
    }
  }
  return channels;
}

/** Parse a comma-separated Slack user ID list into deduplicated IDs, or null if empty. */
export function parseSlackUserList(raw?: string | null): string[] | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  const ids = [...new Set(trimmed.split(",").map(s => s.trim()).filter(Boolean))];
  return ids.length ? ids : null;
}

export interface SlackWorkspaceMember {
  id?: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_stranger?: boolean;
  profile?: { email?: string };
}

/** Filter Slack workspace users.list entries to full non-guest human members. */
export function filterSlackWorkspaceUsers(
  members: readonly SlackWorkspaceMember[] | null | undefined,
  { teamId, allowedEmailDomain }: { teamId?: string; allowedEmailDomain?: string } = {},
): string[] {
  const domainSuffix = allowedEmailDomain?.trim()
    ? `@${allowedEmailDomain.trim().toLowerCase().replace(/^@/, "")}`
    : null;
  const ids = new Set<string>();
  for (const m of members ?? []) {
    if (!m || typeof m !== "object") continue;
    if (m.deleted || m.is_bot || m.id === "USLACKBOT") continue;
    if (m.is_restricted || m.is_ultra_restricted || m.is_stranger) continue;
    if (teamId && m.team_id && m.team_id !== teamId) continue;
    if (typeof m.id !== "string" || !m.id.trim()) continue;
    const email = typeof m.profile?.email === "string" ? m.profile.email.trim().toLowerCase() : "";
    if (domainSuffix && email && !email.endsWith(domainSuffix)) continue;
    ids.add(m.id.trim());
  }
  return [...ids].sort();
}

/** Paginate Slack users.list and return full non-guest member IDs, or null on failure (fail-closed fallback). */
export async function resolveSlackWorkspaceUsers(
  rawCredsJson: string,
  {
    teamId,
    allowedEmailDomain,
    fetchImpl = fetch,
    onWarning,
  }: {
    teamId?: string;
    allowedEmailDomain?: string;
    fetchImpl?: typeof fetch;
    onWarning?: (message: string) => void;
  } = {},
): Promise<string[] | null> {
  try {
    const parsed = JSON.parse(rawCredsJson) as { botToken?: string };
    const botToken = parsed?.botToken?.trim();
    if (!botToken) return null;
    const members: SlackWorkspaceMember[] = [];
    let cursor = "";
    do {
      const url = new URL("https://slack.com/api/users.list");
      url.searchParams.set("limit", "200");
      if (cursor) url.searchParams.set("cursor", cursor);
      const res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${botToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        members?: SlackWorkspaceMember[];
        response_metadata?: { next_cursor?: string };
      };
      if (!data.ok) throw new Error(data.error || "unknown_error");
      members.push(...(data.members ?? []));
      cursor = data.response_metadata?.next_cursor || "";
    } while (cursor);
    const allowed = filterSlackWorkspaceUsers(members, { teamId, allowedEmailDomain });
    return allowed.length ? allowed : null;
  } catch (err) {
    onWarning?.(err instanceof Error ? err.message : String(err));
    return null;
  }
}

export interface LoopbackHostProxy {
  server: http.Server;
  origin: string;
  close(): Promise<void>;
}

/** Start a loopback HTTP proxy that forwards requests to a private VPC upstream with a canonical Host header. */
export async function startLoopbackHostProxy({
  upstreamUrl,
  canonicalOrigin,
  port = 18080,
}: {
  upstreamUrl: string;
  canonicalOrigin: string;
  port?: number;
}): Promise<LoopbackHostProxy> {
  const upstream = new URL(upstreamUrl);
  const canonicalHost = new URL(canonicalOrigin).host;
  const server = http.createServer((req, res) => {
    const headers = { ...req.headers, host: canonicalHost, "x-forwarded-proto": "https" };
    const upstreamReq = http.request(
      {
        hostname: upstream.hostname,
        port: Number(upstream.port || 80),
        path: req.url,
        method: req.method,
        headers,
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", err => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `loopback proxy error: ${err.message}` }));
    });
    req.pipe(upstreamReq);
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => ok());
  });
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(done => server.close(() => done())),
  };
}

interface Options {
  definitionsRoot: string;
  storeNamespace: string;
  service: string;
  region: string;
  databaseUrlFile: string;
  databasePasswordSecretArn?: string;
  gateway: CloudCoordinatorConfig["gateway"];
  assignPublicIp: "ENABLED" | "DISABLED";
  defaultWarmPoolSize?: number;
}

/** Standard ECS transport and launch settings. Applications add their grants and profiles. */
export function ecsCoordinatorConfig(options: Options, env: NodeJS.ProcessEnv = process.env): CloudCoordinatorConfig {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw Error(`Missing required environment variable: ${key}`);
    return value;
  };
  const list = (key: string) => required(key).split(",").map(s => s.trim()).filter(Boolean);
  const publicOrigin = required("COORDINATOR_PUBLIC_ORIGIN");
  const assignPublicIp = env.ECS_WORKER_ASSIGN_PUBLIC_IP ?? options.assignPublicIp;
  if (assignPublicIp !== "ENABLED" && assignPublicIp !== "DISABLED") throw Error("Invalid worker public IP setting.");
  if (env.DISPATCH_USAGE_ADMISSION_ARN) required("DISPATCH_USAGE_COLLECTOR_ARN");
  return {
    definitionsRoot: options.definitionsRoot,
    namespace: "dispatch",
    storeNamespace: env.STORE_NAMESPACE ?? options.storeNamespace,
    database: {
      urlFile: options.databaseUrlFile, caFile: env.DATABASE_CA_FILE || undefined,
      passwordSecretArn: options.databasePasswordSecretArn,
    },
    publicOrigin,
    healthPort: Number(env.HEALTH_PORT ?? "8080"),
    listen: {
      host: "0.0.0.0", port: Number(env.COORDINATOR_PORT ?? "8443"),
      tls: { selfSignedHosts: [new URL(publicOrigin).hostname, "localhost", "127.0.0.1"] },
    },
    gateway: { ...options.gateway, origin: env.INFERENCE_GATEWAY_ORIGIN ?? options.gateway.origin },
    ...(env.DISPATCH_USAGE_COLLECTOR_ARN ? { usage: {
      collectorArn: required("DISPATCH_USAGE_COLLECTOR_ARN"),
      activity: env.DISPATCH_USAGE_ACTIVITY === "true",
      admissionArn: env.DISPATCH_USAGE_ADMISSION_ARN || undefined,
      installation: required("DISPATCH_USAGE_INSTALLATION"),
      account: required("DISPATCH_USAGE_ACCOUNT"),
    } } : {}),
    launcher: {
      type: "ecs", region: env.AWS_REGION ?? options.region, cluster: required("ECS_CLUSTER"),
      taskDefinition: required("ECS_WORKER_TASK_DEF"), containerName: env.ECS_WORKER_CONTAINER_NAME ?? "worker",
      subnets: list("ECS_WORKER_SUBNETS"), securityGroups: list("ECS_WORKER_SECURITY_GROUPS"), assignPublicIp,
      tags: {
        Project: "Dispatch", Service: options.service,
        DispatchCoordinator: env.ECS_WORKER_COORDINATOR_TAG?.trim() || options.service,
      },
    },
    warmPoolSize: Number(env.WARM_POOL_SIZE ?? String(options.defaultWarmPoolSize ?? 2)),
    workerIdleMs: Number(env.WORKER_IDLE_MS ?? "300000"),
  };
}

export interface RunCloudCoordinatorOptions {
  label?: string;
  configPath?: string | null;
  shutdownTimeoutMs?: number;
  onClose?: () => Promise<void> | void;
}

/**
 * Write a redacted coordinator config snapshot, start the Cloud Coordinator with
 * cancellable startup + SIGINT/SIGTERM drain handling, and run cleanup on exit.
 */
export async function runCloudCoordinator(
  config: CloudCoordinatorConfig,
  {
    label = "Dispatch Cloud Coordinator",
    configPath = "/tmp/coordinator.json",
    shutdownTimeoutMs = 28_000,
    onClose,
  }: RunCloudCoordinatorOptions = {},
): Promise<void> {
  if (configPath) {
    await writeFile(configPath, `${JSON.stringify(omitSecrets(config), null, 2)}\n`, { mode: 0o600 });
  }

  const startup = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (startup.signal.aborted) return;
      startup.abort();
      setTimeout(() => {
        console.error("Coordinator shutdown timed out.");
        process.exit(1);
      }, shutdownTimeoutMs).unref();
    });
  }

  try {
    const coordinator = await startCloudCoordinator(config, startup.signal);
    console.log(`${label} listening on ${coordinator.origin} (port ${coordinator.port})`);
    if (!startup.signal.aborted) {
      await new Promise<void>(done => startup.signal.addEventListener("abort", () => done(), { once: true }));
    }
    await coordinator.close();
  } catch (error) {
    if (!startup.signal.aborted || error !== startup.signal.reason) throw error;
  } finally {
    await onClose?.();
  }
}
