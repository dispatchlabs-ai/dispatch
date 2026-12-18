import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type Storage } from "@earendil-works/pi-durable";
import { readDocument } from "@dispatch/backend/central";
import { chatStoreId, PostgresStorage, type PostgresConnectionOptions } from "@dispatch/postgres";
import type { Chat } from "@dispatch/runner";
import type { CloudHttpCommand } from "./cloud-protocol.js";
import type { CloudHttpChatRecord } from "./cloud-store.js";

export class CommandApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function conflict(message: string): never {
  throw new CommandApiError(409, message);
}

// The agent index may commit before the chat store opens. Only a new, explicitly
// reserved route can finish either step, and never over admitted native work.
async function requireUnused(storage: Storage) {
  const conversations = await storage.scanConversations({}, 2, undefined, context);
  if (conversations.items.some(c => c.id !== ROOT_CONVERSATION_ID) ||
      (await storage.scanSubmissions({}, 1, undefined, context)).items.length ||
      (await storage.scanTasks({}, 1, undefined, context)).items.length ||
      (conversations.items.length &&
       (await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 1, undefined, context)).items.length)) {
    conflict("HTTP creation found existing native work. Reconcile the original conversation.");
  }
}

type Send = Extract<CloudHttpCommand, { method: "send" }>;

// A known request must not activate a worker, rename a chat or resume tools.
// Pi deduplicates on ID alone; compare the original entry where one exists.
async function replayReceipt(db: Storage, namespace: string, send: Send) {
  const receipt = await db.submissionByRequest(ROOT_CONVERSATION_ID, send.requestId, context);
  if (!receipt) return;
  if (receipt.type !== "input") conflict("Request ID already identifies a different operation.");
  if (receipt.entry !== undefined) {
    const entry = (await db.entry(ROOT_CONVERSATION_ID, receipt.entry, context))?.entry;
    const message = entry?.model?.[0];
    const data = entry?.data;
    if (entry?.kind !== `${namespace}.message` || message?.role !== "user" || message.content !== send.text ||
        !data || typeof data !== "object" || !("source" in data) || data.source !== (send.source ?? "cli")) {
      conflict("Request ID does not match the original message.");
    }
  }
  return { submissionId: receipt.id };
}

interface ChatIndex {
  initializing?: string;
  layout?: number;
  keys: Record<string, string>;
  byId: Record<string, Chat>;
  open?: Record<string, boolean>;
  next?: number;
}

/** Read without opening a Runner, which could otherwise initialize a missing store or resume work. */
export async function nativeHttpChat(
  options: PostgresConnectionOptions, namespace: string, record: CloudHttpChatRecord, send?: Send,
) {
  const base = `${record.storePrefix}:${record.agentId}`;
  const id = `${record.agentId}:1`;
  const storeId = chatStoreId(base, "1");
  const creating = record.creatingNamespace !== undefined;
  if (creating && (record.creatingNamespace !== namespace || record.active || record.needsCancel || record.innerChatId ||
      (record.activeWorkerId === null) !== (record.activeTaskId === null))) {
    conflict("HTTP conversation reservation does not match this host.");
  }
  const stores = await PostgresStorage.listStores(options, record.storePrefix);
  if (stores.some(store => store !== base && store !== storeId)) conflict("Unexpected HTTP conversation stores.");
  if (creating) {
    if (!stores.length) return;
    if (!stores.includes(base)) conflict("Missing HTTP conversation index.");
  } else if (!stores.includes(base) || !stores.includes(storeId)) {
    conflict("Missing native HTTP conversation. Reconcile the original conversation.");
  }
  const index = await PostgresStorage.readSnapshot({ ...options, storeId: base }, async db => {
    if (creating) await requireUnused(db);
    return await readDocument(db, `${namespace}.chats`) as ChatIndex | undefined;
  });
  if (!index && creating && !stores.includes(storeId)) return;
  const chat = index?.byId?.[id];
  if (!index || index.layout !== 2 || index.keys?.[record.chatKey] !== id || !chat || chat.id !== id ||
      (index.initializing !== undefined && (!creating || index.initializing !== id || !index.open?.[id])) ||
      index.next !== 1 || Object.keys(index.byId).length !== 1 || Object.keys(index.keys).length !== 1 ||
      Object.keys(index.open ?? {}).some(key => key !== id || index.open![key] !== true) ||
      chat.agent !== record.agentId || chat.conversationId !== ROOT_CONVERSATION_ID ||
      chat.ownerUserId !== undefined || chat.visibility !== undefined || chat.participants !== undefined ||
      chat.source !== record.source || !isDeepStrictEqual(chat.origin, record.origin) ||
      typeof chat.createdAt !== "string" || !Number.isFinite(Date.parse(chat.createdAt)) ||
      (creating && chat.title !== (record.title.trim().slice(0, 120) || "New chat")) ||
      (!creating && (record.innerChatId !== id || record.createdAt !== chat.createdAt))) {
    conflict("HTTP conversation does not match its native index. Reconcile the original conversation.");
  }
  if (!stores.includes(storeId)) return;
  return PostgresStorage.readSnapshot({ ...options, storeId }, async db => {
    if (creating) await requireUnused(db);
    const identity = await readDocument(db, `${namespace}.chat`);
    if (!identity && creating) return;
    if (identity?.id !== id || identity.source !== record.source || !isDeepStrictEqual(identity.origin, record.origin) ||
        identity.ownerUserId !== undefined || identity.visibility !== undefined ||
        !await db.conversation(ROOT_CONVERSATION_ID, context)) {
      conflict("HTTP conversation does not match its native store. Reconcile the original conversation.");
    }
    // Installation of the identity precedes the final index commit. Finish
    // that commit on the reserved worker before publishing the conversation.
    if (index.initializing === id) return;
    if (!index.open?.[id]) {
      for (const status of ["placed", "queued"] as const) {
        if ((await db.scanSubmissions({ status }, 1, undefined, context)).items.length)
          conflict("Unmarked pending HTTP input. Reconcile the original conversation.");
      }
      const summary = await PostgresStorage.readBatchSummary(options, [storeId]);
      if (summary.get(storeId)?.tasks.length !== 0) conflict("Cannot verify a closed HTTP conversation.");
    }
    return { chat, replay: send && await replayReceipt(db, namespace, send) };
  });
}
