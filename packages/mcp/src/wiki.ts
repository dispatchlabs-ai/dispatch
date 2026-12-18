import { createHash, randomUUID, sign } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { jsonResult, type StdioTool } from "./stdio.js";

interface Credentials {
  agent: string;
  key: string;
  endpoint?: string;
  privateKey?: string;
  privateKeyFile?: string;
  scope?: string;
}

interface Options {
  credentials: Credentials | string;
  endpoint: string;
  cacheFile: string;
  /** Trusted local proxy. The assertion audience remains the canonical origin. */
  proxyOrigin?: string;
  forceRefresh?: boolean;
}

type Tokens = { access_token: string; expires_in: number; wiki_run?: string };
type Cache = { identity: string; access_token: string; expiresAt: number; wiki_run?: string; runExpiresAt: number };
const encode = (object: object) => Buffer.from(JSON.stringify(object)).toString("base64url");

/** Obtain an Agent Wiki MCP header in the coordinator process. */
export async function wikiHeaders({ credentials, endpoint, proxyOrigin, cacheFile, forceRefresh }: Options) {
  const config: Credentials = typeof credentials === "string" ? JSON.parse(await readFile(credentials, "utf8")) : credentials;
  const { agent, key, scope } = config;
  const { origin, protocol } = new URL(config.endpoint ?? endpoint);
  if (protocol !== "https:" || !agent || !key) throw Error("Expected an HTTPS wiki endpoint, agent and signing key ID.");
  const api = new URL(proxyOrigin || origin);
  if (api.origin !== origin && !(["http:", "https:"].includes(api.protocol) &&
    ["127.0.0.1", "[::1]", "localhost"].includes(api.hostname))) throw Error("Expected a loopback wiki proxy.");
  const identity = createHash("sha256").update(JSON.stringify([origin, agent, key, scope])).digest("hex");
  let cache: Cache | undefined;
  try {
    const saved = JSON.parse(await readFile(cacheFile, "utf8"));
    if (saved?.identity === identity) cache = saved;
  } catch { /* A missing or invalid cache requires a new exchange. */ }
  const start = Date.now(), fresh = start + 60_000, runSeconds = 86400;
  if (!forceRefresh && cache?.access_token && cache.expiresAt > fresh) {
    return { Authorization: `Bearer ${cache.access_token}` };
  }
  const run = cache?.wiki_run && cache.runExpiresAt > fresh ? cache : undefined;
  const now = Math.floor(start / 1000);
  const input = encode({ alg: "RS256", typ: "JWT", kid: key }) + "." + encode({
    iss: agent, sub: agent, aud: origin, iat: now, exp: now + 60, jti: randomUUID(),
    wiki_key: key, wiki_run_duration: runSeconds, wiki_run: run?.wiki_run,
  });
  const pem = config.privateKey || (config.privateKeyFile && await readFile(config.privateKeyFile, "utf8"));
  if (!pem) throw Error("Missing wiki signing key.");
  const assertion = input + "." + sign("RSA-SHA256", Buffer.from(input), pem).toString("base64url");
  const response = await fetch(api.origin + "/oauth/token", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({
      grant_type: "client_credentials", client_id: agent,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion, resource: origin + "/mcp", ...(scope ? { scope } : {}),
    }),
  });
  if (!response.ok) throw Error(`Wiki OAuth token exchange failed (HTTP ${response.status}).`);
  const tokens: Tokens = await response.json();
  if (!tokens.access_token || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) {
    throw Error("Invalid Wiki OAuth token response.");
  }
  const next: Cache = {
    identity, access_token: tokens.access_token, expiresAt: start + tokens.expires_in * 1000,
    wiki_run: tokens.wiki_run ?? run?.wiki_run, runExpiresAt: run?.runExpiresAt ?? start + runSeconds * 1000,
  };
  const temp = cacheFile + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    await rename(temp, cacheFile);
  } catch {
    // The exchange succeeded. Retry caching on a later request.
    await rm(temp, { force: true }).catch(() => {});
  }
  return { Authorization: `Bearer ${tokens.access_token}` };
}

export interface WikiClusterArticle {
  id: string;
  title?: string;
  topic?: string;
  chars: number;
  updated_at?: string;
  revision_id?: string;
  related?: string[];
  outLinks?: string[];
  url?: string;
}

export interface SelectWikiClusterOptions {
  clusterSize?: number;
  targetChars?: number;
  topic?: string | null;
  excludeTopics?: string[];
  seedId?: string | null;
  curatedAt?: Record<string, number>;
  cooldownMs?: number;
  now?: number;
}

function extractWikiLinks(body: unknown): string[] {
  const found = new Set<string>();
  if (typeof body !== "string") return [];
  for (const m of body.matchAll(/\[\[([a-z0-9-]+)(?:[#|][^\]]*)?\]\]/g)) found.add(m[1]);
  for (const m of body.matchAll(/\/wiki\/([a-z0-9-]+)(?:\/|#|\))/g)) found.add(m[1]);
  return [...found];
}

export function selectWikiCluster(
  articles: readonly WikiClusterArticle[],
  {
    clusterSize = 4,
    targetChars = 25000,
    topic = null,
    excludeTopics = ["Repository source records"],
    seedId = null,
    curatedAt = {},
    cooldownMs = 7 * 24 * 60 * 60_000,
    now = Date.now(),
  }: SelectWikiClusterOptions = {},
): { seed: string | null; cluster: WikiClusterArticle[] } {
  const excludedSet = new Set((excludeTopics ?? []).map(t => String(t).toLowerCase()));
  const byId = new Map(articles.map(a => [a.id, a]));
  const neighbors = new Map<string, Set<string>>();
  const addEdge = (a: string, b: string) => {
    if (!a || !b || a === b || !byId.has(a) || !byId.has(b)) return;
    if (!neighbors.has(a)) neighbors.set(a, new Set());
    if (!neighbors.has(b)) neighbors.set(b, new Set());
    neighbors.get(a)!.add(b);
    neighbors.get(b)!.add(a);
  };
  for (const a of articles) {
    for (const rel of a.related ?? []) addEdge(a.id, rel);
    for (const lnk of a.outLinks ?? []) addEdge(a.id, lnk);
  }
  const eligible = articles.filter(a => {
    if (a.id === "wiki-curation-log") return false;
    if (topic) return a.topic?.toLowerCase() === topic.toLowerCase();
    if (excludedSet.has((a.topic ?? "").toLowerCase())) return false;
    return true;
  });
  const isCooled = (a: WikiClusterArticle) => {
    const last = curatedAt[a.id];
    return typeof last === "number" && now - last < cooldownMs;
  };
  let seed: WikiClusterArticle | null = seedId ? (byId.get(seedId) ?? null) : null;
  if (!seed) {
    const oversized = eligible.filter(a => a.chars > targetChars && !isCooled(a)).sort((a, b) => b.chars - a.chars);
    if (oversized.length) {
      seed = oversized[0];
    } else {
      const anyOversized = eligible.filter(a => a.chars > targetChars).sort((a, b) => b.chars - a.chars);
      if (anyOversized.length) {
        seed = anyOversized[0];
      } else {
        const stalest = eligible
          .filter(a => !isCooled(a))
          .sort((a, b) => (curatedAt[a.id] ?? 0) - (curatedAt[b.id] ?? 0) || b.chars - a.chars);
        seed = stalest[0] ?? eligible[0] ?? null;
      }
    }
  }
  if (!seed) return { seed: null, cluster: [] };
  const chosen: WikiClusterArticle[] = [seed];
  const seen = new Set([seed.id]);
  const candidateNeighbors = [...(neighbors.get(seed.id) ?? [])]
    .map(id => byId.get(id))
    .filter((a): a is WikiClusterArticle => Boolean(a && a.id !== "wiki-curation-log" && !seen.has(a.id)))
    .sort((a, b) => Number(b.chars > targetChars) - Number(a.chars > targetChars) || b.chars - a.chars);
  for (const n of candidateNeighbors) {
    if (chosen.length >= clusterSize) break;
    chosen.push(n);
    seen.add(n.id);
  }
  if (chosen.length < clusterSize && seed.topic) {
    const sameTopic = eligible
      .filter(a => !seen.has(a.id) && a.topic === seed!.topic && !isCooled(a))
      .sort((a, b) => b.chars - a.chars);
    for (const a of sameTopic) {
      if (chosen.length >= clusterSize) break;
      chosen.push(a);
      seen.add(a.id);
    }
  }
  return { seed: seed.id, cluster: chosen };
}

export interface WikiCurationOptions {
  credentials: Credentials | string;
  endpoint: string;
  proxyOrigin?: string;
  cacheFile?: string;
  description?: string;
  fetchImpl?: typeof fetch;
}

/** Coordinator-side wiki curation inventory MCP tool backed by Agent Wiki RS256 OAuth headers. */
export function wikiCurationTools({
  credentials,
  endpoint,
  proxyOrigin,
  cacheFile = "/tmp/dispatch-secrets/wiki-curation-token-cache.json",
  description,
  fetchImpl = fetch,
}: WikiCurationOptions): StdioTool[] {
  const canonicalOrigin = new URL(endpoint).origin;
  const apiOrigin = proxyOrigin ? new URL(proxyOrigin).origin : canonicalOrigin;

  return [
    {
      name: "wiki_inventory_cluster",
      description:
        description ??
        `Inventory all articles on ${canonicalOrigin} via /api/articles/catalog.json, measure sizes and link graph, and pick the next bounded cluster for wiki-editor.`,
      inputSchema: {
        type: "object",
        properties: {
          clusterSize: { type: "integer", minimum: 1, maximum: 10, default: 4 },
          targetChars: { type: "integer", minimum: 5000, maximum: 100000, default: 25000 },
          topic: { type: "string" },
          excludeTopics: {
            type: "array",
            items: { type: "string" },
            default: ["Repository source records"],
            description: "Archive topics excluded from routine curation unless explicitly requested via topic.",
          },
          seedId: { type: "string" },
          cooldownDays: { type: "number", minimum: 0, maximum: 90, default: 7 },
          curatedAt: { type: "object", description: "Map of articleId -> epoch ms from wiki_editor_history" },
        },
      },
      async handler(args) {
        const clusterSize = Number(args.clusterSize ?? 4);
        const targetChars = Number(args.targetChars ?? 25000);
        const topic = args.topic ? String(args.topic) : null;
        const excludeTopics = Array.isArray(args.excludeTopics)
          ? args.excludeTopics.map(String)
          : ["Repository source records"];
        const seedId = args.seedId ? String(args.seedId) : null;
        const cooldownDays = Number(args.cooldownDays ?? 7);
        const curatedAt =
          args.curatedAt && typeof args.curatedAt === "object" && !Array.isArray(args.curatedAt)
            ? (args.curatedAt as Record<string, number>)
            : {};

        const headers = await wikiHeaders({ credentials, endpoint, proxyOrigin, cacheFile });
        const getJson = async (pathname: string) => {
          const res = await fetchImpl(`${apiOrigin}${pathname}`, {
            headers: { ...headers, accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) throw new Error(`Wiki API ${pathname} failed (HTTP ${res.status})`);
          return res.json() as Promise<any>;
        };

        const catalog = await getJson("/api/articles/catalog.json");
        const list: any[] = Array.isArray(catalog?.articles) ? catalog.articles : Array.isArray(catalog) ? catalog : [];
        const hasBodyChars = list.length > 0 && typeof list[0]?.body_chars === "number";

        let enriched: WikiClusterArticle[];
        if (hasBodyChars) {
          enriched = list.map(item => ({
            id: item.id,
            title: item.title,
            topic: item.topic,
            chars: item.body_chars,
            updated_at: item.updated_at,
            revision_id: item.revision_id,
            related: item.related ?? [],
            outLinks: item.links ?? [],
            url: item.url,
          }));
        } else {
          enriched = [];
          const batchSize = 16;
          for (let i = 0; i < list.length; i += batchSize) {
            const batch = list.slice(i, i + batchSize);
            const fetched = await Promise.all(
              batch.map(async item => {
                try {
                  const full = await getJson(`/api/articles/${encodeURIComponent(item.id)}.json`);
                  const body = typeof full.body === "string" ? full.body : "";
                  return {
                    id: item.id,
                    title: item.title,
                    topic: item.topic,
                    chars: body.length,
                    updated_at: item.updated_at,
                    revision_id: full.blob ?? item.revision_id,
                    related: full.related ?? [],
                    outLinks: extractWikiLinks(body),
                    url: item.url,
                  };
                } catch {
                  return {
                    id: item.id,
                    title: item.title,
                    topic: item.topic,
                    chars: 0,
                    updated_at: item.updated_at,
                    revision_id: item.revision_id,
                    related: [],
                    outLinks: [],
                    url: item.url,
                  };
                }
              }),
            );
            enriched.push(...fetched);
          }
        }

        const excludedSet = new Set(topic ? [] : excludeTopics.map(t => t.toLowerCase()));
        const curatable = enriched.filter(a => a.id !== "wiki-curation-log" && !excludedSet.has((a.topic ?? "").toLowerCase()));
        const oversized = curatable.filter(a => a.chars > targetChars).sort((a, b) => b.chars - a.chars);
        const totalChars = curatable.reduce((sum, a) => sum + (a.chars ?? 0), 0);
        const selected = selectWikiCluster(enriched, {
          clusterSize,
          targetChars,
          topic,
          excludeTopics,
          seedId,
          curatedAt,
          cooldownMs: cooldownDays * 24 * 60 * 60_000,
          now: Date.now(),
        });

        return jsonResult({
          origin: canonicalOrigin,
          totalArticles: enriched.length,
          curatableArticles: curatable.length,
          excludedTopics: topic ? [] : excludeTopics,
          totalChars,
          targetChars,
          oversizedCount: oversized.length,
          largestArticles: oversized.slice(0, 15).map(a => ({ id: a.id, title: a.title, topic: a.topic, chars: a.chars, revision_id: a.revision_id })),
          selectedSeed: selected.seed,
          cluster: selected.cluster.map(a => ({
            id: a.id,
            title: a.title,
            topic: a.topic,
            chars: a.chars,
            updated_at: a.updated_at,
            revision_id: a.revision_id,
            related: a.related,
            outLinks: (a.outLinks ?? []).slice(0, 30),
            lastCuratedAt: curatedAt[a.id] ?? null,
          })),
        });
      },
    },
  ];
}
