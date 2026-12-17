import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import type { CallToolResult } from "@modelcontextprotocol/server";

/** One observed provider request. The coordinator chooses the account and payer. */
export interface ProviderUsage {
  service: string;
  operation: string;
  status?: number;
  requestId?: string;
  dollars?: number;
  units?: Partial<Record<"credits" | "characters" | "searches" | "images" | "milliseconds" | "bytes" | "tokens", number>>;
  model?: string;
}

const active = new AsyncLocalStorage<ProviderUsage[]>();
const pending = new WeakMap<object, ProviderUsage>();

/** Call inside a stdio handler once per actual request, including charged retries. */
export function recordProviderUsage(event: ProviderUsage) {
  active.getStore()?.push(event);
}

// Node fetch emits the same request object at creation and response. The
// response can arrive on a pooled socket outside the calling tool's context.
function created(message: unknown) {
  const attempts = active.getStore();
  if (!attempts) return;
  const { request } = message as { request: { method: string; origin: string; path: string } };
  if (request.method !== "POST" || String(request.origin) !== "https://api.elevenlabs.io") return;
  const path = request.path.split("?")[0];
  const operation = path === "/v1/music/video-to-music" ? "music"
    : /^\/v1\/text-to-speech\/[\w-]+(?:\/(?:stream|with-timestamps|stream\/with-timestamps))?$/.test(path) ? "speech" : undefined;
  if (!operation) return;
  const attempt = { service: "elevenlabs", operation };
  attempts.push(attempt);
  pending.set(request, attempt);
}

function headers(message: unknown) {
  const { request, response } = message as {
    request: object; response: { statusCode: number; headers: Buffer[] };
  };
  const attempt = pending.get(request);
  if (!attempt || response.statusCode < 200) return;
  pending.delete(request);
  attempt.status = response.statusCode;
  for (let i = 0; i + 1 < response.headers.length; i += 2) {
    const key = String(response.headers[i]).toLowerCase();
    const value = String(response.headers[i + 1]).trim();
    if (key === "request-id" || (key === "x-request-id" && !attempt.requestId)) attempt.requestId = value;
    if (key === "model-id") attempt.model = value;
    if (key === "character-cost" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
      attempt.units = { credits: Number(value) };
    }
  }
}

export function observeUsage() {
  const eleven = new Set<string>(JSON.parse(process.env.DISPATCH_MCP_USAGE!));
  if (eleven.size) {
    channel("undici:request:create").subscribe(created);
    channel("undici:request:headers").subscribe(headers);
  }
  return async (tool: string, invoke: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> => {
    const attempts: ProviderUsage[] = [];
    let result: CallToolResult;
    try {
      result = await active.run(attempts, invoke);
    } catch (error) {
      if (!attempts.length) throw error;
      // A provider call can succeed before storage or rendering fails.
      result = { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Tool failed." }] };
    }
    if (!attempts.length && !eleven.has(tool)) return result;
    return { ...result, _meta: { ...result._meta, "dispatch/usage": attempts } };
  };
}
