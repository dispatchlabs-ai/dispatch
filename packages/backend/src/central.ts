import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  chatNumber, chatStoreId, getPostgresArtifact, parseChatId, parseChatStoreId, PostgresStorage, PostgresStorageService, putPostgresArtifact,
} from "@dispatch/postgres";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { prepareContent, projectChatTurns, projectChatTools, type AttachmentFile, projectChatMessages, type Chat as NativeChat } from "@dispatch/runner";
import { ROOT_CONVERSATION_ID, type Storage, type Cursor, type ConversationId } from "@earendil-works/pi-durable";
import type { Chat, Snapshot, Agent } from "./contracts.js";
import { AdmissionError } from "./config.js";

export interface RunBinding {
  id: string;
  tokenFile: string;
  agents: Agent[];
}
export interface CentralConfig {
  databaseUrlFile: string;
  databaseCaFile?: string;
  workerPort: number;
  workerHost?: string;
  runs: RunBinding[];
}

export const storeId = (run: string, agent: string, chat?: string | number) =>
  chat !== undefined ? chatStoreId(`${run}:${agent}`, String(chat)) : `${run}:${agent}`;
export const chatId = (run: string, agent: string, chatNumber: string | number, childConversationId?: number) =>
  childConversationId !== undefined ? `${run}/${agent}/${chatNumber}/${childConversationId}` : `${run}/${agent}/${chatNumber}`;
const agentConversationId = (run: string, agent: string, conversationId: number) =>
  `${run}/${agent}/agent/${conversationId}`;

async function pages<T>(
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

export async function readDocument(storage: Storage, kind: string) {
  const record = await storage.findDocument(
    { kind, scope: { kind: "session" } },
    "current",
    context,
  );
  return record
    ? (await storage.document(record.id, "current", context))?.value
    : undefined;
}

type ChatsIndex = { layout?: number; byId?: Record<string, NativeChat>; keys?: Record<string, string>; open?: Record<string, boolean> };

function assertLayout2(run: string, agent: string, doc: ChatsIndex | undefined) {
  if (doc && doc.layout !== 2 && Object.keys(doc.byId ?? {}).length) {
    throw new Error(`${run}:${agent} holds chats saved by an earlier Dispatch (layout 1). Each chat now has its own store, and earlier chats are not converted.`);
  }
}

/** Central service owns storage and route authority. Workers initiate connections.
 * A disconnected worker reservation is never replaced, even after service restart. */
export async function openCentralRuntime(config: CentralConfig) {
  const options = {
    connectionString: (await readFile(config.databaseUrlFile, "utf8")).trim(),
    ...(config.databaseCaFile
      ? { ca: await readFile(config.databaseCaFile, "utf8") }
      : {}),
  };
  const bindings = new Map(config.runs.map((run) => [run.id, run]));
  if (
    bindings.size !== config.runs.length ||
    config.runs.some((run) => !/^[a-z][a-z0-9-]*$/.test(run.id))
  )
    throw new Error("Unique run bindings required.");
  const sessions = new Map<string, WebSocket>();
  const calls = new Map<
    string,
    {
      resolve(value: any): void;
      reject(error: Error): void;
      run: string;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const secrets = new Map(
    await Promise.all(
      config.runs.map(
        async (run) =>
          [run.id, (await readFile(run.tokenFile, "utf8")).trim()] as const,
      ),
    ),
  );
  if ([...secrets.values()].some((token) => token.length < 32))
    throw new Error("Worker tokens must be at least 32 characters.");
  const authorizeStore = (id: string) => {
    const match = /^([a-z][a-z0-9-]*):([A-Za-z0-9._-]+)(?::chat:([1-9][0-9]{0,15}))?$/.exec(id);
    if (!match) return false;
    const [, run, agent] = match;
    return !!bindings.get(run)?.agents.some((candidate) => candidate.id === agent);
  };
  const storage = new PostgresStorageService(options, authorizeStore);
  const server = createServer((req, res) =>
    res
      .writeHead(req.method === "GET" && req.url === "/health" ? 200 : 404)
      .end(),
  );
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 0 });
  server.on("upgrade", (request, socket, head) => {
    let run: string;
    try {
      run =
        new URL(request.url ?? "/", "http://local").searchParams.get("run") ??
        "";
    } catch {
      socket.destroy();
      return;
    }
    const token = Buffer.from(
      request.headers.authorization?.replace(/^Bearer /, "") ?? "",
    );
    const expected = Buffer.from(secrets.get(run) ?? "");
    if (
      request.url?.split("?")[0] !== "/workers" ||
      !expected.length ||
      token.length !== expected.length ||
      !timingSafeEqual(token, expected) ||
      sessions.has(run)
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      sessions.set(run, ws);
      ws.on("message", async (bytes) => {
        let value: any;
        try {
          value = JSON.parse(String(bytes));
          if (value.type === "storage") {
            if (
              !bindings
                .get(run)!
                .agents.some((agent) => agent.id === value.agent)
            )
              throw new Error("Agent not bound.");
            if (value.chat !== undefined && !chatNumber(value.chat))
              throw new Error("Invalid chat store identifier.");
            const reply = await storage.request(
              storeId(run, value.agent, value.chat),
              value.request,
            );
            if (ws.readyState === WebSocket.OPEN)
              ws.send(
                JSON.stringify({ type: "storage-reply", id: value.id, reply }),
              );
          } else if (value.type === "artifact-put") {
            if (!bindings.get(run)!.agents.some((agent) => agent.id === value.agent))
              throw new Error("Agent not bound.");
            if (value.chat !== undefined && !chatNumber(value.chat))
              throw new Error("Invalid chat store identifier.");
            if (!Number.isSafeInteger(value.conversationId) || value.conversationId < 1 || !value.artifact || typeof value.bytes !== "string")
              throw new Error("Invalid artifact upload.");
            await putPostgresArtifact(
              options,
              storeId(run, value.agent, value.chat),
              value.conversationId,
              value.artifact,
              Buffer.from(value.bytes, "base64"),
            );
            if (ws.readyState === WebSocket.OPEN)
              ws.send(JSON.stringify({ type: "artifact-reply", id: value.id, ok: true }));
          } else if (value.type === "artifact-get") {
            if (!bindings.get(run)!.agents.some((agent) => agent.id === value.agent))
              throw new Error("Agent not bound.");
            if (value.chat !== undefined && !chatNumber(value.chat))
              throw new Error("Invalid chat store identifier.");
            const found = await getPostgresArtifact(
              options,
              storeId(run, value.agent, value.chat),
              value.conversationId,
              value.artifactId,
            );
            if (ws.readyState === WebSocket.OPEN)
              ws.send(JSON.stringify({
                type: "artifact-reply", id: value.id, ok: !!found,
                ...(found ? { artifact: found.artifact, bytes: Buffer.from(found.bytes).toString("base64") } : { error: "Artifact not found." }),
              }));
          } else if (value.type === "result") {
            const call = calls.get(value.id);
            if (!call || call.run !== run) return;
            calls.delete(value.id);
            clearTimeout(call.timer);
            if (value.error)
              call.reject(
                value.status === 409
                  ? new AdmissionError(value.error)
                  : new Error(value.error),
              );
            else call.resolve(value.result);
          }
        } catch (error) {
          if (ws.readyState === WebSocket.OPEN && value?.type === "storage")
            ws.send(
              JSON.stringify({
                type: "storage-reply",
                id: value?.id,
                reply: { status: "fatal", error: "Storage request rejected." },
              }),
            );
          else if (ws.readyState === WebSocket.OPEN && (value?.type === "artifact-put" || value?.type === "artifact-get"))
            ws.send(
              JSON.stringify({
                type: "artifact-reply",
                id: value?.id,
                ok: false,
                error: error instanceof Error ? error.message : "Artifact request rejected.",
              }),
            );
        }
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        sessions.delete(run);
        for (const [id, call] of calls)
          if (call.run === run) {
            calls.delete(id);
            clearTimeout(call.timer);
            call.reject(
              new Error(
                "Worker disconnected; delivery is uncertain. Preserve request identity.",
              ),
            );
          }
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.workerPort, config.workerHost ?? "127.0.0.1", resolve);
  });
  const command = (run: string, method: string, args: unknown[]) =>
    new Promise<any>((resolve, reject) => {
      const ws = sessions.get(run);
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(
          new AdmissionError(
            "Bound worker is offline. Reconnect its original native owner; do not replace it.",
          ),
        );
        return;
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        calls.delete(id);
        reject(
          new Error(
            "Worker response timed out; delivery uncertain. Retain request identity.",
          ),
        );
      }, 60000);
      calls.set(id, { resolve, reject, run, timer });
      ws.send(JSON.stringify({ type: "command", id, method, args }));
    });
  const readStore = <T>(
    targetStoreId: string,
    action: (storage: Storage) => Promise<T>,
  ) =>
    PostgresStorage.readSnapshot(
      { ...options, storeId: targetStoreId },
      action,
    );
  const namespace = "dispatch";
  const absentStore = (error: unknown) => error instanceof Error && (
    error.message === "PostgreSQL history store is unavailable." ||
    ["42P01", "3F000"].includes((error as { code?: string }).code ?? "")
  );

  async function list(): Promise<Chat[]> {
    const result: Chat[] = [];
    for (const run of config.runs)
      for (const agent of run.agents) {
        const baseStore = storeId(run.id, agent.id);
        // Missing stores are empty only before first explicit create. All other read errors surface.
        try {
          const online = sessions.get(run.id)?.readyState === WebSocket.OPEN;
          await readStore(baseStore, async (db) => {
            const doc = (await readDocument(db, `${namespace}.chats`)) as ChatsIndex | undefined;
            assertLayout2(run.id, agent.id, doc);
            const chatsByNum = new Map<string, NativeChat>();
            for (const saved of Object.values(doc?.byId ?? {})) {
              const { number } = parseChatId(saved.id, agent.id);
              chatsByNum.set(number, saved);
              result.push({
                id: chatId(run.id, agent.id, number),
                agent: agent.id,
                conversationId: Number(ROOT_CONVERSATION_ID),
                title: saved.title,
                source: saved.source,
                transport: saved.source,
                createdAt: saved.createdAt,
                sourceLabel: run.id,
                session: run.id,
                addressable: online,
              });
            }
            // Internal/scheduled conversations in the agent's own store (excluding control root 1).
            const internal = await pages((cursor) =>
              db.scanConversations({}, 250, cursor, context),
            );
            for (const conversation of internal) {
              if (conversation.id === Number(ROOT_CONVERSATION_ID)) continue;
              result.push({
                id: agentConversationId(run.id, agent.id, conversation.id),
                agent: agent.id,
                conversationId: conversation.id,
                title: `Native conversation ${conversation.id}`,
                source: "native",
                createdAt: "",
                sourceLabel: run.id,
                session: run.id,
                addressable: false,
                ...(conversation.owner && conversation.owner.conversationId !== Number(ROOT_CONVERSATION_ID)
                  ? { parentId: agentConversationId(run.id, agent.id, conversation.owner.conversationId) }
                  : {}),
              });
            }
            // Private child conversations across per-chat stores in a single indexed query.
            if (chatsByNum.size) {
              const children = await PostgresStorage.listChildConversations(options, baseStore);
              for (const { storeId: childStore, conversation } of children) {
                const { chat: chatNum } = parseChatStoreId(childStore);
                if (!chatNum || !chatsByNum.has(chatNum)) continue;
                const parentConversationId = conversation.owner?.conversationId;
                const parentId = parentConversationId === Number(ROOT_CONVERSATION_ID) || parentConversationId === undefined
                  ? chatId(run.id, agent.id, chatNum)
                  : chatId(run.id, agent.id, chatNum, parentConversationId);
                result.push({
                  id: chatId(run.id, agent.id, chatNum, conversation.id),
                  agent: agent.id,
                  conversationId: conversation.id,
                  title: `Native conversation ${conversation.id}`,
                  source: "native",
                  createdAt: chatsByNum.get(chatNum)?.createdAt ?? "",
                  sourceLabel: run.id,
                  session: run.id,
                  addressable: false,
                  parentId,
                });
              }
            }
          });
        } catch (error) {
          if (!absentStore(error))
            throw error;
        }
      }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function selection(id: string) {
    const parts = id.split("/");
    if (parts.length < 3 || parts.length > 4) throw new AdmissionError("Unknown bound conversation.");
    const [run, agent, third, fourth] = parts;
    if (!bindings.get(run)?.agents.some((a) => a.id === agent)) {
      throw new AdmissionError("Unknown bound conversation.");
    }
    if (third === "agent") {
      const conversation = Number(fourth);
      if (parts.length !== 4 || String(conversation) !== fourth || !Number.isSafeInteger(conversation) || conversation < 2) {
        throw new AdmissionError("Unknown bound conversation.");
      }
      return {
        run, agent,
        store: storeId(run, agent),
        agentStore: storeId(run, agent),
        conversation,
        isRootChat: false as const,
        chatNumber: undefined as string | undefined,
        native: undefined as string | undefined,
      };
    }
    if (!chatNumber(third)) throw new AdmissionError("Unknown bound conversation.");
    if (fourth === undefined) {
      return {
        run, agent,
        store: storeId(run, agent, third),
        agentStore: storeId(run, agent),
        conversation: Number(ROOT_CONVERSATION_ID),
        isRootChat: true as const,
        chatNumber: third,
        native: `${agent}:${third}`,
      };
    }
    const conversation = Number(fourth);
    if (String(conversation) !== fourth || !Number.isSafeInteger(conversation) || conversation < 2) {
      throw new AdmissionError("Unknown bound conversation.");
    }
    return {
      run, agent,
      store: storeId(run, agent, third),
      agentStore: storeId(run, agent),
      conversation,
      isRootChat: false as const,
      chatNumber: third,
      native: `${agent}:${third}`,
    };
  }

  async function snapshot(id: string): Promise<Snapshot> {
    const item = selection(id);
    // Live snapshots are safe only for already-open root chats on a connected worker.
    const ws = sessions.get(item.run);
    if (item.isRootChat && ws && item.native) {
      const live = await command(item.run, "observe", [item.native]);
      if (live)
        return {
          ...live,
          chat: { ...live.chat, id, transport: live.chat.source, sourceLabel: item.run, session: item.run, addressable: true },
        };
    }
    let saved: NativeChat | undefined;
    if (item.native) {
      saved = await readStore(item.agentStore, async (db) => {
        const index = (await readDocument(db, `${namespace}.chats`)) as ChatsIndex | undefined;
        assertLayout2(item.run, item.agent, index);
        return index?.byId?.[item.native!];
      }).catch((error) => { if (absentStore(error)) return undefined; throw error; });
    }
    return readStore(item.store, async (db) => {
      const conversation = await db.conversation(item.conversation as ConversationId, context);
      if (!conversation) throw new AdmissionError("Conversation not found.");
      const access: Pick<Snapshot, "readOnly" | "readOnlyReason"> = conversation.owner
        ? { readOnly: "worker", readOnlyReason: "Worker conversation run by a task. Steer its parent." }
        : !item.isRootChat || !saved
          ? { readOnly: "internal", readOnlyReason: "Internal service conversation." }
          : sessions.get(item.run)?.readyState !== WebSocket.OPEN
            ? { readOnly: "unavailable", readOnlyReason: "Bound worker is offline. Reconnect its original native owner; saved history remains available." }
            : {};
      const parentId = conversation.owner && item.chatNumber
        ? (conversation.owner.conversationId === Number(ROOT_CONVERSATION_ID)
          ? chatId(item.run, item.agent, item.chatNumber)
          : chatId(item.run, item.agent, item.chatNumber, conversation.owner.conversationId))
        : conversation.owner && conversation.owner.conversationId !== Number(ROOT_CONVERSATION_ID)
          ? agentConversationId(item.run, item.agent, conversation.owner.conversationId)
          : undefined;
      const chat: Chat = {
        id,
        agent: item.agent,
        conversationId: item.conversation,
        title: (item.isRootChat ? saved?.title : undefined) ?? `Native conversation ${item.conversation}`,
        addressable: !access.readOnly,
        source: (item.isRootChat ? saved?.source : undefined) ?? "native",
        ...(item.isRootChat && saved?.source ? { transport: saved.source } : {}),
        createdAt: saved?.createdAt ?? "",
        sourceLabel: item.run,
        session: item.run,
        ...(parentId ? { parentId } : {}),
      };
      const entries = await pages((cursor) =>
        db.scanEntries(
          { conversationId: item.conversation as any, order: "ascending" },
          250,
          cursor,
          context,
        ),
      );
      const messages = projectChatMessages(namespace, entries);
      return {
        chat,
        messages,
        turns: projectChatTurns(await pages(cursor => db.scanSubmissions({ conversationId: item.conversation as ConversationId }, 250, cursor, context))),
        toolCalls: projectChatTools(entries, undefined, await pages(cursor => db.scanTasks({ conversationId: item.conversation as ConversationId, kind: "pi.tool" }, 250, cursor, context))),
        running: false,
        queued: 0,
        partial: "",
        tools: [],
        error: null,
        demo: false,
        background: false,
        observation: "Saved native history",
        ...access,
      } as Snapshot;
    });
  }

  const service = {
    agents: [
      ...new Map(
        config.runs
          .flatMap((run) => run.agents)
          .map((agent) => [agent.id, agent]),
      ).values(),
    ],
    sources: async () =>
      config.runs.map((run) => ({
        id: run.id,
        label: run.id,
        issues: sessions.has(run.id)
          ? []
          : ["Worker offline; saved history remains available."],
      })),
    list,
    async has(id: string) {
      let item;
      try { item = selection(id); } catch (error) { if (error instanceof AdmissionError) return false; throw error; }
      try { return await readStore(item.store, async db => !!await db.conversation(item.conversation as ConversationId, context)); }
      catch (error) { if (absentStore(error)) return false; throw error; }
    },
    async create(
      agent: string,
      source: NativeChat["source"],
      key: string,
      sourceId?: string,
    ) {
      const run = sourceId
        ? bindings.get(sourceId)
        : config.runs.find((run) => run.agents.some((a) => a.id === agent));
      if (!run?.agents.some((a) => a.id === agent))
        throw new AdmissionError("Agent not bound to run.");
      const chat = await command(run.id, "create", [agent, source, key]);
      const { number } = parseChatId(chat.id, agent);
      return {
        ...chat,
        id: chatId(run.id, agent, number),
        sourceLabel: run.id,
        session: run.id,
      };
    },
    async submit(
      id: string,
      text: string,
      requestId: string,
      _mode: "steer",
      source: NativeChat["source"],
      files: AttachmentFile[] = [],
    ) {
      prepareContent(text, files);
      const item = selection(id);
      if (!item.isRootChat || !item.native) throw new AdmissionError("Only top-level chats accept messages.");
      return command(item.run, "submit", [
        item.native,
        text,
        requestId,
        "steer",
        source,
        files,
      ]);
    },
    async stop(id: string) {
      const item = selection(id);
      if (!item.isRootChat || !item.native) throw new AdmissionError("Only top-level chats can be stopped.");
      await command(item.run, "stop", [item.native]);
    },
    async artifact(id: string, artifactId: string) {
      const item = selection(id);
      const stored = await getPostgresArtifact(options, item.store, item.conversation, artifactId);
      if (stored) return { ...stored.artifact, bytes: Buffer.from(stored.bytes) };
      if (!item.native) throw new AdmissionError("Artifact not found.");
      const result = await command(item.run, "artifact", [
        item.native,
        artifactId,
      ]);
      return { ...result, bytes: Buffer.from(result.bytes, "base64") };
    },
  };

  return {
    summary: async () => {
      const chats = await list();
      const observed: Chat[] = [];
      const storeIds = new Set<string>();
      const chatToStore = new Map<string, string>();
      for (const chat of chats) {
        try {
          const item = selection(chat.id);
          storeIds.add(item.store);
          chatToStore.set(chat.id, item.store);
        } catch { /* ignored */ }
      }
      let summaryByStore: Awaited<ReturnType<typeof PostgresStorage.readBatchSummary>> | undefined;
      try {
        summaryByStore = await PostgresStorage.readBatchSummary(options, [...storeIds]);
      } catch {
        summaryByStore = undefined;
      }
      for (const chat of chats) {
        const targetStore = chatToStore.get(chat.id);
        const state = targetStore ? summaryByStore?.get(targetStore) : undefined;
        if (!state) {
          observed.push({ ...chat, activity: "unavailable" as const });
          continue;
        }
        const active = state.tasks.filter(task => task.conversationId === chat.conversationId && task.state.status !== "terminal");
        const last = state.submissions.find(item => item.conversationId === chat.conversationId);
        const activity = active.length && !sessions.has(chat.session ?? "")
          ? "unavailable"
          : active.some(task => ["running", "pending"].includes(task.state.status))
            ? "working"
            : active.length
              ? "waiting"
              : last?.status === "unanswered"
                ? "unanswered"
                : "idle";
        observed.push({ ...chat, activity });
      }
      return { agents: service.agents, chats: observed, sources: await service.sources() };
    },
    service,
    presentation: {
      snapshot,
      async watch(id: string, listener: (value: Snapshot) => Promise<void>) {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        let finish!: () => void;
        const closed = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const tick = async () => {
          try {
            if (!stopped) await listener(await snapshot(id));
          } catch {
            stopped = true;
            finish();
          }
          if (!stopped) timer = setTimeout(() => void tick(), 500);
        };
        await listener(await snapshot(id));
        timer = setTimeout(() => void tick(), 500);
        return {
          closed,
          stop: async () => {
            stopped = true;
            clearTimeout(timer);
            finish();
          },
        };
      },
    },
    stateRoot: "central PostgreSQL",
    close: async () => {
      for (const ws of sessions.values()) ws.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await storage.close();
    },
  };
}
