import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ClientConnection } from "./client.js";
import type { ServiceConfig } from "./service.js";
import { chatWorkspaceHost } from "./workspace.js";
import { resolveHostRepositoryPaths } from "./workflow-repository.js";

function hostPaths(root: string, stateRoot = join(root, ".state")) {
  // Unix socket names are short even when the application lives in a deeply nested checkout.
  const key = createHash("sha256").update(stateRoot).digest("hex").slice(0, 24);
  const socket = join(tmpdir(), `dispatch-${process.getuid?.() ?? "local"}-${key}`, "host.sock");
  return { root, cwd: root, stateRoot, socket };
}

export async function localHostPaths(options: { root?: string; state?: string; socket?: string }) {
  const root = await realpath(resolve(options.root ?? "."));
  const paths = hostPaths(root, resolve(root, options.state ?? ".state"));
  if (options.socket) paths.socket = resolve(options.socket);
  return paths;
}

/** A project can share one non-secret connection file across its host and clients. */
export async function projectHostConfig(root = "."): Promise<string | undefined> {
  const path = resolve(root, "host.json");
  return readFile(path).then(() => path, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

export async function readProjectHostConfig(options: { root?: string; state?: string; socket?: string }): Promise<FileConfig | undefined> {
  const path = await projectHostConfig(options.root);
  if (!path) return undefined;
  const config = await readHostConfig(path);
  if (options.state) {
    const paths = await localHostPaths({ root: config.root, state: options.state });
    config.stateRoot = paths.stateRoot;
    if (config.socket) config.socket = paths.socket;
  }
  if (options.socket) config.socket = resolve(options.socket);
  return config;
}

function settingPath(directory: string, value: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Configured paths must be nonempty strings.");
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
  return resolve(directory, value);
}

type FileConfig = ServiceConfig & Pick<ClientConnection, "conversation" | "keyedCreation"> & { url?: string; tokenFile?: string };

/** Resolve CLI file settings before changing directories or connecting a client. */
export async function readHostConfig(filename: string): Promise<FileConfig> {
  const input: Partial<FileConfig> = JSON.parse(await readFile(filename, "utf8"));
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Host settings must be a JSON object.");
  const resolvedFile = await realpath(resolve(filename));
  const directory = dirname(resolvedFile);
  const root = input.root === undefined ? directory : settingPath(directory, input.root);
  const paths = hostPaths(root, input.stateRoot === undefined ? undefined : settingPath(directory, input.stateRoot));
  const config: FileConfig = { ...input, ...paths };
  if (input.usersFile !== undefined) config.usersFile = settingPath(directory, input.usersFile);
  if (input.cwd !== undefined) config.cwd = settingPath(directory, input.cwd);
  if (input.socket !== undefined) config.socket = settingPath(directory, input.socket);
  else if (input.http || input.url) delete config.socket;
  if (input.workspace !== undefined) config.workspace = chatWorkspaceHost(input.workspace);
  if (input.repository !== undefined) {
    config.repository = resolveHostRepositoryPaths(input.repository, value => settingPath(directory, value), resolvedFile);
  }
  if (input.gateway) {
    config.gateway = {
      ...input.gateway,
      ...(input.gateway.credentialFile !== undefined ? { credentialFile: settingPath(directory, input.gateway.credentialFile) } : {}),
    };
  }
  if (input.modelProviders) {
    if (!Array.isArray(input.modelProviders)) throw new Error("modelProviders must be a list.");
    config.modelProviders = input.modelProviders.map(binding => {
      if (!binding || typeof binding !== "object") throw new Error("Each model provider binding must be an object.");
      return { ...binding, ...(typeof binding.module === "string" && binding.module.startsWith(".") ? { module: settingPath(directory, binding.module) } : {}) };
    });
  }
  if (input.storage !== undefined) {
    if (!input.storage || typeof input.storage !== "object" || Array.isArray(input.storage)) {
      throw new Error("storage must be an object.");
    }
    if (input.storage.type === "postgres") {
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(input.storage.prefix ?? "")) {
        throw new Error("storage.prefix must start with a lowercase letter and use only lowercase letters, digits or hyphens.");
      }
      config.storage = {
        ...input.storage,
        urlFile: settingPath(directory, input.storage.urlFile),
        ...(input.storage.caFile !== undefined ? { caFile: settingPath(directory, input.storage.caFile) } : {}),
      };
    } else if (input.storage.type !== "sqlite") {
      throw new Error("storage.type must be sqlite or postgres.");
    }
  }
  if (input.adapters) {
    if (!Array.isArray(input.adapters)) throw new Error("adapters must be a list.");
    config.adapters = input.adapters.map(adapter => ({
      ...adapter,
      optionsFile: settingPath(directory, adapter.optionsFile),
    }));
  }
  if (input.http) {
    config.http = {
      ...input.http,
      ...(input.http.tokenFile !== undefined ? { tokenFile: settingPath(directory, input.http.tokenFile) } : {}),
      ...(input.http.clients !== undefined ? {
        clients: input.http.clients.map(client => ({
          ...client,
          tokenFile: settingPath(directory, client.tokenFile),
        })),
      } : {}),
    };
  }
  if (input.tokenFile !== undefined) config.tokenFile = settingPath(directory, input.tokenFile);
  return config;
}

/** Read the client endpoint from the same settings as the host. No model or tool connections are opened. */
export async function readClientConnection(filename?: string): Promise<ClientConnection> {
  filename ??= await projectHostConfig();
  if (filename === undefined) return { socket: (await localHostPaths({})).socket };
  const connection = configuredClientConnection(await readHostConfig(filename));
  if (!connection) throw new Error("Configure a service socket, a loopback HTTP listener, or a client URL for the running host.");
  return connection;
}

export function configuredClientConnection({ socket, url, tokenFile, http, conversation, keyedCreation }: FileConfig): ClientConnection | undefined {
  if (conversation !== undefined && (typeof conversation !== "string" || !conversation.trim())) throw new Error("A client conversation must be a retained conversation ID.");
  const selected = { ...(conversation && { conversation }), ...(keyedCreation !== undefined && { keyedCreation }) };
  if (socket) return { socket, ...selected };
  if (url) return { ...tokenConnection(url, tokenFile), ...selected };
  if (http) {
    const host = http.host ?? "127.0.0.1";
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
      const token = http.tokenFile ?? http.clients?.find(client => client.kind === "operator")?.tokenFile;
      if (token) return { ...tokenConnection(`http://${host === "::1" ? "[::1]" : host}:${http.port}`, token), ...selected };
    }
  }
}

function tokenConnection(url: string, tokenFile?: string): ClientConnection {
  if (!tokenFile) return { url };
  return { url, headers: async () => ({ authorization: `Bearer ${(await readFile(tokenFile, "utf8")).trim()}` }) };
}
