import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { basename, isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { WebSocket } from "ws";
import { createModels } from "@earendil-works/pi-ai/models";
import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { parseChatId, RemoteStorage, type StorageReply, type StorageRequest } from "@dispatch/remote";
import * as runner from "@dispatch/runner";
import { enableGatewayUsage, refreshGatewayModels } from "@dispatch/runner/gateway";
import { conversationalInterval, createSlackWebApi, prepareSlack, slackThreadConfig, threadKey as slackThreadKey, type SlackApiMethod } from "@dispatch/slack";
import { createGoogleChatApiRelay, GoogleApiError, googleThreadKey, prepareGoogleChat, type GoogleChatApiMethod } from "@dispatch/google-chat";
import { createTeamsApiRelay, prepareTeams, teamsThreadKey, TeamsApiError, teamsThreadConfig, type TeamsApiMethod } from "@dispatch/teams";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import { createCoordinatorMcpExtensions } from "./cloud-mcp.js";
import { createPackageInstallExtension, prepareWorkerPackageEnv } from "./cloud-packages.js";
import {
  createWorkspaceSyncExtension,
  createWorkspaceSyncSession,
  type WorkspaceSyncConfig,
  type WorkspaceSyncSession,
} from "./cloud-workspace-sync.js";
import type {
  CloudHttpCommand,
  CoordinatorToWorkerMessage,
  GoogleChatWorkerAssignment,
  HttpChatWorkerAssignment,
  ScheduleWorkerAssignment,
  TeamsWorkerAssignment,
  WorkerAssignment,
  WorkerToCoordinatorMessage,
} from "./cloud-protocol.js";

export interface CloudWorkerOptions {
  coordinatorUrl: string;
  token: string;
  workerId: string;
  coordinatorCa?: string;
  allowInsecureLoopback?: boolean;
  definitionsRoot: string;
  workspaceRoot: string;
  idleMs?: number;
}

const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/**
 * Isolated per-thread cloud worker (designed for AWS ECS Fargate tasks):
 * - Holds ZERO RDS Postgres credentials, ZERO Slack tokens, ZERO Inference Gateway keys, ZERO Wiki/MCP tokens.
 * - Connects outbound to Coordinator over pinned TLS/WSS.
 * - Waits in warm pool (or accepts immediate assignment), runs Pi Durable ChatService + CodingTools in a clean workspace,
 *   relays storage/artifacts/models/Slack/MCP through Coordinator, and exits cleanly on idle to scale to zero.
 */
export async function startCloudWorker(options: CloudWorkerOptions) {
  const baseUrl = new URL(options.coordinatorUrl);
  const isHttps = baseUrl.protocol === "https:";
  if (
    !isHttps &&
    !(options.allowInsecureLoopback && baseUrl.protocol === "http:" && ["127.0.0.1", "localhost"].includes(baseUrl.hostname))
  ) {
    throw new Error("Cloud worker requires HTTPS Coordinator URL (or explicit loopback test mode).");
  }
  const wsUrl = new URL("/cloud-worker", baseUrl);
  wsUrl.protocol = isHttps ? "wss:" : "ws:";

  // No awaits between creating the socket and registering its listeners.
  const packageInstallEnabled = process.env.DISPATCH_DISABLE_PACKAGE_INSTALL !== "1";
  const packageInstallExt: Extension | undefined = packageInstallEnabled
    ? createPackageInstallExtension(await prepareWorkerPackageEnv())
    : undefined;
  const workerRuntimeExts: Extension[] = packageInstallExt ? [packageInstallExt] : [];

  const ws = new WebSocket(wsUrl, {
    handshakeTimeout: 30_000,
    headers: { authorization: `Bearer ${options.token}` },
    ...(isHttps && options.coordinatorCa ? { ca: options.coordinatorCa, rejectUnauthorized: true } : {}),
    followRedirects: false,
    maxPayload: 0,
  });

  const storageCalls = new Map<string, { resolve(v: StorageReply): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const artifactCalls = new Map<string, { resolve(v: any): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const slackCalls = new Map<string, { resolve(v: any): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const googleChatCalls = new Map<string, { resolve(v: any): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const teamsCalls = new Map<string, { resolve(v: any): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const mcpCalls = new Map<string, { resolve(v: CallToolResult): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const streamAcks = new Map<string, { resolve(): void; reject(e: Error): void }>();

  const send = (msg: WorkerToCoordinatorMessage) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  const emitStream = (event: { key: string; ts: string; done?: boolean }) =>
    new Promise<void>((resolveStream, rejectStream) => {
      if (ws.readyState !== WebSocket.OPEN) {
        rejectStream(new Error("Coordinator WebSocket closed."));
        return;
      }
      const eventId = randomUUID();
      const timer = setTimeout(() => {
        streamAcks.delete(eventId);
        rejectStream(new Error("Stream checkpoint was not acknowledged."));
        void shutdown(false);
      }, 30_000);
      streamAcks.set(eventId, {
        resolve() { clearTimeout(timer); resolveStream(); },
        reject(error) { clearTimeout(timer); rejectStream(error); },
      });
      send({ type: "stream", eventId, ...event });
    });

  let service: runner.ChatService | undefined;
  let slack: Awaited<ReturnType<typeof prepareSlack>> | undefined;
  let slackWorkspaceDir: string | undefined;
  let workspaceSyncSession: WorkspaceSyncSession | undefined;
  let workspaceSyncExt: Extension | undefined;
  let googleChat: Awaited<ReturnType<typeof prepareGoogleChat>> | undefined;
  let teamsAdapter: Awaited<ReturnType<typeof prepareTeams>> | undefined;
  let httpAssignment: HttpChatWorkerAssignment | undefined;
  let modelProxy: ReturnType<typeof createHttpServer> | undefined;
  const bootstrap = new AbortController();
  // Only a live channel cancellation seals the cross-store transfer. Normal
  // shutdown must checkpoint pending ingress and HTTP accepts later sends.
  const ingress = new AbortController();
  let programGroup: number | undefined;
  let ownedChat: { agent: string; source: string; key: string } | undefined;

  async function cancelOwned(service: runner.ChatService) {
    if (!ownedChat) throw new Error("No isolated conversation assigned.");
    await service.cancelSingleChat();
  }

  async function drainProgram() {
    if (!programGroup) return;
    // The command and its children must stop writing before we checkpoint the workspace.
    for (let attempt = 0; ; attempt++) {
      try { process.kill(-programGroup, attempt === 0 ? "SIGTERM" : attempt < 40 ? 0 : "SIGKILL"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
        throw error;
      }
      await delay(50);
    }
  }
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let cancelRequested = false;
  let suspending = false;
  let closeStarted = false;
  let didCancelService = false;
  let cancelError: unknown;
  let closeError: unknown;
  let transportClosed = false;
  const pendingShutdownReplies: Array<() => void> = [];
  const inflightHttpCommands = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  let latestKey = "";
  let lastBusyAt = Date.now();
  let admittedAny = false;
  let admitting = 0;

  async function initWorkspaceSync(config: WorkspaceSyncConfig | undefined, workspaceKey: string, workspaceDir: string) {
    if (!config) return;
    const session = createWorkspaceSyncSession(config, workspaceKey, workspaceDir);
    // Never checkpoint an empty or partly hydrated directory over the saved workspace.
    if (!(await session.hydrate()).ok) throw new Error("Workspace hydration failed.");
    workspaceSyncSession = session;
    workspaceSyncExt = createWorkspaceSyncExtension(workspaceSyncSession);
    process.env.DISPATCH_WORKSPACE_SYNC_URI = workspaceSyncSession.location;
  }

  const sanitizeAttachmentFilename = (name: string | undefined, fallbackId: string): string => {
    const base = basename((name ?? "").trim()).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 120);
    return base || fallbackId;
  };

  async function downloadSlackFileToWorkspace(
    workspaceDir: string,
    fileId: string,
    preferredName?: string,
    signal?: AbortSignal,
  ): Promise<{ fileId: string; path: string; name: string; mimeType?: string; size: number; transcription?: string }> {
    const cleanId = fileId.trim();
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(cleanId)) {
      throw new Error(`Invalid Slack file ID: ${JSON.stringify(fileId)}`);
    }
    const attachDir = join(workspaceDir, ".attachments");
    await mkdir(attachDir, { recursive: true, mode: 0o700 });
    const target = new URL(`/slack/files/${encodeURIComponent(cleanId)}`, baseUrl);
    const reqFn = isHttps ? httpsRequest : httpRequest;

    return await new Promise((resolveDownload, rejectDownload) => {
      if (signal?.aborted) {
        rejectDownload(signal.reason instanceof Error ? signal.reason : new Error("Download aborted."));
        return;
      }
      const req = reqFn(
        target,
        {
          method: "GET",
          headers: { authorization: `Bearer ${options.token}` },
          ...(isHttps && options.coordinatorCa ? { ca: options.coordinatorCa, rejectUnauthorized: true } : {}),
        },
        res => {
          const status = res.statusCode ?? 502;
          if (status !== 200) {
            const chunks: Buffer[] = [];
            res.on("data", chunk => chunks.push(Buffer.from(chunk)));
            res.on("end", () => {
              const detail = Buffer.concat(chunks).toString("utf8").trim().slice(0, 400);
              rejectDownload(new Error(`Slack file ${cleanId} download failed (HTTP ${status})${detail ? `: ${detail}` : ""}`));
            });
            res.on("error", rejectDownload);
            return;
          }

          const rawHeaderName = res.headers["x-slack-file-name"];
          let resolvedName = preferredName;
          if (!resolvedName && typeof rawHeaderName === "string" && rawHeaderName) {
            try { resolvedName = decodeURIComponent(rawHeaderName); } catch { resolvedName = rawHeaderName; }
          }
          const safeName = sanitizeAttachmentFilename(resolvedName, cleanId);
          const finalPath = join(attachDir, `${cleanId}-${safeName}`);
          const tempPath = join(attachDir, `.${cleanId}-${randomUUID()}.tmp`);
          const rawMime = typeof res.headers["x-slack-file-mime"] === "string" && res.headers["x-slack-file-mime"]
            ? res.headers["x-slack-file-mime"]
            : (typeof res.headers["content-type"] === "string" ? res.headers["content-type"].split(";")[0]?.trim() : undefined);
          const rawTransB64 = typeof res.headers["x-slack-file-transcription-b64"] === "string"
            ? res.headers["x-slack-file-transcription-b64"]
            : undefined;
          const transcription = rawTransB64 ? Buffer.from(rawTransB64, "base64").toString("utf8") : undefined;

          const out = createWriteStream(tempPath, { mode: 0o600 });
          let size = 0;
          const fail = (err: Error) => {
            out.destroy();
            void rm(tempPath, { force: true }).catch(() => {});
            rejectDownload(err);
          };
          res.on("data", (chunk: Buffer) => { size += chunk.byteLength; });
          res.on("error", fail);
          out.on("error", fail);
          out.on("finish", () => {
            void rename(tempPath, finalPath)
              .then(() => {
                resolveDownload({
                  fileId: cleanId,
                  path: finalPath,
                  name: resolvedName || safeName,
                  ...(rawMime ? { mimeType: rawMime } : {}),
                  size,
                  ...(transcription ? { transcription } : {}),
                });
              })
              .catch(err => {
                void rm(tempPath, { force: true }).catch(() => {});
                rejectDownload(err instanceof Error ? err : new Error(String(err)));
              });
          });
          res.pipe(out);
        },
      );
      const onAbort = () => {
        req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Download aborted."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("error", err => {
        signal?.removeEventListener("abort", onAbort);
        rejectDownload(err);
      });
      req.on("close", () => {
        signal?.removeEventListener("abort", onAbort);
      });
      req.end();
    });
  }

  function createSlackAttachmentsExtension(workspaceDir: string): Extension {
    const fetchSlackFileTool = defineTool({
      name: "fetch_slack_file",
      description:
        "Download any Slack file (image, audio clip, video recording, PDF, spreadsheet, log, or archive) by Slack file ID " +
        "into this worker's `.attachments/` directory via the Coordinator without requiring Slack credentials. " +
        "Returns the saved local path, MIME type, byte size, and Slack's built-in transcription when available.",
      parameters: Type.Object({
        fileId: Type.String({ description: "Slack file ID (e.g. F0...)" }),
        filename: Type.Optional(Type.String({ description: "Optional preferred filename when saving locally." })),
      }),
      async execute(rawArgs, _api, ctx) {
        const args = (rawArgs ?? {}) as { fileId: string; filename?: string };
        const saved = await downloadSlackFileToWorkspace(workspaceDir, args.fileId, args.filename, ctx.abortSignal);
        return {
          output: [{ type: "text", text: JSON.stringify(saved, null, 2) }],
          details: saved as any,
        };
      },
    });

    return defineExtension({
      name: "dispatch.slack-attachments",
      tools: [fetchSlackFileTool],
      sections: [
        section(
          "slack_attachments",
          () =>
            `Inbound Slack files are automatically downloaded into \`${workspaceDir}/.attachments/\` and listed with their \`localPath\` in \`Shared Slack files\`. ` +
            "Use `fetch_slack_file` to download any older or cross-channel Slack file by ID into `.attachments/`. " +
            "Inspect saved images or text directly with `read`; inspect audio, video, PDFs, or archives using local CLI tools (installing any missing tool with `install_packages`).",
        ),
      ],
    });
  }

  const storageCall = (agent: string, request: StorageRequest, chat?: string) =>
    new Promise<StorageReply>((resolveCall, rejectCall) => {
      if (ws.readyState !== WebSocket.OPEN) {
        if (stopped && request.method === "close") {
          resolveCall({ status: "fatal", error: "Storage transport closed during shutdown." });
          return;
        }
        rejectCall(new Error("Disconnected storage transport."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        storageCalls.delete(id);
        const error = new Error("Storage request timed out.");
        closeError ??= error;
        rejectCall(error);
        void shutdown(false);
      }, 30_000);
      storageCalls.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      send({ type: "storage", id, agent, ...(chat !== undefined ? { chat } : {}), request });
    });

  type ArtifactCallPayload =
    | Omit<Extract<WorkerToCoordinatorMessage, { type: "artifact-put" }>, "id">
    | Omit<Extract<WorkerToCoordinatorMessage, { type: "artifact-get" }>, "id">;

  const artifactCall = (payload: ArtifactCallPayload) =>
    new Promise<any>((resolveCall, rejectCall) => {
      if (ws.readyState !== WebSocket.OPEN) {
        rejectCall(new Error("Disconnected artifact transport."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        artifactCalls.delete(id);
        rejectCall(new Error("Artifact transfer timed out."));
      }, 60_000);
      artifactCalls.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      send({ ...payload, id } as WorkerToCoordinatorMessage);
    });

  const slackApiCall = (method: SlackApiMethod, args: Record<string, unknown>) =>
    new Promise<unknown>((resolveCall, rejectCall) => {
      if (method === "reactions.add" || method === "chat.postMessage" || method === "chat.startStream")
        ingress.signal.throwIfAborted();
      if (ws.readyState !== WebSocket.OPEN) {
        rejectCall(new Error("Disconnected Slack relay."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        slackCalls.delete(id);
        rejectCall(new Error(`Slack relay ${method} timed out.`));
      }, 30_000);
      slackCalls.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      send({ type: "slack-api", id, method, args });
    });

  const googleChatApiCall = (method: GoogleChatApiMethod, args: Record<string, unknown>) =>
    new Promise<unknown>((resolveCall, rejectCall) => {
      if (method === "message") ingress.signal.throwIfAborted();
      if (ws.readyState !== WebSocket.OPEN) {
        rejectCall(new Error("Disconnected Google Chat relay."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        googleChatCalls.delete(id);
        rejectCall(new Error(`Google Chat relay ${method} timed out.`));
      }, 60_000);
      googleChatCalls.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      send({ type: "google-chat-api", id, method, args });
    });

  const teamsApiCall = (method: TeamsApiMethod, args: Record<string, unknown>) =>
    new Promise<unknown>((resolveCall, rejectCall) => {
      if (method === "sendMessage") ingress.signal.throwIfAborted();
      if (ws.readyState !== WebSocket.OPEN) {
        rejectCall(new Error("Disconnected Teams relay."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        teamsCalls.delete(id);
        rejectCall(new Error(`Teams relay ${method} timed out.`));
      }, 60_000);
      teamsCalls.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      send({ type: "teams-api", id, method, args });
    });

  const mcpCall = (server: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal, usage?: string) =>
    new Promise<CallToolResult>((resolveCall, rejectCall) => {
      ingress.signal.throwIfAborted();
      if (ws.readyState !== WebSocket.OPEN) {
        rejectCall(new Error("Disconnected MCP relay."));
        return;
      }
      if (signal?.aborted) {
        rejectCall(signal.reason instanceof Error ? signal.reason : new Error("MCP call aborted."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        mcpCalls.delete(id);
        rejectCall(new Error(`MCP relay ${server}/${toolName} timed out.`));
      }, 120_000);
      const onAbort = () => {
        mcpCalls.delete(id);
        clearTimeout(timer);
        rejectCall(signal?.reason instanceof Error ? signal.reason : new Error("MCP call aborted."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      mcpCalls.set(id, {
        resolve: v => {
          signal?.removeEventListener("abort", onAbort);
          resolveCall(v);
        },
        reject: e => {
          signal?.removeEventListener("abort", onAbort);
          rejectCall(e);
        },
        timer,
      });
      send({ type: "mcp-call", id, server, toolName, args, usage });
    });

  const artifactBackend = (agent: { id: string }, chat?: string): runner.ArtifactBackend => {
    const chatNum = chat ? Number(parseChatId(chat, agent.id).number) : undefined;
    return {
      async local(path: string, _conversation: number, workspace?: string) {
        if (!workspace || !isAbsolute(path)) throw new Error("Use an authorized file inside this conversation's workspace.");
        const resolved = await realpath(path);
        const root = await realpath(workspace);
        const within = relative(root, resolved);
        if (isAbsolute(within) || within === ".." || within.startsWith("../")) {
          throw new Error("Use an authorized file inside this conversation's workspace.");
        }
        const file = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
            throw new Error("Publish an owned regular file, not a link or device.");
          }
        } catch (error) {
          await file.close();
          throw error;
        }
        return { chunks: file.createReadStream(), name: basename(path) };
      },
      async freeze(conversation, source, name, mimeType) {
        const chunks: Buffer[] = [];
        for await (const chunk of source.chunks) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        const sha256 = digest(bytes);
        if ((source.size !== undefined && bytes.byteLength !== source.size) || (source.sha256 !== undefined && sha256 !== source.sha256)) {
          throw new Error("Artifact integrity verification failed.");
        }
        const cleanName = runner.artifactFilename(name);
        if (!/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)) throw new Error("Use a MIME type without parameters.");
        const artifact: runner.Artifact = {
          id: digest(`${sha256}\0${cleanName}\0${mimeType}`),
          name: cleanName,
          mimeType,
          size: bytes.byteLength,
          sha256,
          createdAt: new Date().toISOString(),
        };
        const reply = await artifactCall({
          type: "artifact-put",
          agent: agent.id,
          ...(chatNum !== undefined ? { chat: chatNum } : {}),
          conversationId: conversation,
          artifact,
          bytes: bytes.toString("base64"),
        });
        if (!reply.ok) throw new Error(reply.error ?? "Failed to store artifact.");
        return artifact;
      },
      async read(conversation, artifact) {
        const reply = await artifactCall({
          type: "artifact-get",
          agent: agent.id,
          ...(chatNum !== undefined ? { chat: chatNum } : {}),
          conversationId: conversation,
          artifactId: artifact.id,
        });
        if (!reply.ok || typeof reply.bytes !== "string") throw new Error(reply.error ?? "Artifact not found.");
        const bytes = Buffer.from(reply.bytes, "base64");
        if (bytes.byteLength !== artifact.size || digest(bytes) !== artifact.sha256) {
          throw new Error("Stored artifact failed integrity check.");
        }
        return bytes;
      },
    };
  };

  async function startLoopbackModelProxy(): Promise<{ origin: string; localToken: string }> {
    const localToken = randomBytes(32).toString("hex");
    modelProxy = createHttpServer(async (incoming, outgoing) => {
      if (incoming.headers.authorization !== `Bearer ${localToken}`) {
        outgoing.writeHead(403).end();
        return;
      }
      const path = incoming.url ?? "";
      let method: "GET" | "POST";
      const target = new URL(baseUrl);
      if (incoming.method === "GET" && path === "/v1/catalog") {
        method = "GET";
        target.pathname = "/model/v1/catalog";
      } else if (incoming.method === "POST" && path === "/v1/responses") {
        method = "POST";
        target.pathname = "/model/v1/responses";
      } else {
        const connection = /^\/v1\/connections\/([a-zA-Z0-9_.:-]+)(\/messages)?$/.exec(path);
        if (incoming.method !== "POST" || !connection || [".", ".."].includes(connection[1]!)) {
          outgoing.writeHead(403).end();
          return;
        }
        method = "POST";
        target.pathname = `/model/v1/connections/${encodeURIComponent(connection[1]!)}${connection[2] ? "/messages" : ""}`;
      }
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        ingress.signal.throwIfAborted();
        const body = Buffer.concat(chunks);
        const reqFn = isHttps ? httpsRequest : httpRequest;
        const forwarded = reqFn(
          target,
          {
            method,
            headers: {
              authorization: `Bearer ${options.token}`,
              "content-type": incoming.headers["content-type"] ?? "application/json",
              ...(incoming.headers.accept ? { accept: String(incoming.headers.accept) } : {}),
              ...(usage && method === "POST" && typeof incoming.headers["x-dispatch-usage"] === "string"
                ? { "x-dispatch-usage": incoming.headers["x-dispatch-usage"] } : {}),
              "content-length": String(body.length),
            },
            ...(isHttps && options.coordinatorCa ? { ca: options.coordinatorCa, rejectUnauthorized: true } : {}),
          },
          response => {
            outgoing.writeHead(response.statusCode ?? 502, {
              "content-type": response.headers["content-type"] ?? "application/json",
            });
            response.on("error", () => outgoing.destroy());
            response.pipe(outgoing);
          },
        );
        forwarded.on("error", () => {
          if (!outgoing.headersSent) outgoing.writeHead(502);
          outgoing.end();
        });
        outgoing.on("close", () => forwarded.destroy());
        forwarded.end(body);
      } catch {
        if (!outgoing.headersSent) outgoing.writeHead(400);
        outgoing.end();
      }
    });
    await new Promise<void>(r => modelProxy!.listen(0, "127.0.0.1", () => r()));
    const port = (modelProxy.address() as { port: number }).port;
    return { origin: `http://127.0.0.1:${port}`, localToken };
  }

  let closedResolve!: () => void;
  const closed = new Promise<void>(r => { closedResolve = r; });

  const shutdown = (cancel = false, onBeforeTransportClose?: () => void) => {
    if (cancel && !closeStarted) {
      cancelRequested = true;
      ingress.abort();
    }
    if (onBeforeTransportClose) {
      if (transportClosed) onBeforeTransportClose();
      else pendingShutdownReplies.push(onBeforeTransportClose);
    }
    return (closing ??= (async () => {
      stopped = true;
      bootstrap.abort();
      clearInterval(idleTimer);
      send({ type: "closing" });
      try {
        await mutation.catch(() => {});
        if (inflightHttpCommands.size > 0) {
          await Promise.allSettled([...inflightHttpCommands]);
        }
        if (!cancelRequested && !suspending && service && ws.readyState === WebSocket.OPEN) {
          // Give a running unsafe call time to record its receipt before suspending Pi.
          await service.waitForIdle(AbortSignal.timeout(10_000), "restart").catch(() => {});
        }
        await drainProgram();
        closeStarted = true;
        if (cancelRequested && service) {
          try {
            await cancelOwned(service);
            didCancelService = true;
          } catch (err) {
            cancelError = err;
          }
        }
        await slack?.close().catch(() => {});
        await googleChat?.close().catch(() => {});
        await teamsAdapter?.close().catch(() => {});
        // Close ChatService while WebSocket is still open so RemoteStorage sends close() and releases Postgres locks cleanly.
        if (service) {
          try {
            await service.close();
          } catch (err) {
            closeError = err;
          }
        }
        if (workspaceSyncSession) {
          const checkpoint = await workspaceSyncSession.checkpoint(didCancelService ? "cancel" : "shutdown");
          if (!checkpoint.ok) closeError ??= new Error(checkpoint.error ?? "Workspace checkpoint failed.");
        }
      } catch (error) {
        closeError = error;
      } finally {
        if (!closeError) send({ type: "released" });
        for (const reply of pendingShutdownReplies.splice(0)) {
          try { reply(); } catch { /* best-effort */ }
        }
        transportClosed = true;
        modelProxy?.closeAllConnections?.();
        modelProxy?.close();
        // The CLI exits on `closed`. Let the TLS socket flush the final release
        // and result frames first. A timeout does not authorize a replacement.
        if (ws.readyState !== WebSocket.CLOSED) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => { ws.terminate(); resolve(); }, 5_000);
            ws.once("close", () => { clearTimeout(timer); resolve(); });
            ws.close();
          });
        }
        closedResolve();
      }
    })());
  };

  let usage = false;
  let activity = false;
  let prepareHttpSend: (() => Promise<void>) | undefined;
  async function loadModels(assignment: WorkerAssignment) {
    bootstrap.signal.throwIfAborted();
    const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
    if (usage) enableGatewayUsage(models);
    const connect = async () => {
      const { origin, localToken } = await startLoopbackModelProxy();
      await refreshGatewayModels(origin, models, localToken, assignment.gatewayAliases, {
        signal: AbortSignal.any([bootstrap.signal, AbortSignal.timeout(30_000)]),
      });
      bootstrap.signal.throwIfAborted();
    };
    // A Stop or an observation only needs storage. An HTTP owner can later
    // receive an explicit new send; load the catalog before that first resume.
    if (assignment.kind === "http-chat" && (assignment.stopBeforeResume || assignment.observeOnly)) {
      let connecting: Promise<void> | undefined;
      prepareHttpSend = () => connecting ??= connect();
    } else if (!("cancelPending" in assignment && assignment.cancelPending)) {
      await connect();
    }
    return models;
  }

  async function handleScheduleAssign(assignment: ScheduleWorkerAssignment) {
    const isFreshPromptRun = "input" in assignment.schedule && assignment.schedule.instance.mode === "new";
    const workspaceKey = isFreshPromptRun
      ? assignment.threadKey
      : `schedule:${assignment.agent}:${assignment.schedule.id}`;
    const workspaceDir = join(options.workspaceRoot, createHash("sha256").update(workspaceKey).digest("hex").slice(0, 16));
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    await initWorkspaceSync(assignment.workspaceSync, workspaceKey, workspaceDir);
    if (stopped) return;
    const runId = assignment.threadKey;
    const done = (error?: string, held = false) => {
      if (stopped) return;
      void shutdown(false, () => send({
        type: "schedule-done", agent: assignment.agent, scheduleId: assignment.schedule.id, runKey: runId,
        ok: !error && !closeError, held, error: error ?? (closeError ? "Could not finish the worker checkpoint." : undefined),
      }));
    };
    const assigned = () => send({ type: "assigned", assignmentId: assignment.assignmentId });
    if ("command" in assignment.schedule) {
      assigned();
      if (assignment.schedule.endAt && Date.now() >= Date.parse(assignment.schedule.endAt)) {
        return done("Schedule expired before execution.");
      }
      const [cmd, ...args] = assignment.schedule.command;
      if (!cmd) throw new Error("Program schedule command is empty.");
      void new Promise<void>((resolveCmd, rejectCmd) => {
        const child = spawn(cmd, args, {
          cwd: workspaceDir,
          detached: true,
          env: {
            ...process.env,
            DISPATCH_DEFINITIONS_ROOT: options.definitionsRoot,
            DISPATCH_WORKSPACE_ROOT: workspaceDir,
            DISPATCH_AGENT_ID: assignment.agent,
            DISPATCH_SCHEDULE_ID: assignment.schedule.id,
            DISPATCH_SCHEDULED_AT: String(assignment.scheduledAt),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        programGroup = child.pid;
        child.stdout.on("data", chunk => process.stdout.write(chunk));
        child.stderr.on("data", chunk => process.stderr.write(chunk));
        child.on("error", rejectCmd);
        child.on("exit", code => {
          if (code === 0) resolveCmd();
          else rejectCmd(new Error("Program schedule failed."));
        });
      }).then(() => done(), () => done("Program schedule failed."));
      return;
    }

    // Keep bootstrap and admission on the assignment line. Only the run itself may outlive it.
    const schedule = assignment.schedule;
    const models = await loadModels(assignment);
    const native = runner.createRunner({ namespace: assignment.namespace });
    const mcpByServer = createCoordinatorMcpExtensions(assignment.mcpTools, mcpCall);
    service = await native.ChatService.open({
      root: options.definitionsRoot,
      stateRoot: join(workspaceDir, ".state"),
      names: [assignment.agent],
      models,
      demo: false,
      resume: false,
      deferResume: true,
      schedules: false,
      cwd: workspaceDir,
      definitionResources: true,
      updateDefinitions: "live",
      artifacts: { backend: artifactBackend },
      prepareAgent(agent) {
        const mcpExts = (agent.mcp ?? []).map(name => mcpByServer[name]).filter(Boolean);
        return {
          ...agent,
          extensions: [...(agent.extensions ?? []), ...workerRuntimeExts, ...(workspaceSyncExt ? [workspaceSyncExt] : []), ...mcpExts],
        };
      },
      storage: async (agent, chat) => {
        const chatNum = chat ? parseChatId(chat, agent.id).number : undefined;
        return RemoteStorage.open(request => storageCall(agent.id, request, chatNum));
      },
    });
    if (stopped) return;
    const fail = (message: string) => { assigned(); done(message); };
    if (schedule.owner && !service.users) return fail("Private schedule owner is not enrolled.");
    const expired = () => schedule.endAt && Date.now() >= Date.parse(schedule.endAt);
    const chat = schedule.instance.mode === "existing"
      ? await service.chat(schedule.instance.id)
      : await service.find(assignment.agent, runId) ?? (assignment.receiptOnly || expired() || stopped ? undefined :
          await service.create(assignment.agent, "schedule", runId,
            `${schedule.id} · ${new Date(assignment.scheduledAt).toISOString()}`,
            { schedule: schedule.id, scheduledAt: assignment.scheduledAt },
            schedule.owner ? { ownerUserId: schedule.owner, visibility: "private" } : undefined));
    if (!chat || chat.agent !== assignment.agent || (schedule.instance.mode === "new" &&
        (chat.source !== "schedule" || chat.origin?.schedule !== schedule.id || chat.origin?.scheduledAt !== assignment.scheduledAt ||
          chat.ownerUserId !== schedule.owner))) return fail("Cannot verify the original schedule conversation.");
    const prior = await service.inChat(chat.id, (tx, id) => tx.submissionByRequest(id, runId));
    if ((!prior && (assignment.receiptOnly || expired())) || (prior && prior.type !== "input")) {
      return fail("Cannot verify the original schedule admission.");
    }
    const held = async () => (await service!.activity()).hosts.some(host => host.conversations.some(c =>
      c.held || c.tasks.some(t => t.state === "blocked")));
    if (await held()) { assigned(); return done("Scheduled work is held.", true); }
    if (stopped) return;
    if (!prior && expired()) return fail("Schedule expired before admission.");
    const authority = schedule.owner ? { channel: "schedule", handle: schedule.owner } : undefined;
    const submissionId = prior?.id ?? (await service.submit(chat.id, schedule.input, runId, "followUp", "schedule", [], authority)).submissionId;
    if (stopped) return;
    await service.resume();
    assigned();
    const owner = service;
    void (async () => {
      try {
        // A held input has no settlement deadline. Wait for foreground work, including delivery, instead.
        await owner.waitForIdle(bootstrap.signal);
        const receipt = await owner.receipt(chat.id, submissionId);
        done(receipt.status === "done" ? undefined : `Scheduled prompt ended with status ${receipt.status}.`);
      } catch {
        if (stopped) return;
        if (await held().catch(() => false)) return done("Scheduled work is held.", true);
        void shutdown(false);
      }
    })();
  }

  function startIdleMonitor(effectiveIdleMs: number) {
    let checking = false;
    let wasBusy = false;
    idleTimer = setInterval(() => {
      if (stopped || checking || admitting > 0 || !admittedAny || !service) return;
      checking = true;
      const observed = mutation;
      void service
        .busy()
        .then(busy => {
          if (stopped || observed !== mutation || admitting) return;
          if (busy) {
            wasBusy = true;
            lastBusyAt = Date.now();
            return;
          }
          if (wasBusy) {
            wasBusy = false;
            if (workspaceSyncSession) {
              void workspaceSyncSession.checkpoint("turn-idle");
            }
          }
          if (Date.now() - lastBusyAt >= effectiveIdleMs && admitting === 0) {
            void shutdown(false, () => {
              if (!closeError && !cancelRequested) send({ type: "idle", key: latestKey });
            });
          }
        })
        .catch(() => { if (!stopped) void shutdown(false); })
        .finally(() => {
          checking = false;
        });
    }, Math.min(2_000, Math.max(250, Math.floor(effectiveIdleMs / 4))));
  }

  async function handleGoogleChatAssign(assignment: GoogleChatWorkerAssignment) {
    const workspaceDir = join(options.workspaceRoot, createHash("sha256").update(assignment.threadKey).digest("hex").slice(0, 16));
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    await initWorkspaceSync(assignment.workspaceSync, assignment.threadKey, workspaceDir);
    latestKey = assignment.thread.key;
    admittedAny = Boolean(assignment.resumeOnly);
    lastBusyAt = Date.now();

    const models = await loadModels(assignment);
    const native = runner.createRunner({ namespace: assignment.namespace });
    const mcpByServer = createCoordinatorMcpExtensions(assignment.mcpTools, mcpCall);
    const api = createGoogleChatApiRelay(googleChatApiCall);
    googleChat = await prepareGoogleChat(native, {
      config: assignment.googleChatConfig,
      api,
      onStream: emitStream,
    });

    const spaceNote = `Google Chat context: project=${assignment.thread.project}, space=${assignment.thread.space}, thread=${assignment.thread.thread}.`;

    ownedChat = { agent: assignment.agent, source: "google-chat", key: googleThreadKey(assignment.thread) };
    service = await native.ChatService.open({
      singleChat: { ...ownedChat, ingress: ingress.signal },
      root: options.definitionsRoot,
      stateRoot: join(workspaceDir, ".state"),
      names: [assignment.agent],
      models,
      demo: false,
      resume: false,
      deferResume: true,
      schedules: false,
      cwd: workspaceDir,
      definitionResources: true,
      updateDefinitions: "live",
      extensions: [googleChat.extension],
      replySink: googleChat.queueReply,
      artifacts: { backend: artifactBackend },
      prepareAgent(agent) {
        const mcpExts = (agent.mcp ?? []).map(name => mcpByServer[name]).filter(Boolean);
        return {
          ...agent,
          instructions: `${agent.instructions}\n\n${spaceNote}`,
          extensions: [...(agent.extensions ?? []), ...workerRuntimeExts, ...(workspaceSyncExt ? [workspaceSyncExt] : []), ...mcpExts],
        };
      },
      storage: async (agent, chat) => {
        const chatNum = chat ? parseChatId(chat, agent.id).number : undefined;
        return RemoteStorage.open(request => storageCall(agent.id, request, chatNum));
      },
    });

    if (stopped) return;
    if (assignment.cancelPending) {
      await cancelOwned(service);
    } else {
      await googleChat.start(service, false);
      if (stopped) return;
      await service.resume();
      startIdleMonitor(assignment.idleMs ?? options.idleMs ?? 300_000);
    }
    send({ type: "assigned", assignmentId: assignment.assignmentId });
  }

  async function handleTeamsAssign(assignment: TeamsWorkerAssignment) {
    const workspaceDir = join(options.workspaceRoot, createHash("sha256").update(assignment.threadKey).digest("hex").slice(0, 16));
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    await initWorkspaceSync(assignment.workspaceSync, assignment.threadKey, workspaceDir);
    latestKey = assignment.thread.key;
    admittedAny = Boolean(assignment.resumeOnly);
    lastBusyAt = Date.now();

    const models = await loadModels(assignment);
    const native = runner.createRunner({ namespace: assignment.namespace });
    const mcpByServer = createCoordinatorMcpExtensions(assignment.mcpTools, mcpCall);
    const api = createTeamsApiRelay(teamsApiCall);
    teamsAdapter = await prepareTeams(native, {
      config: teamsThreadConfig(assignment.teamsConfig, { ...assignment.thread, agent: assignment.agent }),
      api,
      serviceUrlOptions: assignment.serviceUrlOptions,
      onStream: emitStream,
    });

    const ctxEntries = Object.entries(assignment.thread.context ?? {}).map(([k, v]) => `${k}=${v}`);
    const teamsNoteParts = [
      `Microsoft Teams context: tenant=${assignment.thread.tenantId}, conversationType=${assignment.thread.conversationType}, conversation=${assignment.thread.conversationId}, user=${assignment.thread.user}${assignment.thread.userName ? ` (${assignment.thread.userName})` : ""}${ctxEntries.length ? `, ${ctxEntries.join(", ")}` : ""}.`,
      ...(assignment.thread.instructions ? [assignment.thread.instructions] : []),
    ];
    const teamsNote = teamsNoteParts.join("\n\n");

    ownedChat = { agent: assignment.agent, source: "teams", key: teamsThreadKey(assignment.thread) };
    service = await native.ChatService.open({
      singleChat: { ...ownedChat, ingress: ingress.signal },
      root: options.definitionsRoot,
      stateRoot: join(workspaceDir, ".state"),
      names: [assignment.agent],
      models,
      demo: false,
      resume: false,
      deferResume: true,
      schedules: false,
      cwd: workspaceDir,
      definitionResources: true,
      updateDefinitions: "live",
      extensions: [teamsAdapter.extension],
      replySink: teamsAdapter.queueReply,
      artifacts: { backend: artifactBackend },
      prepareAgent(agent) {
        const mcpExts = (agent.mcp ?? []).map(name => mcpByServer[name]).filter(Boolean);
        return {
          ...agent,
          instructions: `${agent.instructions}\n\n${teamsNote}`,
          extensions: [...(agent.extensions ?? []), ...workerRuntimeExts, ...(workspaceSyncExt ? [workspaceSyncExt] : []), ...mcpExts],
        };
      },
      storage: async (agent, chat) => {
        const chatNum = chat ? parseChatId(chat, agent.id).number : undefined;
        return RemoteStorage.open(request => storageCall(agent.id, request, chatNum));
      },
    });

    if (stopped) return;
    if (assignment.cancelPending) {
      await cancelOwned(service);
    } else {
      await teamsAdapter.start(service, false);
      if (stopped) return;
      await service.resume();
      startIdleMonitor(assignment.idleMs ?? options.idleMs ?? 300_000);
    }
    send({ type: "assigned", assignmentId: assignment.assignmentId });
  }

  async function handleHttpChatAssign(assignment: HttpChatWorkerAssignment) {
    const workspaceDir = join(options.workspaceRoot, createHash("sha256").update(assignment.threadKey).digest("hex").slice(0, 16));
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    await initWorkspaceSync(assignment.workspaceSync, assignment.threadKey, workspaceDir);
    httpAssignment = assignment;
    latestKey = assignment.chatId;
    lastBusyAt = Date.now();
    admittedAny = true;

    const models = await loadModels(assignment);
    const native = runner.createRunner({ namespace: assignment.namespace });
    const mcpByServer = createCoordinatorMcpExtensions(assignment.mcpTools, mcpCall);

    ownedChat = { agent: assignment.agent, source: assignment.source, key: assignment.chatKey };
    service = await native.ChatService.open({
      singleChat: { ...ownedChat, ingress: ingress.signal },
      root: options.definitionsRoot,
      stateRoot: join(workspaceDir, ".state"),
      names: [assignment.agent],
      models,
      demo: false,
      resume: false,
      deferResume: true,
      schedules: false,
      cwd: workspaceDir,
      definitionResources: true,
      updateDefinitions: "live",
      artifacts: { backend: artifactBackend },
      prepareAgent(agent) {
        const mcpExts = (agent.mcp ?? []).map(name => mcpByServer[name]).filter(Boolean);
        return {
          ...agent,
          extensions: [...(agent.extensions ?? []), ...workerRuntimeExts, ...(workspaceSyncExt ? [workspaceSyncExt] : []), ...mcpExts],
        };
      },
      storage: async (agent, chat) => {
        const chatNum = chat ? parseChatId(chat, agent.id).number : undefined;
        return RemoteStorage.open(request => storageCall(agent.id, request, chatNum));
      },
    });

    if (stopped) return;
    if (assignment.stopBeforeResume) {
      await cancelOwned(service);
    } else if (!assignment.observeOnly) {
      await service.resume();
    }
    startIdleMonitor(assignment.idleMs ?? options.idleMs ?? 300_000);
    send({ type: "assigned", assignmentId: assignment.assignmentId });
  }

  async function executeHttpCommand(command: CloudHttpCommand): Promise<unknown> {
    if (stopped || !service || !httpAssignment) throw new Error("Worker has no active HTTP chat assignment.");
    lastBusyAt = Date.now();
    switch (command.method) {
      case "create": {
        if (httpAssignment.creating === false || command.agent !== httpAssignment.agent || command.key !== httpAssignment.chatKey) {
          throw new Error("Unexpected HTTP conversation route.");
        }
        const existing = await service.find(command.agent, command.key);
        const source = command.source ?? "cli";
        if (existing) {
          // Opening an indexed chat completes its store without create's origin adoption.
          if (existing.id !== `${command.agent}:1` || existing.source !== source || !isDeepStrictEqual(existing.origin, command.origin)) {
            throw Object.assign(new Error("HTTP conversation identity changed."), { status: 409 });
          }
          return (await service.resolve(existing.id)).chat;
        }
        return service.create(command.agent, source, command.key, command.title, command.origin as runner.Chat["origin"]);
      }
      case "find":
        return (await service.find(command.agent, command.key)) ?? null;
      case "send": {
        if (httpAssignment.observeOnly || httpAssignment.stopBeforeResume) {
          bootstrap.signal.throwIfAborted();
          try {
            await prepareHttpSend?.();
            await service.resume();
          } catch (error) {
            // Reassign on the next attempt rather than pinning a partial catalog.
            void shutdown(false);
            throw error;
          }
          httpAssignment.observeOnly = false;
          delete httpAssignment.stopBeforeResume;
        }
        bootstrap.signal.throwIfAborted();
        const source = (command.source as runner.Chat["source"]) ?? "cli";
        const mode = source === "agent" ? command.mode ?? "followUp" : command.mode ?? "steer";
        return service.submit(
          command.id,
          command.text,
          command.requestId,
          mode,
          source,
          [],
        );
      }
      case "receipt":
        return service.receipt(command.id, command.submissionId);
      case "snapshot":
        return service.snapshot(command.id);
      case "stop":
        if (command.id !== `${httpAssignment.agent}:1`) throw new Error("Unexpected HTTP conversation.");
        await cancelOwned(service);
        return {};
    }
  }

  async function handleAssign(assignment: WorkerAssignment) {
    if (assignment.kind === "schedule") {
      await handleScheduleAssign(assignment);
      return;
    }
    if (assignment.kind === "google-chat") {
      await handleGoogleChatAssign(assignment);
      return;
    }
    if (assignment.kind === "teams") {
      await handleTeamsAssign(assignment);
      return;
    }
    if (assignment.kind === "http-chat") {
      await handleHttpChatAssign(assignment);
      return;
    }
    const workspaceDir = join(options.workspaceRoot, createHash("sha256").update(assignment.threadKey).digest("hex").slice(0, 16));
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    await initWorkspaceSync(assignment.workspaceSync, assignment.threadKey, workspaceDir);
    slackWorkspaceDir = workspaceDir;
    latestKey = assignment.thread.key;
    admittedAny = Boolean(assignment.resumeOnly);
    lastBusyAt = Date.now();

    const models = await loadModels(assignment);
    const slackConfig = slackThreadConfig(assignment.slackConfig, assignment.thread);
    const native = runner.createRunner({ namespace: assignment.namespace,
      conversationalProgressMs: conversationalInterval(slackConfig, assignment.thread.channel) });
    const mcpByServer = createCoordinatorMcpExtensions(assignment.mcpTools, mcpCall);
    const webApi = createSlackWebApi(slackApiCall);
    slack = await prepareSlack(options.definitionsRoot, native, {
      config: slackConfig,
      onArtifactDelivered: activity ? (work, createdAt) => send({ type: "usage-delivery", work, createdAt }) : undefined,
      webApi,
      onStream: emitStream,
    });

    const profileNote = (() => {
      const profile = assignment.thread.profile;
      const lines: string[] = [];
      lines.push(`Slack channel context: channel_id=${assignment.thread.channel}, thread_ts=${assignment.thread.thread}, direct=${assignment.thread.direct}.`);
      if (profile?.id) lines.push(`Channel profile: ${profile.id}.`);
      if (profile?.context && Object.keys(profile.context).length) {
        lines.push(`Channel context: ${JSON.stringify(profile.context)}.`);
      }
      const peerEntries = Object.entries(assignment.slackConfig.peerBotNames ?? {});
      if (peerEntries.length) {
        lines.push(
          `Workspace peer agents (tag with raw <@USER_ID> in Slack to start a turn for them; omit peer tags when done): ${peerEntries.map(([id, name]) => `${name}=<@${id}>`).join(", ")}.`,
        );
      }
      if (profile?.instructions) lines.push(profile.instructions);
      return lines.join("\n");
    })();

    const slackAttachmentsExt = createSlackAttachmentsExtension(workspaceDir);

    ownedChat = { agent: assignment.agent, source: "slack", key: slackThreadKey(assignment.thread.team, assignment.thread.channel, assignment.thread.thread) };
    service = await native.ChatService.open({
      singleChat: { ...ownedChat, ingress: ingress.signal },
      root: options.definitionsRoot,
      stateRoot: join(workspaceDir, ".state"),
      names: [assignment.agent],
      models,
      demo: false,
      resume: false,
      deferResume: true,
      schedules: false,
      cwd: workspaceDir,
      definitionResources: true,
      updateDefinitions: "live",
      extensions: [slack.extension],
      replySink: slack.queueReply,
      artifacts: { backend: artifactBackend, sink: slack.queueArtifact },
      prepareAgent(agent) {
        const mcpExts = (agent.mcp ?? []).map(name => mcpByServer[name]).filter(Boolean);
        return {
          ...agent,
          instructions: `${agent.instructions}\n\n${profileNote}`,
          extensions: [
            ...(agent.extensions ?? []),
            ...workerRuntimeExts,
            ...(workspaceSyncExt ? [workspaceSyncExt] : []),
            slackAttachmentsExt,
            ...mcpExts,
          ],
        };
      },
      storage: async (agent, chat) => {
        const chatNum = chat ? parseChatId(chat, agent.id).number : undefined;
        return RemoteStorage.open(request => storageCall(agent.id, request, chatNum));
      },
    });

    if (stopped) return;
    if (assignment.withdrawKey !== undefined) {
      suspending = true;
      const chat = await service.find(ownedChat.agent, ownedChat.key);
      if (!chat || !assignment.cancelPending) throw new Error("Missing withdrawal target.");
      await slack.withdraw(service, chat.id, assignment.thread, assignment.withdrawKey);
    } else if (assignment.cancelPending) {
      await cancelOwned(service);
    } else {
      await slack.start(service, false);
      if (stopped) return;
      await service.resume();
      startIdleMonitor(assignment.idleMs ?? options.idleMs ?? 300_000);
    }
    send({ type: "assigned", assignmentId: assignment.assignmentId });
  }

  let mutation = Promise.resolve();

  ws.on("open", () => {
    send({ type: "ready-pool", workerId: options.workerId, gracefulClose: true, recovery: true, withdrawal: true, isolatedChat: true });
  });

  ws.on("message", raw => {
    let msg: CoordinatorToWorkerMessage;
    try {
      msg = JSON.parse(String(raw)) as CoordinatorToWorkerMessage;
    } catch {
      return;
    }
    if (msg.type === "storage-reply") {
      const call = storageCalls.get(msg.id);
      if (call) {
        storageCalls.delete(msg.id);
        clearTimeout(call.timer);
        call.resolve(msg.reply);
        if (msg.reply.status === "fatal" || msg.reply.status === "conflict") {
          // A failed open never returns a handle for service.close() to flush.
          closeError ??= new Error("Worker storage checkpoint failed.");
          if (!stopped) void shutdown(false);
        }
      }
      return;
    }
    if (msg.type === "artifact-reply") {
      const call = artifactCalls.get(msg.id);
      if (call) {
        artifactCalls.delete(msg.id);
        clearTimeout(call.timer);
        call.resolve(msg);
      }
      return;
    }
    if (msg.type === "slack-api-reply") {
      const call = slackCalls.get(msg.id);
      if (call) {
        slackCalls.delete(msg.id);
        clearTimeout(call.timer);
        if (msg.ok) call.resolve(msg.result);
        else {
          call.reject(
            Object.assign(new Error(msg.error ?? "Slack API error"), {
              data: { error: msg.code },
              retryAfter: msg.retryAfter,
            }),
          );
        }
      }
      return;
    }
    if (msg.type === "google-chat-api-reply") {
      const call = googleChatCalls.get(msg.id);
      if (call) {
        googleChatCalls.delete(msg.id);
        clearTimeout(call.timer);
        if (msg.ok) call.resolve(msg.result);
        else call.reject(new GoogleApiError(msg.status ?? 500, msg.retryAfter ?? 30_000));
      }
      return;
    }
    if (msg.type === "teams-api-reply") {
      const call = teamsCalls.get(msg.id);
      if (call) {
        teamsCalls.delete(msg.id);
        clearTimeout(call.timer);
        if (msg.ok) call.resolve(msg.result);
        else call.reject(new TeamsApiError(msg.status ?? 500, msg.retryAfter ?? 30_000, msg.error));
      }
      return;
    }
    if (msg.type === "mcp-reply") {
      const call = mcpCalls.get(msg.id);
      if (call) {
        mcpCalls.delete(msg.id);
        clearTimeout(call.timer);
        if (msg.ok && msg.result) call.resolve(msg.result);
        else call.reject(new Error(msg.error ?? "MCP call failed."));
      }
      return;
    }
    if (msg.type === "event-saved") {
      streamAcks.get(msg.eventId)?.resolve();
      streamAcks.delete(msg.eventId);
      return;
    }
    if (stopped && (msg.type === "receive" || msg.type === "receive-google-chat" || msg.type === "receive-teams" || msg.type === "http-command")) {
      send({ type: "result", id: msg.id, ok: false, error: "Worker is closing." });
      return;
    }
    if (msg.type === "assign") {
      usage = msg.usage === true;
      activity = msg.activity === true;
      mutation = mutation
        .then(() => handleAssign(msg.assignment))
        .catch(err => {
          const error = "Worker assignment failed.";
          if (stopped) return;
          console.error(error);
          send({ type: "assign-failed", assignmentId: msg.assignment.assignmentId, error });
          void shutdown(false);
        });
      return;
    }
    if (msg.type === "receive") {
      mutation = mutation.then(async () => {
        if (!slack) {
          send({ type: "result", id: msg.id, ok: false, error: "Worker has no active Slack assignment." });
          return;
        }
        admitting++;
        latestKey = msg.input.key;
        lastBusyAt = Date.now();
        try {
          let inputToAdmit = msg.input;
          if (msg.input.sharedFiles?.length && slackWorkspaceDir) {
            const stagedFiles = await Promise.all(
              msg.input.sharedFiles.map(async file => {
                try {
                  const saved = await downloadSlackFileToWorkspace(slackWorkspaceDir!, file.id, file.name);
                  return {
                    ...file,
                    ...(saved.name ? { name: saved.name } : {}),
                    ...(saved.mimeType ? { mimetype: saved.mimeType } : {}),
                    localPath: saved.path,
                    size: saved.size,
                  };
                } catch (err) {
                  console.warn(`Could not pre-stage Slack file ${file.id}:`, err instanceof Error ? err.message : String(err));
                  return file;
                }
              }),
            );
            inputToAdmit = { ...msg.input, sharedFiles: stagedFiles };
          }
          await slack.receive(inputToAdmit);
          admittedAny = true;
          send({ type: "result", id: msg.id, ok: true });
        } catch (error) {
          send({ type: "result", id: msg.id, ok: false, error: error instanceof Error ? error.message : String(error) });
        } finally {
          admitting--;
        }
      });
      return;
    }
    if (msg.type === "receive-google-chat") {
      mutation = mutation.then(async () => {
        if (!googleChat) {
          send({ type: "result", id: msg.id, ok: false, error: "Worker has no active Google Chat assignment." });
          return;
        }
        admitting++;
        latestKey = msg.input.key;
        lastBusyAt = Date.now();
        try {
          await googleChat.receive(msg.input);
          admittedAny = true;
          send({ type: "result", id: msg.id, ok: true });
        } catch (error) {
          send({ type: "result", id: msg.id, ok: false, error: error instanceof Error ? error.message : String(error) });
        } finally {
          admitting--;
        }
      });
      return;
    }
    if (msg.type === "receive-teams") {
      mutation = mutation.then(async () => {
        if (!teamsAdapter) {
          send({ type: "result", id: msg.id, ok: false, error: "Worker has no active Teams assignment." });
          return;
        }
        admitting++;
        latestKey = msg.input.key;
        lastBusyAt = Date.now();
        try {
          await teamsAdapter.receive(msg.input);
          admittedAny = true;
          send({ type: "result", id: msg.id, ok: true });
        } catch (error) {
          send({ type: "result", id: msg.id, ok: false, error: error instanceof Error ? error.message : String(error) });
        } finally {
          admitting--;
        }
      });
      return;
    }
    if (msg.type === "http-command") {
      // Run non-blocking read/write RPCs without waiting for prior turns, while incrementing admitting to protect idle shutdown.
      admitting++;
      const op = executeHttpCommand(msg.command)
        .then(result => {
          send({ type: "result", id: msg.id, ok: true, result });
        })
        .catch(error => {
          const message = error instanceof Error ? error.message : String(error);
          const rawStatus = (error as { status?: number } | undefined)?.status;
          const status =
            typeof rawStatus === "number"
              ? rawStatus
              : message === "Unknown conversation." || message === "Unknown submission." || message === "Conversation already has a different origin."
                ? 400
                : 500;
          send({ type: "result", id: msg.id, ok: false, error: message, status });
        })
        .finally(() => {
          inflightHttpCommands.delete(op);
          admitting--;
        });
      inflightHttpCommands.add(op);
      return;
    }
    if (msg.type === "cancel") {
      void shutdown(true, () => {
        if (didCancelService && !closeError) {
          send({ type: "result", id: msg.id, ok: true });
        } else {
          const err = cancelError ?? closeError;
          send({
            type: "result",
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : "Worker closed before cancellation completed.",
          });
        }
      });
      return;
    }
    if (msg.type === "close") {
      if (msg.suspend) suspending = true;
      void shutdown(false, () => {
        if (!closeError) {
          send({ type: "result", id: msg.id, ok: true });
        } else {
          send({
            type: "result",
            id: msg.id,
            ok: false,
            error: closeError instanceof Error ? closeError.message : String(closeError),
          });
        }
      });
      return;
    }
  });

  ws.on("error", error => {
    console.error(`Cloud worker WebSocket error (${options.workerId}):`, error.message);
  });

  ws.on("close", () => {
    for (const [, call] of storageCalls) {
      clearTimeout(call.timer);
      call.reject(new Error("Coordinator WebSocket closed."));
    }
    storageCalls.clear();
    for (const [, call] of artifactCalls) {
      clearTimeout(call.timer);
      call.reject(new Error("Coordinator WebSocket closed."));
    }
    artifactCalls.clear();
    for (const [, call] of slackCalls) {
      clearTimeout(call.timer);
      call.reject(new Error("Coordinator WebSocket closed."));
    }
    slackCalls.clear();
    for (const [, call] of googleChatCalls) {
      clearTimeout(call.timer);
      call.reject(new Error("Coordinator WebSocket closed."));
    }
    googleChatCalls.clear();
    for (const [, call] of teamsCalls) {
      clearTimeout(call.timer);
      call.reject(new Error("Coordinator WebSocket closed."));
    }
    teamsCalls.clear();
    for (const [, call] of mcpCalls) {
      clearTimeout(call.timer);
      call.reject(new Error("Coordinator WebSocket closed."));
    }
    mcpCalls.clear();
    for (const [, ack] of streamAcks) {
      ack.reject(new Error("Coordinator WebSocket closed."));
    }
    streamAcks.clear();
    void shutdown(false);
  });

  return {
    closed,
    close: (cancel = false) => shutdown(cancel),
  };
}
