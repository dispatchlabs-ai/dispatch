import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { WebSocket } from "ws";
import {
  chatNumber,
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
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type Cursor, type JsonObject, type SessionDocToken, type Storage, type TaskInspection } from "@earendil-works/pi-durable";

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

async function everyPage<T>(
  read: (cursor?: Cursor) => Promise<{ items: readonly T[]; next?: Cursor }>,
  settled: (item: T) => boolean,
) {
  let cursor: Cursor | undefined;
  do {
    const page = await read(cursor);
    if (!page.items.every(settled)) return false;
    cursor = page.next;
  } while (cursor);
  return true;
}

// Include children, background tasks, held inputs and passive writes.
async function settled(storage: Storage) {
  return await everyPage(cursor => storage.scanTasks({}, 250, cursor, context),
    task => task.state.status === "terminal") &&
    await everyPage(cursor => storage.scanSubmissions({}, 250, cursor, context),
      item => item.status === "done" || item.status === "unanswered");
}

async function savedDoc<T extends JsonObject>(storage: Storage, token: SessionDocToken<T>) {
  const { kind, version } = token.definition;
  const record = await storage.findDocument({ kind, scope: { kind: "session" } }, "current", context);
  if (!record) return;
  const doc = await storage.document(record.id, "current", context);
  if (doc?.version !== version) throw Object.assign(new Error("Cannot verify the saved store version."), { status: 409 });
  return doc.value as T;
}

// Only a calendar parked at its next deadline, never a program or an admission in progress.
function sleepingCalendar({ record, state }: TaskInspection) {
  if (record.kind !== "dispatch.calendar-schedule" || record.version !== 1 ||
      record.conversationId !== ROOT_CONVERSATION_ID || record.owner !== undefined || !record.background || record.abandonOnRestart ||
      state.kind !== "sleeping" || record.state.status !== "sleeping" || record.state.signals?.length) return false;
  const checkpoint = record.state.checkpoint;
  return checkpoint !== null && typeof checkpoint === "object" && !Array.isArray(checkpoint) &&
    checkpoint.phase === "wait" && Number.isSafeInteger(state.until) && checkpoint.at === state.until;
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

  async function openStorage(agent: runner.LoadedAgent, chat?: string, requireSaved = false) {
    const chatNum = chat === undefined ? undefined : parseChatId(chat, agent.id).number;
    const storage = await RemoteStorage.open(request => storageCall(agent.id, request, chatNum));
    try {
      const saved = await savedDoc(storage, native.RunnerDoc);
      const extensions = [
        "dispatch.schedules", "dispatch.definition-resources",
        ...(agent.messages?.length ? [`dispatch.instance-messages.${agent.id}`] : []),
      ];
      if ((requireSaved && !saved?.fingerprint) || (saved?.fingerprint &&
          (saved.fingerprint !== agent.fingerprint || saved.execution !== "live" ||
           saved.cwd !== config.host.cwd || saved.artifactVersion !== 1 ||
           saved.hostExtensions?.some(name => !extensions.includes(name))))) {
        throw Object.assign(new Error(
          "Saved native definition/host differs. Use the original release and host bindings; no migration was applied.",
        ), { status: 409 });
      }
      return storage;
    } catch (error) {
      await storage.close().catch(() => {});
      throw error;
    }
  }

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
          storage: openStorage,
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

  // Opening a Harness can recover interrupted tasks. Claim only storage and
  // keep both reservations through the index commit. A resident chat already
  // owns its session, so its mark stays with Runner until idle close.
  let retiring: Promise<boolean> | undefined;
  async function retireSettled(base: runner.AgentHost, agent: runner.LoadedAgent, chat: runner.Chat) {
    const storage = await openStorage(agent, chat.id, true);
    try {
      const root = await storage.conversation(ROOT_CONVERSATION_ID, context);
      const identity = await savedDoc(storage, native.ChatIdentity);
      if (root?.id !== ROOT_CONVERSATION_ID || root.owner !== undefined || root.parent !== undefined ||
          identity?.id !== chat.id || !chat.source || identity.source !== chat.source ||
          identity.ownerUserId !== chat.ownerUserId || identity.visibility !== chat.visibility ||
          !isDeepStrictEqual(identity.origin, chat.origin) || !await settled(storage)) return false;
      return await base.harness.commit(async tx => {
        const index = await tx.doc(native.Chats);
        if (stopped || index.layout !== 2 || index.initializing !== undefined || index.open?.[chat.id] !== true ||
            !isDeepStrictEqual(index.byId[chat.id], chat)) return false;
        const { [chat.id]: _settled, ...open } = index.open;
        index.open = open;
        return true;
      }, context);
    } finally {
      await storage.close();
    }
  }

  /** Send can start the whole service. Neither Send nor creation gets Stop's exceptions. */
  async function admitCreateOrSend(owner: runner.ChatService, selectedChatId?: string) {
    if (selectedChatId) parseChatId(selectedChatId);
    const blocked = Object.assign(new Error(
      "Another chat, pending input or agent task (including a calendar timer) blocks this action. Reconcile with the original owner.",
    ), { status: 409 });
    for (const agent of owner.agents) {
      const base = owner.host(agent.id);
      const { scheduling } = await base.harness.inspect(context);
      if (stopped || scheduling === "closing") throw blocked;
      if (scheduling !== "paused") continue;
      if (!await settled(base.storage)) throw blocked;
      const index = await base.harness.snapshot(native.Chats, context);
      for (const [id, mark] of Object.entries(index?.open ?? {})) {
        const chat = index?.byId[id];
        if (stopped || index?.layout !== 2 || index.initializing !== undefined || mark !== true ||
            chat?.id !== id || chat.agent !== agent.id || chat.conversationId !== ROOT_CONVERSATION_ID) throw blocked;
        if (id === selectedChatId) continue;
        retiring = retireSettled(base, agent, chat).catch(() => false);
        const retired = await retiring;
        retiring = undefined;
        if (!retired) throw blocked;
      }
    }
    if (stopped) throw blocked;
  }

  async function stopChat(owner: runner.ChatService, id: string) {
    const { agent } = parseChatId(id);
    const base = owner.host(agent).harness;
    const index = await base.snapshot(native.Chats, context);
    const indexedRoot = (key: string) => {
      const chat = index?.byId[key];
      return key.startsWith(`${agent}:`) && chatNumber(key.slice(agent.length + 1)) &&
        chat?.id === key && chat.agent === agent && chat.conversationId === ROOT_CONVERSATION_ID;
    };
    const state = await base.inspect(context);
    if (stopped || state.scheduling === "closing" || index?.layout !== 2 || !indexedRoot(id))
      throw Object.assign(new Error("Cannot verify the selected chat. Check the original owner."), { status: 409 });
    if (state.scheduling === "paused") {
      if (Object.entries(index.open ?? {}).some(([key, mark]) => mark !== true || !indexedRoot(key)))
        throw Object.assign(new Error("Cannot verify a chat reopen mark. Check the original owner."), { status: 409 });
      if (state.submissions.length || !state.tasks.every(sleepingCalendar))
        throw Object.assign(new Error("Pending input or unfinished agent work blocks Stop. Check the original owner."), { status: 409 });
    }

    // Layout 2 keeps each indexed root in its own store. Only that store's
    // abort can enable scheduling here. Never restore siblings or start the base.
    await owner.stop(id);
  }

  // Mutations serialize only at admission to this native work scope, never a
  // principal-wide execution queue; Pi owns concurrent conversations/tasks.
  let mutation = Promise.resolve();
  async function execute(value: any) {
    try {
      let result;
      if (value.method === "observeOpen") {
        if (stopped || opening || typeof native.ChatService.prototype.observeOpen !== "function")
          throw new Error("Worker state unconfirmed.");
        // Never use snapshot/resolve for a poll, even after a cold Stop.
        const [id] = value.args;
        if (id !== undefined) result = service ? await service.observeOpen(id) : false;
        else {
          const stores = await service?.stores() ?? [];
          result = await Promise.all(stores.map(async ({ agent, chat, host }) => {
            const { scheduling, tasks } = await host.harness.inspect(context);
            const running = tasks.filter(task => task.state.kind === "running").map(task => task.record.id);
            return { agent, chat, scheduling, running };
          }));
        }
      } else {
        const methods = ["create", "submit", "stop", "artifact"];
        if (!methods.includes(value.method) || !Array.isArray(value.args))
          throw new Error("Invalid worker command.");
        // Older Backends can submit from a stale/read-only frame. Reject before own().
        if (stopped || ((value.method === "submit" || value.method === "stop") && value.observed !== true))
          throw Object.assign(new Error("Check the original worker and Backend release before recovery."), { status: 409 });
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
        } else if (value.method === "stop") {
          await stopChat(owner, value.args[0]);
        } else {
          await admitCreateOrSend(owner, value.method === "create" ? undefined : String(value.args[0]));
          if (value.method === "submit") {
            const files = value.args[5] ?? [];
            runner.prepareContent(value.args[1], files);
            if (files.some((file: runner.AttachmentFile) => file.mimeType.startsWith("image/"))) {
              const definition = owner.agents.find(agent => agent.id === value.args[0].split(":")[0])!;
              if (!models?.getModel(definition.model.provider, definition.model.id)?.input.includes("image"))
                throw Object.assign(new Error("This authored model does not accept images. Remove the image or choose an image-capable agent."), { status: 409 });
            }
            await owner.resolve(value.args[0]);
            await owner.start();
          }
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
        if (value.method === "observeOpen") void execute(value);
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
      // The temporary storage session isn't part of ChatService.close().
      if (retiring) await retiring;
      // Close native hosts while the WebSocket is still open so Central evicts
      // Postgres stores and releases advisory locks immediately.
      try { await service?.close(); } finally {
        socket?.close();
        await connection?.close();
      }
    },
  };
}
