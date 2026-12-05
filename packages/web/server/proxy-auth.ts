import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

const rawUserHeader = process.env.DISPATCH_PROXY_USER_HEADER?.trim().toLowerCase();
if (!rawUserHeader) throw new Error("Set DISPATCH_PROXY_USER_HEADER for proxy authentication.");
const userHeader: string = rawUserHeader;
const secretHeader = (process.env.DISPATCH_PROXY_SECRET_HEADER ?? "x-dispatch-proxy-secret").trim().toLowerCase();
const secretFile = process.env.DISPATCH_PROXY_SECRET_FILE;
const digest = (value: string) => createHash("sha256").update(value).digest();
let expectedSecret: Buffer | undefined;
if (secretFile) {
  if (!isAbsolute(secretFile)) throw new Error("DISPATCH_PROXY_SECRET_FILE must be an absolute path.");
  const secret = (await readFile(secretFile, "utf8")).trim();
  if (secret.length < 16) throw new Error("DISPATCH_PROXY_SECRET_FILE must contain at least 16 characters.");
  expectedSecret = digest(secret);
}

/** Authenticate users via a trusted reverse proxy (Cloudflare Access, Tailscale, oauth2-proxy, OIDC proxy). */
export async function authorize(request: IncomingMessage, response: ServerResponse) {
  const remote = request.socket.remoteAddress ?? "";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!expectedSecret && !isLoopback) {
    response.writeHead(403, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Proxy authentication requires a shared proxy secret over non-loopback connections." }));
    return false;
  }
  if (expectedSecret) {
    const provided = request.headers[secretHeader];
    if (typeof provided !== "string" || !timingSafeEqual(digest(provided), expectedSecret)) {
      response.writeHead(403, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "Unauthorized proxy request." }));
      return false;
    }
  }
  const raw = request.headers[userHeader];
  if (typeof raw !== "string") {
    response.writeHead(401, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Missing authenticated proxy identity." }));
    return false;
  }
  const handle = raw.trim();
  if (!handle || handle.includes(",") || /[\x00-\x1f\x7f]/.test(handle)) {
    response.writeHead(403, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Invalid authenticated proxy identity." }));
    return false;
  }
  return { handle, authMode: "proxy" as const, canSignOut: false };
}
