import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative } from "node:path";
import { WebSocket } from "ws";
import {
  parseChatId,
  RemoteStorage,
  type StorageReply,
  type StorageRequest,
} from "@dispatch/remote";
import { createModels } from "@earendil-works/pi-ai/models";
import * as runner from "@dispatch/runner";
import {
  connectHostModels,
  type HostModelsConfig,
} from "@dispatch/runner/host-models";
import { serviceSettings, type ServicePolicy } from "@dispatch/runner/settings";
import { readDocument } from "@dispatch/backend/central";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Cursor } from "@earendil-works/pi-durable";

export interface WorkerConfig {
  service: string;
  run: string;
  tokenFile: string;
  allowLoopback?: boolean;
  definitionsRoot: string;
  stateRoot: string;
  names: string[];
  host: HostModelsConfig & ServicePolicy & { cwd: string };
}

const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

async function scan<T>(
  read: (cursor?: Cursor) => Promise<{ items: readonly T[]; next?: Cursor }>,
) {
  const result: T[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await read(cursor);
    result.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return result;
}

/** Check while the storage reservation/native owner is held, before resume/abort. */
async function admit(
  service: runner.ChatService,
  selectedChatId?: string,
  stop = false,
) {
  const selectedAgent = selectedChatId ? parseChatId(selectedChatId).agent : undefined;
  for (const [agent, host] of service.hosts) {
    if (stop && agent !== selectedAgent) continue;
    if ((await host.harness.inspect(context)).scheduling !== "paused") continue;
    const chatsDoc = (await readDocument(host.storage, "dispatch.chats")) as { open?: Record<string, boolean> } | undefined;
    const unrelatedOpen = Object.keys(chatsDoc?.open ?? {}).some(
      (id) => chatsDoc?.open?.[id] && id !== selectedChatId,
    );
    const tasks = await scan((cursor) =>
      host.storage.scanTasks({}, 250, cursor, context),
    );
    const submissions = await scan((cursor) =>
      host.storage.scanSubmissions({}, 250, cursor, context),
    );
    if (
      unrelatedOpen ||
      tasks.some((task) => task.state.status !== "terminal") ||
      submissions.some((item) => ["queued", "placed"].includes(item.status))
    ) {
      const error = new Error(
        "Suspended work outside this conversation ownership tree. Finish or stop it in its original owner, then retry. No unrelated work was resumed.",
      );
      Object.assign(error, { status: 409 });
      throw error;
    }
  }
}

export async function startWorker(config: WorkerConfig) {
  const url = new URL("/workers", config.service);
  url.searchParams.set("run", config.run);
  if (
    url.protocol !== "https:" &&
    !(
      config.allowLoopback &&
      url.protocol === "http:" &&
      url.hostname === "127.0.0.1"
    )
  )
    throw new Error(
      "Worker service requires HTTPS (or explicit synthetic loopback).",
    );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const token = (await readFile(config.tokenFile, "utf8")).trim();
  if (token.length < 32) throw new Error("Worker token too short.");
  let socket: WebSocket;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const calls = new Map<
    string,
    {
      resolve(value: StorageReply): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const artifactCalls = new Map<
    string,
    {
      resolve(value: any): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let service: runner.ChatService | undefined;
  let connection: Awaited<ReturnType<typeof connectHostModels>> | undefined;
  let opening: Promise<runner.ChatService> | undefined;
  const native = runner.createRunner();

  const storageCall = (agent: string, request: StorageRequest, chat?: string) =>
    new Promise<StorageReply>((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) {
        if (stopped && request.method === "close") {
          resolve({ status: "fatal", error: "Storage transport closed during shutdown." });
          return;
        }
        reject(new Error("Disconnected storage transport."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        calls.delete(id);
        reject(new Error("Storage response uncertain."));
      }, 15000);
      calls.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ type: "storage", id, agent, ...(chat !== undefined ? { chat } : {}), request }));
    });

  const artifactCall = (payload: Record<string, unknown>) =>
    new Promise<any>((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new Error("Disconnected artifact transport."));
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        artifactCalls.delete(id);
        reject(new Error("Artifact transfer timed out."));
      }, 60000);
      artifactCalls.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ ...payload, id }));
    });

  const artifactBackend = (agent: { id: string }, chat?: string): runner.ArtifactBackend => {
    const chatNum = chat ? parseChatId(chat, agent.id).number : undefined;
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
        } catch (error) { await file.close(); throw error; }
        return { chunks: file.createReadStream(), name: basename(path) };
      },
      async freeze(conversation, source, name, mimeType) {
        const chunks: Buffer[] = [];
        for await (const chunk of source.chunks) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        const sha256 = digest(bytes);
        if ((source.size !== undefined && bytes.byteLength !== source.size) || (source.sha256 !== undefined && sha256 !== source.sha256)) {
          throw new Error("Artifact transfer failed its size/checksum verification; nothing was published.");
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
        if (!reply.ok) throw new Error(reply.error ?? "Could not store artifact in Central.");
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
        if (!reply.ok || typeof reply.bytes !== "string") throw new Error(reply.error ?? "Artifact not found in Central.");
        const bytes = Buffer.from(reply.bytes, "base64");
        if (bytes.byteLength !== artifact.size || digest(bytes) !== artifact.sha256) {
          throw new Error("Stored artifact failed integrity check.");
        }
        return bytes;
      },
    };
  };

  let models: ReturnType<typeof createModels> | undefined;
  async function own() {
    if (service) return service;
    if (opening) return opening;
    opening = (async () => {
      process.env.DISPATCH_SESSION_STATE_ROOT = config.stateRoot;
      models = createModels({
        authContext: {
          env: async () => undefined,
          fileExists: async () => false,
        },
      });
      connection = await connectHostModels(config.host, models);
      for (const provider of models.getProviders())
        models.setProvider(runner.withPrivateProviderErrors(provider));
      try {
        service = await native.ChatService.open({
          root: config.definitionsRoot,
          stateRoot: config.stateRoot,
          names: config.names,
          models,
          demo: false,
          resume: false,
          cwd: config.host.cwd,
          definitionResources: true,
          settings: serviceSettings(config.host),
          artifacts: { backend: artifactBackend },
          storage: async (agent: runner.LoadedAgent, chat?: string) => {
            const chatNum = chat ? parseChatId(chat, agent.id).number : undefined;
            const storage = await RemoteStorage.open((request) =>
              storageCall(agent.id, request, chatNum),
            );
            try {
              const saved = (await readDocument(
                storage,
                "dispatch.runner",
              )) as any;
              const extensions = [
                "dispatch.schedules",
                "dispatch.definition-resources",
                ...(agent.messages?.length
                  ? [`dispatch.instance-messages.${agent.id}`]
                  : []),
              ];
              if (
                saved?.fingerprint &&
                (saved.fingerprint !== agent.fingerprint ||
                  saved.execution !== "live" ||
                  saved.cwd !== config.host.cwd ||
                  saved.artifactVersion !== 1 ||
                  saved.hostExtensions?.some(
                    (name: string) => !extensions.includes(name),
                  ))
              ) {
                throw Object.assign(
                  new Error(
                    "Saved native definition/host differs. Use the original release and host bindings; no migration was applied.",
                  ),
                  { status: 409 },
                );
              }
              return storage;
            } catch (error) {
              await storage.close().catch(() => {});
              throw error;
            }
          },
        });
        return service;
      } catch (error) {
        await connection.close();
        throw error;
      }
    })();
    try {
      return await opening;
    } finally {
      opening = undefined;
    }
  }

  // Mutations serialize only at admission to this native work scope, never a
  // principal-wide execution queue; Pi owns concurrent conversations/tasks.
  let mutation = Promise.resolve();
  async function execute(value: any) {
    try {
      let result;
      if (value.method === "observe") {
        // Never lazily open a closed chat store during observation; only snapshot open stores.
        const chatId = String(value.args?.[0] ?? "");
        const isOpen = service ? (await service.stores()).some(store => store.chat === chatId) : false;
        if (service && isOpen) {
          try {
            result = await service.snapshot(chatId);
          } catch {
            result = null;
          }
        } else result = null;
      } else {
        const methods = ["create", "submit", "stop", "artifact"];
        if (!methods.includes(value.method) || !Array.isArray(value.args))
          throw new Error("Invalid worker command.");
        if (value.method === "artifact" && !service)
          throw Object.assign(
            new Error(
              "Artifact bytes require the original retained worker owner. History remains read-only.",
            ),
            { status: 409 },
          );
        const owner = service ?? (await own());
        if (value.method === "artifact") {
          const artifact = await owner.artifact(value.args[0], value.args[1]);
          result = {
            ...artifact,
            bytes: Buffer.from(artifact.bytes).toString("base64"),
          };
        } else {
          await admit(
            owner,
            value.method === "create" ? undefined : String(value.args[0]),
            value.method === "stop",
          );
          if (value.method !== "create") await owner.resolve(value.args[0]);
          if (value.method === "submit") {
            const files = value.args[5] ?? [];
            runner.prepareContent(value.args[1], files);
            if (files.some((file: runner.AttachmentFile) => file.mimeType.startsWith("image/"))) {
              const definition = owner.agents.find(agent => agent.id === value.args[0].split(":")[0])!;
              if (!models?.getModel(definition.model.provider, definition.model.id)?.input.includes("image"))
                throw Object.assign(new Error("This authored model does not accept images. Remove the image or choose an image-capable agent."), { status: 409 });
            }
          }
          if (value.method === "submit")
            await owner.start();
          if (value.method === "create")
            result = await owner.create(
              value.args[0],
              value.args[1],
              value.args[2],
            );
          if (value.method === "submit")
            result = await owner.submit(
              value.args[0],
              value.args[1],
              value.args[2],
              value.args[3],
              value.args[4],
              value.args[5] ?? [],
            );
          if (value.method === "stop") await owner.stop(value.args[0]);
        }
      }
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: "result", id: value.id, result }));
    } catch (error) {
      if (socket.readyState === WebSocket.OPEN)
        socket.send(
          JSON.stringify({
            type: "result",
            id: value.id,
            status: (error as any).status,
            error:
              (error as any).status === 409
                ? (error as Error).message
                : "Native operation failed; preserve request identity and reconcile with its original owner.",
          }),
        );
    }
  }

  function connect() {
    socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${token}` },
      followRedirects: false,
      maxPayload: 0,
    });
    socket.on("error", () => {});
    socket.on("message", (bytes) => {
      let value;
      try {
        value = JSON.parse(String(bytes));
      } catch {
        return;
      }
      if (value.type === "storage-reply") {
        const call = calls.get(value.id);
        if (!call) return;
        calls.delete(value.id);
        clearTimeout(call.timer);
        call.resolve(value.reply);
      } else if (value.type === "artifact-reply") {
        const call = artifactCalls.get(value.id);
        if (!call) return;
        artifactCalls.delete(value.id);
        clearTimeout(call.timer);
        call.resolve(value);
      } else if (value.type === "command") {
        if (value.method === "observe") void execute(value);
        else {
          const run = mutation.then(() => execute(value));
          mutation = run.catch(() => {});
        }
      }
    });
    socket.on("close", () => {
      for (const [id, call] of calls) {
        calls.delete(id);
        clearTimeout(call.timer);
        call.reject(new Error("Storage transport closed."));
      }
      for (const [id, call] of artifactCalls) {
        artifactCalls.delete(id);
        clearTimeout(call.timer);
        call.reject(new Error("Artifact transport closed."));
      }
      if (!stopped) timer = setTimeout(connect, 1000);
    });
  }
  connect();
  return {
    close: async () => {
      stopped = true;
      clearTimeout(timer);
      // Close native hosts while the WebSocket is still open so Central evicts
      // Postgres stores and releases advisory locks immediately.
      try { await service?.close(); } finally {
        socket?.close();
        await connection?.close();
      }
    },
  };
}
