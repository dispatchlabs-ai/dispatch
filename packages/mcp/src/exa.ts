#!/usr/bin/env node
import { errorResult, jsonResult, recordProviderUsage, startStdioMcpServer } from "./stdio.js";

const apiKey = process.env.EXA_API_KEY?.trim();
if (!apiKey) throw new Error("Set EXA_API_KEY on the Exa MCP server.");

async function request(operation: "search" | "contents", input: Record<string, unknown>) {
  const response = await fetch("https://api.exa.ai/" + operation, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
    headers: { "content-type": "application/json", "x-api-key": apiKey! },
    body: JSON.stringify(input),
  });
  const data = await response.json().catch(() => null) as {
    results?: unknown[]; statuses?: unknown[]; requestId?: string; costDollars?: { total?: number };
  } | null;
  recordProviderUsage({
    service: "exa", operation, status: response.status, requestId: data?.requestId, dollars: data?.costDollars?.total,
    units: operation === "search" ? { searches: 1 } : undefined,
  });
  return response.ok && Array.isArray(data?.results)
    ? jsonResult({ results: data.results, statuses: data.statuses })
    : errorResult("Exa " + operation + " failed (HTTP " + response.status + ").");
}

startStdioMcpServer({
  name: "dispatch-exa",
  tools: [{
    name: "web_search_exa",
    description: "Search the web for relevant pages and text.",
    inputSchema: {
      type: "object", required: ["query"], additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1 },
        numResults: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
    handler: ({ query, numResults }) => request("search", { query, numResults, contents: { text: true } }),
  }, {
    name: "web_fetch_exa",
    description: "Read the text of one or more web pages.",
    inputSchema: {
      type: "object", required: ["urls"], additionalProperties: false,
      properties: { urls: { type: "array", minItems: 1, items: { type: "string", format: "uri" } } },
    },
    handler: ({ urls }) => request("contents", { urls, text: true }),
  }],
});
