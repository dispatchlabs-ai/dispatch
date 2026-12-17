import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { toolUsageContext } from "@dispatch/runner/gateway";
import { validateRoute, type ToolUsageConfig, type ToolUsageRoute } from "./tool-usage.js";
import { Type } from "typebox";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  McpAuthRequiredError,
  McpClient,
  McpConnectionClosedError,
  McpSessionExpiredError,
  StdioTransport,
  StreamableHttpTransport,
  createMcpToolName,
  mcpNamespace,
  normalizeMcpInputSchema,
  toLlmContent,
  validateMcpServerConfig,
  type CallToolResult,
  type McpServerConfig,
  type Tool,
} from "@earendil-works/pi-mcp";

export type CloudMcpServers = Record<
  string,
  McpServerConfig & { usage?: Record<string, ToolUsageConfig>; tools?: string[]; headersCommand?: string[]; headerFile?: string }
>;

export interface CloudMcpToolSpec {
  metered?: boolean;
  server: string;
  toolName: string;
  registeredName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const executeFile = promisify(execFile);

async function credentialHeaders(
  name: string,
  command: string[],
  cwd: string,
  forceRefresh = false,
): Promise<Record<string, string>> {
  try {
    const { stdout } = await executeFile(command[0]!, command.slice(1), {
      cwd,
      env: forceRefresh ? { ...process.env, DISPATCH_MCP_FORCE_REFRESH: "1" } : process.env,
    });
    const headers: unknown = JSON.parse(stdout);
    if (headers && typeof headers === "object" && !Array.isArray(headers) && Object.values(headers).every(v => typeof v === "string")) {
      return headers as Record<string, string>;
    }
  } catch { /* Never echo secret output */ }
  throw new Error(`MCP server ${name}: headersCommand must return a JSON object of HTTP headers.`);
}

async function fileHeaders(name: string, file: string): Promise<Record<string, string>> {
  try {
    const raw = (await readFile(file, "utf8")).trim();
    if (!raw) return {};
    if (raw.startsWith("{")) {
      const headers: unknown = JSON.parse(raw);
      if (headers && typeof headers === "object" && !Array.isArray(headers) && Object.values(headers).every(v => typeof v === "string")) {
        return headers as Record<string, string>;
      }
      throw new Error("invalid");
    }
    const headers: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const sep = trimmed.indexOf(":");
      if (sep <= 0) throw new Error("invalid");
      headers[trimmed.slice(0, sep).trim()] = trimmed.slice(sep + 1).trim();
    }
    return headers;
  } catch { /* Never echo secret content */ }
  throw new Error(`MCP server ${name}: headerFile must be a readable JSON object or Header: Value file.`);
}

/**
 * Coordinator-side MCP bridge. Owns all MCP credentials and connections so Fargate worker
 * containers never hold Wiki, Wiki.js, or archive tokens.
 */
export class CloudMcpBridge {
  private readonly connections: { close(): Promise<void> }[] = [];
  private readonly clients = new Map<string, { client: () => Promise<McpClient>; allowed?: string[]; timeoutMs: number }>();
  private readonly toolsByServer = new Map<string, CloudMcpToolSpec[]>();

  private readonly routes = new Map<string, Map<string, ToolUsageRoute>>();

  private constructor() {}

  usageFor(server: string, tool: string) {
    return this.routes.get(server)?.get(tool);
  }

  static async open(servers: CloudMcpServers | undefined, cwd: string, metering = false): Promise<CloudMcpBridge> {
    const bridge = new CloudMcpBridge();
    if (!servers || !Object.keys(servers).length) return bridge;

    const payers = new Map<string, string>();
    const namespaces = new Set<string>();
    const discovered: { server: string; tool: Tool }[] = [];

    try {
      for (const [name, entry] of Object.entries(servers)) {
        if (entry.enabled === false) continue;
        const validated = validateMcpServerConfig(name, entry, { checkMetadataDocumentCallback: () => undefined });
        if (validated.kind === "invalid") throw new Error(`MCP ${validated.error}`);
        if (namespaces.has(mcpNamespace(name))) throw new Error(`MCP server ${name} collides on normalized namespace.`);
        namespaces.add(mcpNamespace(name));

        const routes = new Map<string, ToolUsageRoute>();
        if (metering && entry.usage) {
          const hostedExa = validated.kind !== "stdio" && new URL(validated.config.url).origin === "https://mcp.exa.ai";
          for (const [tool, route] of Object.entries(entry.usage)) {
            validateRoute(route, payers);
            routes.set(tool, { route, hostedExa });
          }
          bridge.routes.set(name, routes);
        }
        const eleven = [...routes.keys()].filter(tool => routes.get(tool)?.route.service === "elevenlabs");

        const expand = (value: string) =>
          value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, variable: string) => {
            const resolved = process.env[variable];
            if (resolved === undefined) throw new Error(`MCP server ${name}: environment variable ${variable} is not set.`);
            return resolved;
          });
        const resolvePath = (value: string) => {
          const expanded = expand(value);
          return expanded.startsWith("~/") ? resolve(homedir(), expanded.slice(2)) : expanded;
        };
        const expandMap = (entries: Record<string, string> | undefined) =>
          entries === undefined ? undefined : Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, expand(v)]));

        const dynamicHeaders = async (forceRefresh = false): Promise<Record<string, string>> => ({
          ...(entry.headerFile ? await fileHeaders(name, resolve(cwd, resolvePath(entry.headerFile))) : {}),
          ...(entry.headersCommand ? await credentialHeaders(name, entry.headersCommand.map(resolvePath), cwd, forceRefresh) : {}),
        });
        const hasDynamicHeaders = Boolean(entry.headerFile || entry.headersCommand);
        const dynamicFetch: typeof fetch | undefined = hasDynamicHeaders
          ? async (input, init) => {
              const applyHeaders = async (forceRefresh: boolean) => {
                const headers = new Headers(init?.headers);
                for (const [k, v] of Object.entries(await dynamicHeaders(forceRefresh))) headers.set(k, v);
                return { ...init, headers };
              };
              const first = await fetch(input, await applyHeaders(false));
              if (first.status !== 401) return first;
              await first.body?.cancel().catch(() => {});
              return fetch(input, await applyHeaders(true));
            }
          : undefined;

        const transport = async () =>
          validated.kind === "stdio"
            ? new StdioTransport({
                command: resolvePath(validated.config.command),
                args: validated.config.args?.map(resolvePath),
                env: routes.size
                  ? { ...expandMap(validated.config.env), DISPATCH_MCP_USAGE: JSON.stringify(eleven) }
                  : expandMap(validated.config.env),
                cwd: resolve(cwd, resolvePath(validated.config.cwd ?? ".")),
                maxMessageBytes: Infinity,
              })
            : new StreamableHttpTransport({
                url: validated.config.url,
                headers: expandMap(validated.config.headers),
                ...(dynamicFetch ? { fetch: dynamicFetch } : {}),
                maxMessageBytes: Infinity,
              });

        let current: McpClient | undefined;
        let connecting: Promise<McpClient> | undefined;
        let closed = false;
        const timeoutMs = (entry.timeout ?? 120) * 1000;

        const getClient = (): Promise<McpClient> => {
          if (closed) return Promise.reject(new Error(`MCP server ${name} is shutting down.`));
          if (connecting) return connecting;
          if (current?.connectionState === "connected") return Promise.resolve(current);
          const previous = current;
          const next = new McpClient({ name: "dispatch-coordinator", version: "1", requestTimeoutMs: timeoutMs });
          current = next;
          connecting = (async () => {
            await previous?.close().catch(() => {});
            const nextTransport = await transport();
            if (closed) throw new Error(`MCP server ${name} is shutting down.`);
            await next.connect(nextTransport);
            return next;
          })().finally(() => { connecting = undefined; });
          return connecting;
        };

        bridge.connections.push({
          close: async () => {
            closed = true;
            const pending = connecting?.catch(() => {});
            try { await current?.close(); } finally { await pending; }
          },
        });
        bridge.clients.set(name, { client: getClient, allowed: entry.tools, timeoutMs });

        const connected = await getClient();
        const tools = connected.serverCapabilities?.tools ? await connected.listTools() : [];
        const allowed = entry.tools;
        for (const toolName of new Set([...(allowed ?? []), ...routes.keys()])) {
          if (!tools.some(t => t.name === toolName)) {
            throw new Error(`MCP server ${name} does not advertise configured tool ${toolName}.`);
          }
        }
        for (const tool of tools) {
          if (allowed === undefined || allowed.includes(tool.name)) discovered.push({ server: name, tool });
        }
      }

      const counts = new Map<string, number>();
      for (const { server, tool } of discovered) {
        const reg = createMcpToolName(server, tool.name);
        counts.set(reg, (counts.get(reg) ?? 0) + 1);
      }
      const assigned = new Set<string>();
      for (const { server, tool } of discovered) {
        const registeredName = createMcpToolName(server, tool.name, candidate => (counts.get(candidate) ?? 0) > 1 || assigned.has(candidate));
        assigned.add(registeredName);
        const spec: CloudMcpToolSpec = {
          server,
          toolName: tool.name,
          ...(bridge.usageFor(server, tool.name) ? { metered: true } : {}),
          registeredName,
          description: tool.description?.trim() || tool.title || `MCP tool ${tool.name} from ${server}`,
          inputSchema: normalizeMcpInputSchema(tool.inputSchema) as Record<string, unknown>,
        };
        const list = bridge.toolsByServer.get(server) ?? [];
        list.push(spec);
        bridge.toolsByServer.set(server, list);
      }
      return bridge;
    } catch (error) {
      await bridge.close().catch(() => {});
      throw error;
    }
  }

  describe(serverNames: readonly string[]): CloudMcpToolSpec[] {
    const out: CloudMcpToolSpec[] = [];
    for (const name of serverNames) {
      const specs = this.toolsByServer.get(name);
      if (specs) out.push(...specs);
    }
    return out;
  }

  hasServer(name: string): boolean {
    return this.clients.has(name);
  }

  async callTool(server: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    const entry = this.clients.get(server);
    if (!entry) throw new Error(`MCP server ${server} is not connected on this Coordinator.`);
    if (entry.allowed && !entry.allowed.includes(toolName)) {
      throw new Error(`MCP server ${server} does not grant tool ${toolName}.`);
    }
    signal?.throwIfAborted();
    const connection = await entry.client();
    try {
      return await connection.callTool(toolName, args, { signal, timeoutMs: entry.timeoutMs });
    } catch (error) {
      if (
        error instanceof McpConnectionClosedError ||
        error instanceof McpSessionExpiredError ||
        error instanceof McpAuthRequiredError
      ) {
        await connection.close().catch(() => {});
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.connections.map(c => c.close()));
  }
}

export type CloudMcpCaller = (server: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal, usage?: string) => Promise<CallToolResult>;

/** Worker-side Pi Durable extension factory that proxies configured MCP servers over the Coordinator WSS channel. */
export function createCoordinatorMcpExtensions(specs: readonly CloudMcpToolSpec[], call: CloudMcpCaller): Record<string, Extension> {
  const byServer = new Map<string, ToolRegistration[]>();
  for (const spec of specs) {
    const registration: ToolRegistration = defineTool({
      name: spec.registeredName,
      description: spec.description,
      parameters: Type.Unsafe(spec.inputSchema),
      async execute(args, api, ctx) {
        const usage = spec.metered ? await toolUsageContext(api, ctx) : undefined;
        const result = await call(spec.server, spec.toolName, (args ?? {}) as Record<string, unknown>, ctx.abortSignal, usage);
        const content = toLlmContent(result);
        if (result.isError) {
          const text = content
            .flatMap(part => (part.type === "text" ? [part.text] : []))
            .join("\n")
            .trim();
          throw new Error(text || `MCP tool ${spec.server}/${spec.toolName} returned an error.`);
        }
        return {
          output: content,
          details: { server: spec.server, tool: spec.toolName },
        };
      },
    });
    const list = byServer.get(spec.server) ?? [];
    list.push(registration);
    byServer.set(spec.server, list);
  }
  const extensions: Record<string, Extension> = Object.create(null);
  for (const [server, tools] of byServer) {
    extensions[server] = defineExtension({ name: `mcp:${server}`, tools });
  }
  return extensions;
}
