import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { sessionState, sessionLifetime as lifetime, sessionRenewal } from "./session-state.js";
import { passwordVerifier, type VerifiedAccount } from "./password-verifier.js";

const verify = await passwordVerifier(process.env.DISPATCH_SESSION_AUTH_FILE);
const cookieName = "__Host-dispatch_session";
function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
const state = await sessionState(process.env.DISPATCH_SESSION_STATE_FILE, digest(process.env.DISPATCH_ORIGIN ?? "loopback"));
const streams = new Map<string, Set<ServerResponse>>();
let unavailable = false;
let serial = Promise.resolve();

const cookie = (response: ServerResponse, token: string) => response.setHeader("set-cookie",
  `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${lifetime / 1000}`);
function revoke(key: string) {
  const active = streams.get(key);
  streams.delete(key);
  for (const stream of active ?? []) stream.end();
}

// Two-stage bounded rate limiting: per-IP sliding window + per-username failed-attempt window + scrypt concurrency cap.
const WINDOW_MS = 60_000;
const MAX_IP_ATTEMPTS = 10;
const MAX_USER_FAILURES = 6;
const MAX_BUCKETS = 4096;
const MAX_CONCURRENT_SCRYPT = 4;
const ipAttempts = new Map<string, number[]>();
const userFailures = new Map<string, number[]>();
let activeScrypt = 0;

const trustedProxies = new Set(
  (process.env.DISPATCH_TRUSTED_PROXIES ?? "").split(",").map(v => v.trim()).filter(Boolean),
);
const proxyIpHeader = process.env.DISPATCH_TRUST_PROXY_IP_HEADER?.trim().toLowerCase();

function clientIp(request: IncomingMessage): string {
  const remote = request.socket.remoteAddress ?? "unknown";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (proxyIpHeader && (isLoopback || trustedProxies.has(remote))) {
    const header = request.headers[proxyIpHeader];
    const value = typeof header === "string" ? header.split(",").at(-1)?.trim() : undefined;
    if (value) return value;
  }
  return remote;
}

function checkWindow(map: Map<string, number[]>, key: string, limit: number, now: number, record: boolean): number {
  const current = (map.get(key) ?? []).filter(t => now - t < WINDOW_MS);
  if (current.length >= limit) {
    map.set(key, current);
    return Math.max(1, Math.ceil((current[0] + WINDOW_MS - now) / 1000));
  }
  if (record) {
    current.push(now);
    if (!map.has(key) && map.size >= MAX_BUCKETS) {
      map.delete(map.keys().next().value!);
    }
    map.set(key, current);
  } else if (current.length) {
    map.set(key, current);
  } else {
    map.delete(key);
  }
  return 0;
}

function redirect(response: ServerResponse, location: string) {
  response.writeHead(303, { location }).end();
}
function linkTarget(value: string | null) {
  // Only the app shell and its link fields are return destinations, never an external URL.
  if (!value?.startsWith("/?")) return "/";
  const url = new URL(value, "https://session.invalid");
  if (url.pathname !== "/") return "/";
  const query = new URLSearchParams();
  for (const field of ["installation", "chat", "key", "title", "context"])
    if (url.searchParams.has(field)) query.set(field, url.searchParams.get(field)!);
  return query.size ? `/?${query}` : "/";
}
const escapeHtml = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function page(response: ServerResponse, message = "", status = 200, signedInHandle?: string, target = "/") {
  const action = `/login?${new URLSearchParams({ returnTo: target })}`;
  response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · Web</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#fafafa;color:#171717;font:16px system-ui;min-height:100dvh;display:grid;place-items:center;padding:24px}main{width:100%;max-width:380px;padding:32px;border:1px solid #e5e5e5;border-radius:12px;background:white}h1{font-size:24px;letter-spacing:-.5px;margin:0 0 24px}label{display:block;font-size:14px;margin-top:20px}input,button{width:100%;font:inherit;border-radius:6px;padding:10px 12px}input{margin-top:8px;border:1px solid #d4d4d4;background:white;color:#171717}button{margin-top:24px;border:1px solid #171717;background:#171717;color:white;cursor:pointer}input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid #525252;outline-offset:3px}[role=alert]{font-size:14px;color:#b91c1c}a{color:inherit}p.meta{font-size:14px;color:#525252;margin:0 0 16px}
</style></head><body><main><h1>${signedInHandle ? "Signed in" : "Sign in to Web"}</h1>
${signedInHandle ? `<p class="meta">Signed in as ${escapeHtml(signedInHandle)}</p>` : ""}
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ""}
${signedInHandle ? `<a href="${escapeHtml(target)}">Open conversations</a><form method="post" action="/logout"><button>Sign out</button></form>` : `<form method="post" action="${escapeHtml(action)}"><label>Username<input name="username" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button>Sign in</button></form>`}
</main></body></html>`);
}
async function durable<T>(operation: () => Promise<T>) {
  try { return await operation(); }
  catch {
    // A failed durable revocation/admission cannot leave usable memory-only auth.
    unavailable = true;
    for (const key of streams.keys()) revoke(key);
    throw new Error("Session authentication unavailable. Inspect private state before restarting.");
  }
}
function loginBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      request.off("data", data); request.off("end", end);
      request.off("error", failed); request.off("aborted", aborted);
      if (error) { request.pause(); reject(error); }
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const data = (chunk: Buffer) => {
      length += chunk.length;
      if (length > 8192) finish(Object.assign(new Error("Sign-in request is too large."), { status: 413 }));
      else chunks.push(chunk);
    };
    const end = () => finish();
    const failed = (error: Error) => finish(error);
    const aborted = () => finish(new Error("Sign-in upload disconnected."));
    const timer = setTimeout(() => finish(Object.assign(new Error("Sign-in upload timed out."), { status: 408 })), 15_000);
    request.on("data", data); request.once("end", end);
    request.once("error", failed); request.once("aborted", aborted);
  });
}

export async function authorize(request: IncomingMessage, response: ServerResponse) {
  // main.ts validates Host/Origin/Fetch Metadata before any upload admission.
  const url = new URL(request.url ?? "/", "https://session.invalid");
  const login = url.pathname === "/login" && request.method === "POST";
  let verifiedLogin: VerifiedAccount | undefined;
  if (login) {
    const target = linkTarget(url.searchParams.get("returnTo"));
    if (request.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
      page(response, "Use the sign-in form.", 415, undefined, target); return false;
    }
    const time = Date.now();
    const ipRetry = checkWindow(ipAttempts, clientIp(request), MAX_IP_ATTEMPTS, time, true);
    if (ipRetry > 0) {
      response.setHeader("retry-after", String(ipRetry));
      page(response, "Too many sign-in attempts. Please wait and try again.", 429, undefined, target); return false;
    }
    if (activeScrypt >= MAX_CONCURRENT_SCRYPT) {
      response.setHeader("retry-after", "5");
      page(response, "Sign-in is busy. Please try again in a moment.", 429, undefined, target); return false;
    }
    let body: string;
    try { body = await loginBody(request); }
    catch (error) {
      response.setHeader("connection", "close");
      response.once("finish", () => request.destroy());
      page(response, (error as { status?: number }).status === 413 ? "Sign-in request is too large." : "Sign-in upload timed out.",
        (error as { status?: number }).status ?? 400, undefined, target);
      return false;
    }
    const form = new URLSearchParams(body);
    const username = form.get("username") ?? "", password = form.get("password") ?? "";
    const userKey = digest(username);
    const userRetry = checkWindow(userFailures, userKey, MAX_USER_FAILURES, Date.now(), false);
    if (userRetry > 0) {
      response.setHeader("retry-after", String(userRetry));
      page(response, "Too many sign-in attempts. Please wait and try again.", 429, undefined, target); return false;
    }
    activeScrypt++;
    let matched: VerifiedAccount | null;
    try { matched = username && password ? await verify(username, password) : null; }
    finally { activeScrypt--; }
    if (!matched) {
      checkWindow(userFailures, userKey, MAX_USER_FAILURES, Date.now(), true);
      page(response, "Username or password was incorrect.", 401, undefined, target); return false;
    }
    userFailures.delete(userKey);
    verifiedLogin = matched;
  }
  const operation = serial.then(() => {
    if (unavailable) throw new Error("Session authentication unavailable.");
    // Read current state only after verification; never commit a pre-upload snapshot.
    return authorizeSerial(request, response, verifiedLogin);
  });
  serial = operation.then(() => {}, () => {});
  return operation;
}

function isValidSession(entry: { expires: number; handle: string; credentialDigest: string } | undefined, now: number): boolean {
  return !!entry && entry.expires > now && verify.credentialDigestFor(entry.handle) === entry.credentialDigest;
}

async function authorizeSerial(request: IncomingMessage, response: ServerResponse, verifiedLogin?: VerifiedAccount) {
  const url = new URL(request.url ?? "/", "https://session.invalid");
  const path = url.pathname;
  const target = linkTarget(url.searchParams.get("returnTo"));
  const time = Date.now();
  const saved = await durable(() => state.read());
  let dirty = false;
  for (const [key, entry] of Object.entries(saved.sessions)) if (!isValidSession(entry, time)) {
    delete saved.sessions[key]; revoke(key); dirty = true;
  }
  if (dirty) await durable(() => state.write(saved));
  const token = (request.headers.cookie ?? "").split(";").map(v => v.trim())
    .find(v => v.startsWith(cookieName + "="))?.slice(cookieName.length + 1) ?? "";
  const key = digest(token);
  const current = Object.hasOwn(saved.sessions, key) ? saved.sessions[key] : undefined;
  const signedIn = isValidSession(current, time);
  if (signedIn && current!.expires <= time + lifetime - sessionRenewal) {
    saved.sessions[key] = { ...current!, expires: time + lifetime };
    await durable(() => state.write(saved));
    cookie(response, token);
  }
  if (path === "/login" && request.method === "GET") {
    page(response, "", 200, signedIn ? current!.handle : undefined, target);
    return false;
  }
  if (path === "/login" && request.method === "POST") {
    if (!verifiedLogin) { page(response, "Username or password was incorrect.", 401, undefined, target); return false; }
    delete saved.sessions[key];
    const session = randomBytes(32).toString("hex");
    saved.sessions[digest(session)] = {
      expires: time + lifetime,
      handle: verifiedLogin.handle,
      credentialDigest: verifiedLogin.credentialDigest,
    };
    await durable(() => state.write(saved));
    revoke(key);
    cookie(response, session);
    redirect(response, target);
    return false;
  }
  if (path === "/logout" && request.method === "POST") {
    delete saved.sessions[key];
    await durable(() => state.write(saved));
    revoke(key);
    response.setHeader("set-cookie", `${cookieName}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`);
    redirect(response, "/login");
    return false;
  }
  if (signedIn) {
    if (request.method === "GET" && (path === "/api/sidebar/events" || path === "/api/questions/events" || /^\/api\/chats\/[^/]+\/events$/.test(path))) {
      const active = streams.get(key) ?? new Set<ServerResponse>();
      streams.set(key, active); active.add(response);
      response.once("close", () => { active.delete(response); if (!active.size) streams.delete(key); });
    }
    return { handle: current!.handle, authMode: "session" as const, canSignOut: true };
  }
  if (path === "/" && request.method === "GET") redirect(response, `/login?${new URLSearchParams({ returnTo: linkTarget(request.url ?? "/") })}`);
  else response.writeHead(401, { "content-type": "application/json" })
    .end(JSON.stringify({ error: "Sign in at /login to continue." }));
  return false;
}

const expiry = setInterval(() => {
  const operation = serial.then(async () => {
    const saved = await durable(() => state.read()), now = Date.now();
    for (const key of streams.keys()) if (!isValidSession(saved.sessions[key], now)) revoke(key);
  });
  serial = operation.catch(() => { unavailable = true; for (const key of streams.keys()) revoke(key); });
}, 60_000);
expiry.unref();
