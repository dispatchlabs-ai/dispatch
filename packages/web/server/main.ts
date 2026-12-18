#!/usr/bin/env node
import type { ClientUser } from "@dispatch/runner";
import { dictationAudio, dictationModel, startDictation, startVoice } from "./voice.js";
import { localWebUser } from "./local-user.js";
import { observeSidebar } from "./sidebar.js";
import { loadAvatars } from "./avatars.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile, rm } from "node:fs/promises";
import { resolve, extname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readClientConnection, ServiceError } from "@dispatch/runner/client";
import {
  openRuntime,
  withConversationTitles,
  AdmissionError,
  type CurrentUser,
  type Runtime,
} from "@dispatch/backend";
import { prepareContent, ContentError, type AttachmentFile } from "@dispatch/runner";

process.umask(0o077);
const { values } = parseArgs({ options: {
  config: { type: "string" }, port: { type: "string" }, help: { type: "boolean", short: "h" },
} });
if (values.help) {
  console.log("Usage: dispatch-web [--config HOST.json] [--port PORT]\nConnect to the running Dispatch host and open the printed URL in your browser.");
  process.exit(0);
}
const port = Number(values.port ?? process.env.DISPATCH_PORT ?? 4319);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error("The Web port must be an integer from 1 to 65535.");
const hosted = process.env.DISPATCH_ORIGIN !== undefined;
const origin = process.env.DISPATCH_ORIGIN ?? `http://127.0.0.1:${port}`;
if (hosted && !/^https:\/\/[^/]+$/.test(origin))
  throw new Error("Hosted Web requires an HTTPS origin.");
const authModule = process.env.DISPATCH_AUTH_MODULE;
if (authModule && !isAbsolute(authModule)) throw new Error("DISPATCH_AUTH_MODULE must be an absolute trusted module path.");
if (hosted && !authModule)
  throw new Error(
    "Hosted Web requires a trusted authorization module; loopback security is not hosted authentication.",
  );
const authorize = authModule ? (await import(authModule)).authorize : undefined;
if (authModule && typeof authorize !== "function")
  throw new Error("Authorization module must export authorize(request).");
const webRoot = fileURLToPath(new URL("../../web/", import.meta.url));
const specPath = fileURLToPath(
  new URL("../../../openapi.yaml", import.meta.url),
);
const CONTROL_MAX_BYTES = 64 * 1024;
const MESSAGE_MAX_BYTES = (() => {
  const configured = Number(process.env.DISPATCH_MAX_BODY_BYTES ?? 64 * 1024 * 1024);
  if (!Number.isSafeInteger(configured) || configured < 1024) throw new Error("DISPATCH_MAX_BODY_BYTES must be an integer >= 1024.");
  return configured;
})();

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
function json(response: ServerResponse, status: number, body: unknown) {
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(body));
}
function field(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || !value.trim())
    throw new HttpError(400, `${name} must be nonempty text.`);
  return value;
}
async function bodyOf(request: IncomingMessage, maxBytes = CONTROL_MAX_BYTES) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new HttpError(415, "Use application/json.");
  const declared = request.headers["content-length"];
  if (declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      request.pause();
      throw new HttpError(413, "Request body is too large.");
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      request.pause();
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(buf);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object")
      throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Provide a JSON object.");
  }
}

type RequestAuth = {
  user?: ClientUser;
  handle?: string;
  authMode: CurrentUser["authMode"];
  canSignOut: boolean;
};

async function protect(request: IncomingMessage, response: ServerResponse, path: string): Promise<false | RequestAuth> {
  if (request.headers.host !== new URL(origin).host)
    throw new HttpError(403, `Use ${origin}.`);
  if (request.headers.origin && request.headers.origin !== origin)
    throw new HttpError(403, "Cross-origin access is not allowed.");
  const shellNavigation =
    request.method === "GET" &&
    ["/", "/login"].includes(path) &&
    request.headers["sec-fetch-mode"] === "navigate" &&
    request.headers["sec-fetch-dest"] === "document" &&
    !request.headers.origin;
  if (
    !shellNavigation &&
    request.headers["sec-fetch-site"] &&
    !["same-origin", "none"].includes(String(request.headers["sec-fetch-site"]))
  )
    throw new HttpError(403, "Cross-site access is not allowed.");
  if (request.method !== "GET" && request.headers.origin !== origin)
    throw new HttpError(403, "Writes require the exact app Origin.");
  if (authorize) {
    const result = await authorize(request, response);
    if (!result) {
      if (response.writableEnded) return false;
      throw new HttpError(403, "Access denied.");
    }
    if (typeof result === "object" && typeof result.handle === "string") {
      return {
        user: { channel: "web", scope: origin, handle: result.handle },
        handle: result.handle,
        authMode: result.authMode ?? "custom",
        canSignOut: result.canSignOut === true,
      };
    }
    return { authMode: "custom", canSignOut: false };
  }
  if (localSignIn) {
    return await localSignIn.authorize(request, response)
      ? { user: "local", handle: "local", authMode: "local", canSignOut: false }
      : false;
  }
  return { authMode: "none", canSignOut: false };
}

const central = process.env.DISPATCH_CENTRAL_CONFIG;
if (values.config && central) throw new Error("Choose --config for an agent host or DISPATCH_CENTRAL_CONFIG for a central backend.");
const useHost = values.config !== undefined || (!hosted && !central && !process.env.DISPATCH_CONFIG);
const questionsModule = process.env.DISPATCH_QUESTIONS_MODULE;
if (questionsModule && (!isAbsolute(questionsModule) || !useHost || !process.env.DISPATCH_INBOX_USER))
  throw new Error("Use an absolute questions module path with a configured host and inbox user.");
const questions = questionsModule ? (await import(questionsModule)).questions : undefined;
if (questionsModule && typeof questions !== "function") throw new Error("Export a questions function.");
const serviceConfig = useHost ? { service: { ...await readClientConnection(values.config), inboxUser: process.env.DISPATCH_INBOX_USER, questions } } : undefined;
let runtime: Runtime = central
  ? await (await import("@dispatch/backend/central")).openCentralRuntime(JSON.parse(await readFile(central, "utf8")))
  : await openRuntime(serviceConfig).catch((error: NodeJS.ErrnoException) => {
      if (!serviceConfig?.service.socket || error?.syscall !== "connect" ||
          (error.code !== "ENOENT" && error.code !== "ECONNREFUSED")) throw error;
      const nextStep = process.env.npm_lifecycle_event === "web"
        ? "Run `npm start` in another terminal, then run `npm run web` again."
        : "Start the host in another terminal using your project's host command, then try again.";
      console.error(`Cannot connect to the Dispatch host. ${nextStep}`);
      process.exit(1);
    });
if (process.env.DISPATCH_TITLES) {
  if (!isAbsolute(process.env.DISPATCH_TITLES)) throw new Error("DISPATCH_TITLES must be an absolute trusted JSON configuration path.");
  runtime = await withConversationTitles(runtime, JSON.parse(await readFile(process.env.DISPATCH_TITLES, "utf8")));
}
const localSignIn = !hosted && !authorize && runtime.usersConfigured ? await localWebUser(origin, runtime.stateRoot) : undefined;
const service = runtime.service;
const sidebar = observeSidebar(runtime);
const avatars = await loadAvatars(runtime);
const streams = new Set<() => void>();
const server = createServer(async (request, response) => {
  response.setHeader("x-content-type-options", "nosniff");
  // Native same-origin form POSTs must retain their exact Origin, not Origin:null.
  response.setHeader("referrer-policy", "same-origin");
  response.setHeader("cross-origin-resource-policy", "same-origin");
  response.setHeader("cache-control", "no-store");
  response.setHeader(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  try {
    const url = new URL(request.url ?? "/", origin);
    const path = url.pathname;
    const method = request.method;
    if (path === "/health" && method === "GET") {
      json(response, 200, { status: "ready" });
      return;
    }
    const auth = await protect(request, response, path);
    if (!auth) return;
    const user = auth.user;

    if (path === "/api/dictation" && method === "POST") {
      const body = await bodyOf(request);
      const session = await startDictation(auth.handle,
        body.prompt === undefined ? undefined : field(body, "prompt"),
        body.language === undefined ? undefined : field(body, "language"));
      if (session.error) throw new HttpError(session.status, session.error);
      json(response, session.status, { token: session.token });
      return;
    }

    if (path === "/api/me" && method === "GET") {
      const who = user ? await runtime.whoami?.(user).catch(() => null) : null;
      const current: CurrentUser = {
        authenticated: auth.authMode !== "none",
        ...(auth.handle ? { handle: auth.handle } : {}),
        ...(who ? { userId: who.id, name: who.name, role: who.role } : {}),
        authMode: auth.authMode,
        canSignOut: auth.canSignOut,
        ...(service.inputReceipt ? { inputReceipts: true } : {}),
        dictation: dictationModel(auth.handle),
        dictationAudio: dictationAudio(auth.handle),
      };
      json(response, 200, current);
      return;
    }

    if (path.startsWith("/api/avatars/") && method === "GET") {
      const key = decodeURIComponent(path.slice("/api/avatars/".length));
      if (key.startsWith("agent:") && runtime.usersConfigured) {
        const agentId = key.slice("agent:".length);
        const allowedAgents = await (runtime.catalog?.(user) ?? Promise.resolve(service.agents));
        if (!allowedAgents.some(agent => agent.id === agentId)) throw new HttpError(404, "Artwork unavailable.");
      }
      const image = avatars.get(key);
      if (!image) throw new HttpError(404, "Artwork unavailable.");
      response.writeHead(200, { "content-type": image.mime, "cache-control": "private, max-age=86400" }).end(image.bytes);
      return;
    }
    const questionsOnly = path === "/api/questions/events";
    if ((questionsOnly || path === "/api/sidebar/events") && method === "GET") {
      if (questionsOnly && (!user || !serviceConfig?.service.inboxUser ||
        (await runtime.whoami?.(user))?.id !== serviceConfig.service.inboxUser))
        throw new HttpError(403, "Private inbox required.");
      response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive", "x-accel-buffering": "no" });
      response.flushHeaders();
      let pending: string | undefined;
      let ended = false;
      const flush = () => {
        if (!pending || ended || response.writableNeedDrain) return;
        const frame = pending;
        pending = undefined;
        response.write(frame);
      };
      let lastQuestions: string | undefined;
      const unsubscribe = sidebar.subscribe(value => {
        if (value && questionsOnly) {
          const data = JSON.stringify({ questions: value.chats.flatMap(chat =>
            (chat.questions ?? []).map(question => ({ chatId: chat.id, ...question }))) });
          if (data === lastQuestions) return;
          lastQuestions = data;
          pending = `event: snapshot\ndata: ${data}\n\n`;
        } else if (value) {
          const allowedAgentIds = new Set(value.agents.map(agent => agent.id));
          const visibleAvatars = [...avatars.keys()].filter(key =>
            !key.startsWith("agent:") || !runtime.usersConfigured || allowedAgentIds.has(key.slice("agent:".length)),
          );
          pending = `event: snapshot\ndata: ${JSON.stringify({ ...value, avatars: visibleAvatars })}\n\n`;
        } else {
          lastQuestions = undefined;
          pending = 'event: failure\ndata: {"error":"Sidebar observation unavailable."}\n\n';
        }
        flush();
      }, user);
      const heartbeat = setInterval(() => { if (!response.writableNeedDrain) response.write(": keepalive\n\n"); }, questionsOnly ? 90000 : 15000);
      const close = () => { if (ended) return; ended = true; unsubscribe(); clearInterval(heartbeat); streams.delete(close); response.end(); };
      streams.add(close); response.on("close", close); response.on("drain", flush);
      return;
    }
    if (path === "/api/chat-link" && method === "POST") {
      const body = await bodyOf(request, CONTROL_MAX_BYTES);
      if (Object.keys(body).some(key => !["installation", "key", "title"].includes(key)))
        throw new HttpError(400, "Use only installation, key and title for keyed conversation links.");
      if (!runtime.openKeyedChat) throw new HttpError(409, "This runtime does not allow keyed conversation links.");
      const installation = body.installation === undefined ? undefined : field(body, "installation");
      json(response, 200, await runtime.openKeyedChat(field(body, "key"), field(body, "title"), installation, user));
      return;
    }
    if (path === "/api/chat-link" && method === "GET") {
      const installation = url.searchParams.get("installation"), chat = url.searchParams.get("chat");
      if (!chat || installation === "") throw new HttpError(400, "A conversation link needs a chat ID and any supplied installation must be nonempty.");
      if (!runtime.resolveChat) throw new HttpError(409, "This runtime does not support native conversation links.");
      json(response, 200, await runtime.resolveChat(chat, installation ?? undefined, user));
      return;
    }
    if (path === "/api/sources" && method === "GET") {
      json(response, 200, await service.sources());
      return;
    }
    if (path === "/api/schedules" && method === "GET") {
      if (!user) throw new HttpError(403, "Sign in with an enrolled account.");
      if (!runtime.schedules) throw new HttpError(409, "Schedules unavailable on this installation.");
      const agent = url.searchParams.get("agent"), id = url.searchParams.get("id");
      if ((agent !== null || id !== null) && (!agent || !id)) throw new HttpError(400, "Provide both agent and schedule ID.");
      try { json(response, 200, await runtime.schedules(user, agent && id ? { agent, id } : undefined)); }
      catch (error) {
        if (error instanceof ServiceError && [401, 403].includes(error.status)) throw new HttpError(error.status, "Schedule access denied.");
        throw new HttpError(409, "Schedules unavailable on this installation.");
      }
      return;
    }
    if (path === "/api/agents" && method === "GET") {
      json(
        response,
        200,
        (await (runtime.catalog?.(user) ?? Promise.resolve(service.agents))).map(({ id, description, capabilities }) => ({ id, description, capabilities })),
      );
      return;
    }
    if (path === "/api/chats" && method === "GET") {
      json(response, 200, await service.list(user));
      return;
    }
    if (path === "/api/chats" && method === "POST") {
      const body = await bodyOf(request, CONTROL_MAX_BYTES);
      const agent = field(body, "agent");
      if (!(await (runtime.catalog?.(user) ?? Promise.resolve(service.agents))).some((item) => item.id === agent))
        throw new HttpError(400, "Choose an installed agent.");
      json(
        response,
        201,
        await service.create(
          agent,
          "web",
          field(body, "key"),
          typeof body.source === "string" ? body.source : undefined,
          user,
        ),
      );
      void sidebar.refresh(user);
      return;
    }
    const match = path.match(
      /^\/api\/chats\/([^/]+)(?:\/(messages|receipt|stop|events|artifacts|voice)(?:\/([^/]+))?)?$/,
    );
    if (match) {
      const id = decodeURIComponent(match[1]);
      const action = match[2];
      const artifactId = match[3];
      // An unavailable owner must still produce a valid SSE response so the
      // browser retries observation. A failed HTTP preflight permanently closes EventSource.
      if (!(action === "events" && method === "GET" && !artifactId) && !(await service.has(id, user)))
        throw new HttpError(404, "Conversation not found.");
      if (!action && method === "GET") {
        json(response, 200, await runtime.presentation.snapshot(id, user));
        return;
      }
      if (action === "voice" && !artifactId && method === "POST") {
        const body = await bodyOf(request, CONTROL_MAX_BYTES);
        const name = body.voice === undefined ? undefined : field(body, "voice");
        const voice = await startVoice(field(body, "sdp"), auth.handle, name);
        response.setHeader("cache-control", "no-store");
        if (voice.error) throw new HttpError(voice.status, voice.error);
        json(response, voice.status, { sdp: voice.sdp });
        return;
      }
      if (action === "receipt" && !artifactId && method === "POST") {
        if (!service.inputReceipt) throw new HttpError(409, "Input receipt lookup unavailable on this installation.");
        const body = await bodyOf(request);
        if (Object.keys(body).some(key => key !== "requestId")) throw new HttpError(400, "Provide only the input requestId.");
        json(response, 200, await service.inputReceipt(id, field(body, "requestId"), user));
        return;
      }
      if (action === "messages" && !artifactId && method === "POST") {
        const body = await bodyOf(request, MESSAGE_MAX_BYTES);
        if (body.text !== undefined && typeof body.text !== "string") throw new HttpError(400, "text must be a string.");
        if (body.attachments !== undefined && !Array.isArray(body.attachments)) throw new HttpError(400, "attachments must be an array.");
        const text = typeof body.text === "string" ? body.text : "";
        const files = (body.attachments ?? []) as AttachmentFile[];
        prepareContent(text, files);
        if (files.some(file => file.mimeType === "audio/mp4") && !dictationAudio(auth.handle))
          throw new HttpError(409, "Saving dictation audio is disabled. Remove the recording to send the text.");
        json(
          response,
          202,
          await service.submit(
            id,
            text,
            field(body, "requestId"),
            "steer",
            "web",
            files,
            user,
          ),
        );
        void sidebar.refresh(user);
        return;
      }
      if (action === "stop" && !artifactId && method === "POST") {
        await bodyOf(request, CONTROL_MAX_BYTES);
        await service.stop(id, user);
        void sidebar.refresh(user);
        json(response, 200, {});
        return;
      }
      if (action === "artifacts" && artifactId && method === "GET") {
        let value;
        try {
          value = await service.artifact(id, decodeURIComponent(artifactId), user);
        } catch {
          throw new HttpError(404, "Artifact not found.");
        }
        response
          .writeHead(200, {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(value.artifact.name)}`,
          })
          .end(value.bytes);
        return;
      }
      if (action === "events" && !artifactId && method === "GET") {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        response.flushHeaders();
        let ended = false;
        let watch:
          Awaited<ReturnType<typeof runtime.presentation.watch>> | undefined;
        let pending: string | undefined;
        const flush = () => {
          if (pending && !ended && !response.writableNeedDrain) {
            const frame = pending;
            pending = undefined;
            response.write(frame);
          }
        };
        const heartbeat = setInterval(() => {
          if (!ended && !response.writableNeedDrain)
            response.write(": keepalive\n\n");
        }, 15000);
        const close = () => {
          if (ended) return;
          ended = true;
          clearInterval(heartbeat);
          streams.delete(close);
          void watch?.stop().catch(() => {});
          response.end();
        };
        streams.add(close);
        response.on("close", close);
        response.on("drain", flush);
        try {
          let last = "";
          watch = await runtime.presentation.watch(id, async (snapshot) => {
            const frame = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
            if (frame === last) return;
            last = pending = frame;
            flush();
          }, user);
          if (ended) await watch.stop();
          else void watch.closed.then(close, close);
        } catch {
          response.write(
            'event: failure\ndata: {"error":"Observation failed. Reconnect to reload saved history."}\n\n',
          );
          close();
        }
        return;
      }
    }
    if (path.startsWith("/api/"))
      throw new HttpError(404, "API route not found.");
    if (method !== "GET") throw new HttpError(404, "Route not found.");
    if (path === "/openapi.yaml") {
      response
        .writeHead(200, { "content-type": "application/yaml" })
        .end(await readFile(specPath));
      return;
    }
    const asset =
      path === "/"
        ? "index.html"
        : path.startsWith("/assets/") &&
            /^\/assets\/[a-zA-Z0-9_.-]+$/.test(path)
          ? path.slice(1)
          : undefined;
    if (!asset) throw new HttpError(404, "Page not found.");
    const content = await readFile(resolve(webRoot, asset)).catch(() => {
      throw new HttpError(404, "Asset not found.");
    });
    const mime: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript",
      ".css": "text/css",
    };
    response
      .writeHead(200, {
        "content-type": mime[extname(asset)] ?? "application/octet-stream",
      })
      .end(content);
  } catch (error) {
    if (response.headersSent) {
      response.end();
      return;
    }
    const status =
      (error instanceof AdmissionError || error instanceof ContentError)
        ? error.status
        : error instanceof HttpError
          ? error.status
          : error instanceof ServiceError
            ? ([400, 401, 403, 404, 409, 413, 415, 503].includes(error.status) ? error.status : 500)
            : error instanceof URIError
              ? 400
              : 500;
    if (status === 413) response.setHeader("connection", "close");
    json(response, status, {
      error:
        error instanceof HttpError || error instanceof AdmissionError || error instanceof ContentError || error instanceof ServiceError
          ? error.message
          : status === 400
            ? "Invalid URL encoding."
            : "Runtime request failed. Check the local server and configured provider; saved work is preserved.",
    });
  }
});
server.headersTimeout = 30_000;
server.requestTimeout = 120_000;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  for (const end of streams) end();
  server.close();
  server.closeIdleConnections();
  try {
    await runtime.close();
    if (localSignIn) await rm(localSignIn.directory, { recursive: true, force: true });
    process.exit(0);
  } catch {
    console.error(
      "Runtime shutdown failed; preserve the store and inspect native recovery on restart.",
    );
    process.exit(1);
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void close();
  });
server.on("error", async () => {
  console.error(
    "Cannot bind app port; the existing listener was not replaced.",
  );
  await runtime.close();
  if (localSignIn) await rm(localSignIn.directory, { recursive: true, force: true });
  process.exit(1);
});
server.listen(
  port,
  hosted ? (process.env.DISPATCH_HOST ?? "127.0.0.1") : "127.0.0.1",
  () => {
    console.log(
      `Web listening on ${localSignIn ? localSignIn.link : origin} (${runtime.stateRoot})`,
    );
  },
);
