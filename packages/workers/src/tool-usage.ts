import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@earendil-works/pi-mcp";

/** Bound to a credential-bearing tool by the operator, never by the model. */
export interface ToolUsageConfig {
  service: string;
  account: string;
  payer?: "dispatch" | "customer" | "unknown";
  basis?: "api" | "subscription" | "unknown";
}

const label = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(v);
const natural = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export interface ToolUsageRoute {
  route: ToolUsageConfig;
  hostedExa: boolean;
}

export function validateRoute(route: ToolUsageConfig, payers: Map<string, string>) {
  const { service, account, payer = "unknown", basis = "unknown" } = route ?? {};
  if (!label(service) || !label(account) || service.length + account.length > 127
    || !["dispatch", "customer", "unknown"].includes(payer)
    || !["api", "subscription", "unknown"].includes(basis)) {
    throw Error("Invalid provider usage service, account, payer or basis.");
  }
  const key = service + ":" + account;
  if (payers.has(key) && payers.get(key) !== payer) throw Error("Conflicting payers for a provider account.");
  payers.set(key, payer);
}

function receipt(route: ToolUsageConfig, attempt: unknown) {
  if (!object(attempt) || attempt.service !== route.service || !label(attempt.operation)) return;
  const { service, payer = "unknown", basis = "unknown" } = route;
  const source = service === "exa" || service === "elevenlabs" ? service : "direct";
  const account = source === "direct" ? service + ":" + route.account : route.account;
  const status = natural(attempt.status) && attempt.status >= 100 && attempt.status <= 599 ? attempt.status : undefined;
  const outcome = !status ? "unknown" : status >= 200 && status < 300 ? "complete" : status >= 400 && status < 500 ? "rejected" : "failed";
  const units: Record<string, number> = { requests: 1 };
  if (object(attempt.units)) {
    for (const name of ["credits", "characters", "searches", "images", "milliseconds", "bytes", "tokens"]) {
      const value = attempt.units[name];
      if (natural(value)) units[name] = value;
    }
  }
  const providerId = label(attempt.requestId) ? attempt.requestId : undefined;
  const id = providerId ?? "unreported-" + randomUUID();
  const price = attempt.dollars;
  const rounded = typeof price === "number" ? Math.round(price * 1e6) : NaN;
  // Never make a missing price, unidentifiable call or sub-micro charge look free.
  const micros = providerId && typeof price === "number" && price >= 0 && natural(rounded)
    && (rounded > 0 || price === 0) ? rounded : null;
  return {
    kind: "receipt", source, account, id, operation: attempt.operation,
    model: label(attempt.model) ? attempt.model : service,
    status: status ? "http-" + status : "unknown", outcome, payer, basis, units,
    currency: "USD", micros, settlement: micros === null ? "unknown" : "settled",
  };
}

/** An empty observation means no provider request. Missing evidence stays unresolved. */
export function toolReceipts(route: ToolUsageConfig, tool: string, result: CallToolResult, hostedExa: boolean) {
  let attempts = result._meta?.["dispatch/usage"];
  if (hostedExa && route.service === "exa") {
    // Hosted MCP often provides only display text. Never parse search results for prices.
    const data = object(result.structuredContent) ? result.structuredContent : {};
    const search = tool === "web_search_exa" || tool === "web_search_advanced_exa";
    if (!search && tool !== "web_fetch_exa") return;
    attempts = [{
      service: "exa", operation: search ? "search" : "contents", requestId: data.requestId,
      dollars: object(data.costDollars) ? data.costDollars.total : undefined,
      units: search ? { searches: 1 } : undefined,
    }];
  }
  if (!Array.isArray(attempts)) return;
  const receipts = [];
  for (const attempt of attempts) {
    const event = receipt(route, attempt);
    if (!event) return;
    receipts.push(event);
  }
  return receipts;
}
