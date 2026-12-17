import { McpServer, fromJsonSchema, type CallToolResult } from "@modelcontextprotocol/server";
import { observeUsage } from "./provider-usage.js";
import { PassThrough } from "node:stream";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export { recordProviderUsage, type ProviderUsage } from "./provider-usage.js";

export const MAX_TEXT_BYTES = 120_000;

export function truncateText(text: string, maxBytes = MAX_TEXT_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid byte limit.");
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end) + "\n\n[truncated " + (bytes.length - end) + " bytes; narrow the query or specify fields/range]";
}

export function textResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: truncateText(String(value)) }] };
}
export function jsonResult(value: unknown) { return textResult(JSON.stringify(value, null, 2)); }
export function errorResult(message: unknown): CallToolResult { return { ...textResult(message), isError: true }; }

export type StdioTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  handler(args: Record<string, unknown>): CallToolResult | Promise<CallToolResult>;
};

/** Serve application tools over the SDK's stdio transport. */
export function startStdioMcpServer({ name, version = "1.0.0", tools }: {
  name: string; version?: string; tools: readonly StdioTool[];
}) {
  const observe = process.env.DISPATCH_MCP_USAGE ? observeUsage() : undefined;
  const server = new McpServer({ name, version });
  for (const tool of tools) {
    const inputSchema = fromJsonSchema<Record<string, unknown>>({ type: "object", ...tool.inputSchema });
    server.registerTool(tool.name, { description: tool.description, inputSchema },
      async args => observe ? observe(tool.name, () => tool.handler(args)) : tool.handler(args));
  }
  // One-shot callers close stdin immediately. Let the SDK flush every pending response first.
  const input = new PassThrough();
  const transport = new StdioServerTransport(input);
  const handle = serveStdio(() => server, { transport });
  const receive = transport.onmessage!;
  const send = transport.send.bind(transport);
  let pending = 0, eof = false;
  transport.onmessage = message => {
    if ("id" in message && "method" in message) pending++;
    receive(message);
  };
  transport.send = async message => {
    try { await send(message); }
    finally {
      if ("id" in message && !("method" in message)) pending--;
      if (eof && !pending) input.end();
    }
  };
  process.stdin.once("end", () => { eof = true; if (!pending) input.end(); });
  process.stdin.pipe(input, { end: false });
  return handle;
}
