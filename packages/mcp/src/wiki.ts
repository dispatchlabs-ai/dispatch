import { createHash, randomUUID, sign } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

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
