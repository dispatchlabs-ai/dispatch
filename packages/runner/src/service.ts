import {
  authorizeChatAccess, canViewChat, dispatchCommand, LOCAL_SOCKET_GRANT, normalizeGrant, resolveCaller, ServiceError,
  type ClientGrant, type ClientUser, type ServiceCommand, type ServiceExpectation, type ServiceMetadata, type ServiceOperations,
} from "./protocol.js";
import { serviceRequest } from "./client.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, lstat, unlink, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { defaultAgent } from "./definition.js";
import { createRunner } from "./index.js";
import { run, type Adapter } from "./run.js";
import type { ModelChoice } from "./gateway.js";
import { hostModels, type HostModelsConfig } from "./host-models.js";
import { serviceSettings, type ServicePolicy } from "./settings.js";
import { privateStateDirectory } from "./private-state.js";
import type { McpServers } from "./mcp.js";
import type { ChatWorkspaceHost } from "./workspace.js";
import { configuredReviewActions, type ReviewPolicy } from "./review-actions.js";

export type ServiceStorageConfig =
  | { type: "sqlite" }
  | { type: "postgres"; urlFile: string; caFile?: string; prefix: string; artifacts?: "postgres" | "local" };

export type ServiceHttpClient =
  | { id: string; kind: "operator"; tokenFile: string; allowDelegates?: boolean }
  | { id: string; kind: "web-bridge"; scope: string; tokenFile: string }
  | { id: string; kind: "user"; userId: string; tokenFile: string };

export type ServiceConfig = ServicePolicy & HostModelsConfig & ReviewPolicy & {
  root: string;
  stateRoot: string;
  cwd: string;
  socket?: string;
  /** Put TLS in front of a network listener; its private token(s) authorize this installation. */
  http?: {
    host?: string;
    port: number;
    tokenFile?: string;
    clients?: ServiceHttpClient[];
    allowDelegates?: boolean;
    maxBodyBytes?: number;
  };
  storage?: ServiceStorageConfig;
  namespace?: string;
  progressNotes?: boolean;
  usersFile?: string;
  names?: string[];
  /** Explicit synthetic inference; retained stores cannot switch between demo and live. */
  demo?: boolean;
  updateDefinitions?: boolean | "when-idle" | "live";
  /** Disable factory schedules without disabling recovery of admitted work. */
  schedules?: boolean;
  definitionResources?: boolean;
  /** The installed workspace controller and pinned image for agents that select `workspace: "chat"`. */
  workspace?: ChatWorkspaceHost;
  adapters?: { module: string; optionsFile: string }[];
  mcpServers?: McpServers;
};

export type ServiceListener =
  | string
  | {
      host?: string;
      port: number;
      maxBodyBytes?: number;
      authorize(request: IncomingMessage): boolean | ClientGrant | Promise<boolean | ClientGrant>;
    };

const DEFAULT_COMMAND_MAX_BYTES = 64 * 1024 * 1024;
const WATCH_MAX_BYTES = 64 * 1024;

async function readJsonBody(incoming: IncomingMessage, maxBytes: number): Promise<any> {
  const declared = incoming.headers["content-length"];
  if (declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      incoming.pause();
      throw new ServiceError("Request body is too large.", 413);
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of incoming) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      incoming.pause();
      throw new ServiceError("Request body is too large.", 413);
    }
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function writeSnapshot(response: ServerResponse, snapshot: unknown) {
  if (response.destroyed) return;
  if (response.write(JSON.stringify({ snapshot }) + "\n")) return;
  await new Promise<void>(resolve => {
    const done = () => { response.off("drain", done); response.off("close", done); resolve(); };
    response.once("drain", done); response.once("close", done);
  });
}

export type ServiceAdapterContext = {
  cwd: string;
  connectModels: (models: ReturnType<typeof createModels>) => Promise<ModelChoice[]>;
};

/** Bind a company-owned ChatService without creating another native owner.
 * Closing the listener disconnects clients only; the caller still owns service.close(). */
export async function serveService(owner: ServiceOperations | (() => ServiceOperations | undefined), listener: ServiceListener, adapters: Awaited<ReturnType<typeof run>>["adapters"] = [], metadata: ServiceMetadata = {},
  options: { /** Observes each dispatched command and its completion; reads included. */ onCommand?: (method: ServiceCommand["method"], phase: "start" | "end") => void } = {}) {
  const socket = typeof listener === "string" ? listener : undefined;
  if (socket) {
    if (resolve(socket) !== socket) throw new Error("socket must be an absolute path.");
    const socketDirectory = dirname(socket);
    await mkdir(socketDirectory, { recursive: true, mode: 0o700 });
    const directory = await lstat(socketDirectory);
    if (!directory.isDirectory() || (directory.mode & 0o077) || directory.uid !== process.getuid?.()) throw new Error("The service socket needs an owner-only directory.");
  } else if (typeof listener === "string" || typeof listener.authorize !== "function") {
    throw new Error("A network listener needs an authorization binding.");
  }
  const maxCommandBytes = typeof listener === "string" ? DEFAULT_COMMAND_MAX_BYTES * 4 : (listener.maxBodyBytes ?? DEFAULT_COMMAND_MAX_BYTES);
  const server = createServer(async (incoming, response) => {
    response.setHeader("content-type", "application/json");
    if (incoming.method !== "POST" || !["/v1/commands", "/v1/watch"].includes(incoming.url ?? "")) {
      response.writeHead(404).end(JSON.stringify({ error: "Use the agent client API." })); return;
    }
    const service = typeof owner === "function" ? owner() : owner;
    if (!service) {
      response.writeHead(503).end(JSON.stringify({ error: "Service is starting." })); return;
    }
    try {
      let grant: ClientGrant;
      if (typeof listener === "string") {
        grant = LOCAL_SOCKET_GRANT;
      } else {
        const auth = await listener.authorize(incoming);
        if (!auth) {
          response.writeHead(401).end(JSON.stringify({ error: "Unauthorized." })); return;
        }
        grant = normalizeGrant(auth);
      }
      const payload = await readJsonBody(incoming, incoming.url === "/v1/watch" ? WATCH_MAX_BYTES : maxCommandBytes);
      const command = payload.command ?? payload;
      const actor: ClientUser | undefined = payload.actor;
      const expected: ServiceExpectation | undefined = payload.expected;
      // Compare in this same request before dispatch. A separate info preflight
      // cannot bind a Unix pathname that another installation may replace.
      if (expected && ((expected.stateRoot !== undefined && expected.stateRoot !== metadata.stateRoot) ||
          (expected.identity !== undefined && expected.identity !== metadata.identity)))
        throw new ServiceError("The service owner identity changed. Reconnect using the intended installation; no command was dispatched.", 409);
      if (incoming.url === "/v1/watch") {
        if (typeof payload.id !== "string" || !payload.id) throw new Error("A conversation ID is required.");
        await authorizeChatAccess(service, grant, payload.id, "read", actor);
        let watch: Awaited<ReturnType<ServiceOperations["watch"]>> | undefined;
        let disconnected = false;
        response.setHeader("content-type", "application/x-ndjson");
        response.setHeader("cache-control", "no-store");
        response.setHeader("x-accel-buffering", "no");
        response.once("close", () => { disconnected = true; void watch?.stop().catch(() => {}); });
        watch = await service.watch(payload.id, snapshot => writeSnapshot(response, snapshot));
        if (disconnected) await watch.stop();
        else void watch.closed.then(() => response.end(), error => {
          if (!response.destroyed) response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Observation failed." }) + "\n");
        });
        return;
      }
      let result;
      if (command.method === "info") result = metadata;
      else if (command.method === "status") {
        if (!service.activity) throw new ServiceError("This service does not expose activity.", 409);
        const caller = resolveCaller(service, grant, actor);
        const activity = await service.activity();
        if (caller.kind === "operator") {
          const adapterBusy = (await Promise.all(adapters.map(adapter => adapter.busy?.() ?? false))).some(Boolean);
          result = { ...activity, adapterBusy, busy: activity.busy || adapterBusy, restartSafe: activity.restartSafe && !adapterBusy };
        } else {
          const visible = new Set((await service.list()).filter(chat => canViewChat(caller, chat)).map(chat => chat.id));
          const hosts = activity.hosts
            .filter(host => !host.chat || visible.has(host.chat))
            .map(host => {
              const conversations = host.conversations.filter(item => visible.has(item.id));
              return { ...host, conversations, busy: conversations.length > 0,
                restartSafe: conversations.every(item => item.tasks.every(task => task.restartSafe)) };
            });
          result = { hosts, adapterBusy: false, busy: hosts.some(host => host.busy), restartSafe: hosts.every(host => host.restartSafe) };
        }
      } else {
        const observation = new AbortController();
        const disconnected = () => observation.abort();
        response.once("close", disconnected);
        options.onCommand?.(command.method, "start");
        try {
          result = await dispatchCommand(service, command, observation.signal, grant, actor,
            async () => (await Promise.all(adapters.map(adapter => adapter.busy?.() ?? false))).some(Boolean));
        }
        finally { response.off("close", disconnected); options.onCommand?.(command.method, "end"); }
      }
      response.end(JSON.stringify({ result }));
    } catch (error) {
      const code = error instanceof ServiceError ? error.status
        : typeof (error as { status?: number }).status === "number" ? (error as { status?: number }).status!
        : 400;
      const status = [400, 401, 403, 404, 409, 413, 415, 503].includes(code) ? code : 400;
      if (status === 413 && !response.headersSent) response.setHeader("connection", "close");
      const message = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
      if (response.headersSent) response.end(message + "\n");
      else response.writeHead(status).end(message);
    }
  });
  server.headersTimeout = 30_000;
  // Large attachments and slow local uploads have no overall streaming timeout.
  server.requestTimeout = 0;
  let listening = false;
  try {
    const exists = socket && await lstat(socket).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (socket && exists) {
      if (!exists.isSocket()) throw new Error("The service socket path is not a socket.");
      await serviceRequest(socket, { method: "agents" }).then(() => {
        throw new Error("A service is already listening on this socket.");
      }, async error => {
        if (error.code !== "ECONNREFUSED") throw error;
        await unlink(socket);
      });
    }
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      const ready = () => { server.off("error", reject); accept(); };
      if (typeof listener === "string") server.listen(listener, ready);
      else server.listen(listener.port, listener.host ?? "127.0.0.1", ready);
    });
    listening = true;
    if (socket) await chmod(socket, 0o600);
  } catch (error) { if (listening) server.close(); throw error; }
  let closing: Promise<void> | undefined;
  return { address: server.address(), close: () => closing ??= new Promise<void>((accept, reject) => {
    server.close(error => error ? reject(error) : accept());
    server.closeAllConnections();
  }) };
}

async function resolveServiceStorage(config: Extract<ServiceStorageConfig, { type: "postgres" }>) {
  const connectionString = (await readFile(config.urlFile, "utf8")).trim();
  if (!connectionString) throw new Error("PostgreSQL storage urlFile is empty.");
  const ca = config.caFile ? await readFile(config.caFile, "utf8") : undefined;
  let pg: {
    createPostgresStorageFactory(options: { connectionString: string; ca?: string; prefix: string }): import("./runtime.js").StorageFactory;
    createPostgresArtifactBackend(options: { connectionString: string; ca?: string; prefix: string }): import("./artifacts.js").ArtifactOptions["backend"];
  };
  try {
    const specifier = "@dispatch/postgres";
    pg = await import(specifier);
  } catch (error) {
    throw new Error("storage.type 'postgres' requires @dispatch/postgres to be installed.", { cause: error });
  }
  const conn = { connectionString, ...(ca !== undefined ? { ca } : {}), prefix: config.prefix };
  const storage = pg.createPostgresStorageFactory(conn);
  const artifacts = config.artifacts === "local" ? undefined : { backend: pg.createPostgresArtifactBackend(conn) };
  return { storage, artifacts };
}

async function loadHttpAuthorizer(http: NonNullable<ServiceConfig["http"]>) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const entries: { expected: Buffer; grant: ClientGrant }[] = [];
  if (http.tokenFile) {
    const secret = (await readFile(http.tokenFile, "utf8")).trim();
    if (!secret) throw new Error("The service token file is empty.");
    entries.push({
      expected: digest(`Bearer ${secret}`),
      grant: { kind: "operator", allowLocal: false, allowDelegates: http.allowDelegates ?? true, trustWebScopes: [] },
    });
  }
  const seenIds = new Set<string>();
  for (const client of http.clients ?? []) {
    if (!client.id?.trim() || seenIds.has(client.id)) throw new Error("Each http.clients entry needs a unique id.");
    seenIds.add(client.id);
    const secret = (await readFile(client.tokenFile, "utf8")).trim();
    if (!secret) throw new Error(`The service token file for http client ${client.id} is empty.`);
    let grant: ClientGrant;
    if (client.kind === "web-bridge") {
      if (!/^https?:\/\/[^/]+$/.test(client.scope)) throw new Error(`http client ${client.id} needs an origin scope without trailing slash.`);
      grant = { kind: "web-bridge", scope: client.scope };
    } else if (client.kind === "user") {
      if (!client.userId?.trim()) throw new Error(`http client ${client.id} needs a userId.`);
      grant = { kind: "user", userId: client.userId };
    } else if (client.kind === "operator") {
      grant = { kind: "operator", allowLocal: false, allowDelegates: client.allowDelegates ?? true, trustWebScopes: [] };
    } else {
      throw new Error(`Unsupported http client kind on ${(client as { id?: string }).id ?? "unknown"}.`);
    }
    entries.push({ expected: digest(`Bearer ${secret}`), grant });
  }
  if (!entries.length) throw new Error("Configure http.tokenFile or http.clients.");
  return (request: IncomingMessage): ClientGrant | false => {
    const candidate = digest(request.headers.authorization ?? "");
    let matched: ClientGrant | false = false;
    for (const entry of entries) {
      if (timingSafeEqual(candidate, entry.expected)) matched = entry.grant;
    }
    return matched;
  };
}

/** One supervised service owns native sessions; local clients never own its lifetime. */
export async function startService(config: ServiceConfig, options: { signal?: AbortSignal } = {}) {
  let settings = serviceSettings(config);
  for (const field of ["root", "stateRoot", "cwd"] as const) {
    if (!config[field] || resolve(config[field]) !== config[field]) throw new Error(`${field} must be an absolute path.`);
  }
  if (!config.socket && !config.http) throw new Error("Configure a socket or HTTP listener.");
  const connections = hostModels(config, config.cwd);
  const connectModels: ServiceAdapterContext["connectModels"] = models => connections.connect(models, options.signal);
  const closeModels = () => connections.close();
  const preparedAdapters: Awaited<ReturnType<typeof run>>["adapters"] = [];
  let runtime: Awaited<ReturnType<typeof run>> | undefined;
  const listeners: Awaited<ReturnType<typeof serveService>>[] = [];
  try {
    const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
    await connectModels(models);
    settings = serviceSettings(config, models);
    const adapters: Adapter[] = [];
    for (const adapter of config.adapters ?? []) {
      const modulePath = adapter.module.startsWith(".") || adapter.module.startsWith("/")
        ? pathToFileURL(resolve(config.root, adapter.module)).href : adapter.module;
      const module = await import(modulePath);
      const options = JSON.parse(await readFile(adapter.optionsFile, "utf8"));
      adapters.push(await module.createAdapter(options, { cwd: config.cwd, connectModels } satisfies ServiceAdapterContext));
    }
    await privateStateDirectory(config.stateRoot);
    const metadata: ServiceMetadata = { ...(config.usersFile ? { usersConfigured: true } : {}), stateRoot: await realpath(config.stateRoot), defaultAgent: await defaultAgent(config.root).catch(() => undefined) };
    if (config.socket) listeners.push(await serveService(() => runtime?.service, config.socket, preparedAdapters, metadata));
    if (config.http) {
      const authorize = await loadHttpAuthorizer(config.http);
      listeners.push(await serveService(() => runtime?.service, { ...config.http, authorize }, preparedAdapters, metadata));
    }
    const runner = createRunner({ namespace: config.namespace, progressNotes: config.progressNotes });
    let storageFactory: Awaited<ReturnType<typeof resolveServiceStorage>> | undefined;
    if (config.storage?.type === "postgres") {
      storageFactory = await resolveServiceStorage(config.storage);
    }
    const { storage: _storageConfig, ...runConfig } = config;
    runtime = await run({
      ...runConfig, runner, models, adapters, settings, reviewActions: configuredReviewActions(config),
      ...(storageFactory ? { storage: storageFactory.storage, ...(storageFactory.artifacts ? { artifacts: storageFactory.artifacts } : {}) } : {}),
    });
    preparedAdapters.push(...runtime.adapters);
    options.signal?.throwIfAborted();
  } catch (error) {
    try { await Promise.all(listeners.map(listener => listener.close())); } finally {
      try { await runtime?.close(); } finally { await closeModels(); }
    }
    throw error;
  }
  let closing: Promise<void> | undefined;
  return { ...runtime, close: () => closing ??= (async () => {
    try { await Promise.all(listeners.map(listener => listener.close())); } finally {
      try { await runtime!.close(); } finally { await closeModels(); }
    }
  })() };
}

export { serviceRequest, connectClient } from "./client.js";
export type * from "./protocol.js";
export { ServiceError } from "./protocol.js";
export { connectInTerminal } from "./service-terminal.js";
export type { ServiceTerminalOptions } from "./service-terminal.js";
