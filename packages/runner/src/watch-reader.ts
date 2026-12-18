import { ROOT_CONVERSATION_ID, type EntryRecord, type TaskRecord } from "@earendil-works/pi-durable";
import { verifySqliteChat } from "./store-status.js";
import { projectChatMessages, type Chat } from "./chat.js";
import { projectChatTurns } from "./chat-turns.js";
import type { SubmissionRecord } from "@earendil-works/pi-durable";
import { projectChatTools } from "./chat-tools.js";
import { execFile } from "node:child_process";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { decodeIndexedColumn, encodeIndexedColumn, openSqliteSnapshot, readSqliteDocument } from "./records.js";
import { promisify } from "node:util";
import type {
  WatchActivity, WatchCatalog, WatchCatalogConversation, WatchConversation, WatchCursor, WatchOptions, WatchPage,
  WatchRun, WatchSnapshot, WatchStore,
} from "./watch-types.js";

export type * from "./watch-types.js";
type Data = Record<string, any>;
type Row = Record<string, unknown>;
const exec = promisify(execFile);
const root = Number(ROOT_CONVERSATION_ID);
// A chat's ID names its own conversation. Any other conversation is `<store>/<number>`, where the store is an
// agent's own or a chat's.
const storeName = (store: WatchStore) => store.chat ?? store.agent;
const conversationKey = (store: WatchStore, id: number) => store.chat && id === root ? store.chat : `${storeName(store)}/${id}`;
function locate(run: WatchRun, key: string) {
  const chat = run.stores.find(store => store.chat === key);
  if (chat) return { store: chat, conversationId: root };
  const split = key.lastIndexOf("/"), id = Number(key.slice(split + 1));
  const store = run.stores.find(item => storeName(item) === key.slice(0, split));
  return store && split > 0 && Number.isSafeInteger(id) && id >= 1 && String(id) === key.slice(split + 1) ? { store, conversationId: id } : undefined;
}
const pageSize = 100;
const keyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
export const isWatchSessionKey = (value: string): boolean =>
  value === "." || value.split("/").every(part => keyPattern.test(part));
const secretKey = /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|passwd|secret|authorization|cookie|private[-_]?key|connectionString|thoughtSignature|thinkingSignature|encryptedContent)$/i;

/** Redact known credential fields without exposing provider state or reasoning. */
function redact(value: unknown): any {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      secretKey.test(key) ? "[redacted]" : key === "data" && (value as Data).type === "image"
        ? "[image omitted]" : redact(item)]));
  if (typeof value !== "string") return value;
  return value
    .replace(/\b(?:sk-(?:proj-)?[\w-]{16,}|AKIA[A-Z0-9]{16})\b/g, "[redacted]")
    .replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g, "[private key redacted]")
    .replace(/(Bearer\s+)[\w.+/=-]+/gi, "$1[redacted]")
    .replace(/((?:postgres(?:ql)?|https?):\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/((?:[?&]|\b)(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|passwd|secret|authorization|private[-_]?key)["']?\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s&;,]+)/gi, "$1[redacted]");
}
const errorText = (error: unknown) => redact(error instanceof Error ? error.message : String(error)) as string;
const parse = (value: unknown): Data => JSON.parse(String(value));
const timestamp = (value: unknown): number | undefined => {
  const result = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(result) ? result : undefined;
};
function text(content: unknown): string {
  if (typeof content === "string") return redact(content);
  if (!Array.isArray(content)) return "";
  return content.flatMap(part => typeof part === "string" ? [redact(part)]
    : part?.type === "text" && typeof part.text === "string" ? [redact(part.text)]
      : part?.type === "image" ? ["[retained image]"] : []).join("\n");
}
function messages(record: Data): Data[] {
  return Array.isArray(record.model) ? record.model.filter((item: unknown) => item && typeof item === "object") : [];
}
function number(value: unknown): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error("Stored identifier is outside the supported range.");
  return result;
}
async function ownedPath(path: string, directory: boolean): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)
    || (process.getuid && info.uid !== process.getuid()))
    throw new Error("Watch reads only user-owned regular session files and directories, without symlinks.");
}
async function withStore<T>(path: string, read: (db: DatabaseSync) => T): Promise<T> {
  await ownedPath(dirname(dirname(path)), true);
  await ownedPath(dirname(path), true);
  await ownedPath(path, false);
  // Retained selections must not follow an ancestor redirected after discovery.
  if (await realpath(path) !== path) throw new Error("Session path was redirected; rediscover the configured installation.");
  const db = openSqliteSnapshot(path);
  try {
    return read(db);
  } finally { db.close(); }
}

/** Read one exact admission without opening an execution owner for an idle chat. */
export async function readScheduledSubmission(stateRoot: string, chat: string, submissionId: number, namespace = "dispatch", indexed?: Chat) {
  const match = /^([a-z][a-z0-9-]*):([1-9][0-9]*)$/.exec(chat);
  if (!match) return;
  const expected = indexed ?? await withStore(join(stateRoot, match[1], "session.sqlite"), db => chats(db, namespace).get(chat) as Chat | undefined);
  if (!expected || expected.id !== chat) return;
  return withStore(join(stateRoot, match[1], "chats", match[2], "session.sqlite"), db => {
    verifySqliteChat(db, namespace, expected);
    const row = db.prepare("SELECT record FROM submissions WHERE conversation_id=? AND id=?").get(root, submissionId);
    return row ? parse(row.record) as SubmissionRecord : undefined;
  });
}

/** Read the latest committed request without opening a writer or loading its transcript. */
function inboxState(db: DatabaseSync, id: string, ownerUserId: string) {
  const read = (kind: string, owner: number) => {
    const row = db.prepare("SELECT id FROM documents WHERE kind=? AND owner_id=? AND retired_at IS NULL")
      .get(encodeIndexedColumn(db, kind), owner);
    if (!row) return;
    const doc = readSqliteDocument(db, number(row.id));
    if (doc.version !== 1) throw new Error("Unsupported document version.");
    return doc.value as Data;
  };
  const chat = read("dispatch.chat", 0);
  if (chat?.id !== id || chat.ownerUserId !== ownerUserId || chat.visibility !== "private") return;
  // Include child work, pending deliveries, retries and queued follow-ups anywhere in the chat.
  if (db.prepare("SELECT 1 FROM tasks WHERE status <> 'terminal' LIMIT 1").get() ||
      db.prepare("SELECT 1 FROM submissions WHERE status IN ('queued','placed') LIMIT 1").get()) return;
  const latest = db.prepare("SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type') IN ('input','continue') ORDER BY id DESC LIMIT 1").get(root);
  if (!latest) return;
  const turn = parse(latest.record) as SubmissionRecord;
  if (turn.status === "unanswered") return "unanswered";
  if (turn.status !== "done" || turn.answer === undefined) return;
  const request = read("dispatch.request-completion", root);
  if (!request?.inputs?.split(",").includes(String(turn.id))) return;
  if (request.status === "needs_input" || request.needsInput || Object.keys(request.waiting ?? {}).length) {
    const questions = [request, ...Object.values(request.waiting ?? {}) as Data[]].flatMap(item =>
      item.status === "needs_input" && typeof item.question === "string" && item.question.trim()
        ? [{ id: String(item.id ?? item.inputs), text: item.question.trim(), at: timestamp(item.questionAt) }] : []);
    return { questions };
  }
  if (request.status !== "complete" || !Array.isArray(request.remaining) || request.remaining.length) return;
  const handoffs = read("dispatch.handoffs", root);
  if (Object.values(handoffs?.jobs ?? {}).some(job => (job as Data).status === "working")) return;
  return "archived";
}

/** A presentation cache scoped to one local installation. The store and its WAL invalidate it. */
export function createInboxDetailReader(stateRoot: string, ownerUserId: string) {
  const cache = new Map<string, { stamp: string; state: ReturnType<typeof inboxState> }>();
  const stamp = async (file: string) => {
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) throw new Error("Invalid session file.");
    return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join("/");
  };
  return async (id: string) => {
    const match = /^([A-Za-z0-9_-]+):([1-9][0-9]*)$/.exec(id);
    if (!match || !isAbsolute(stateRoot)) return;
    const path = join(stateRoot, match[1], "chats", match[2], "session.sqlite");
    try {
      const wal = await stamp(path + "-wal").catch(error => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      const revision = await stamp(path) + ":" + wal;
      const previous = cache.get(id);
      if (previous?.stamp === revision) return previous.state;
      const state = await withStore(path, db => inboxState(db, id, ownerUserId));
      cache.set(id, { stamp: revision, state });
      return state;
    } catch {
      // Unknown state stays in the inbox. Retry the observation on the next refresh.
      cache.delete(id);
      return;
    }
  };
}

export function createInboxReader(stateRoot: string, ownerUserId: string) {
  const read = createInboxDetailReader(stateRoot, ownerUserId);
  return async (id: string) => {
    const value = await read(id);
    return typeof value === "object" ? "needs_input" : value;
  };
}

/** Narrow reconstruction for the Runner chat index, never provider/live documents. */
function chats(db: DatabaseSync, namespace: string, key?: string): Map<string, Data> {
  const doc = db.prepare("SELECT id FROM documents WHERE kind=? AND scope_kind='session'")
    .get(encodeIndexedColumn(db, `${namespace}.chats`));
  if (!doc) return new Map();
  let value: Data;
  try {
    const document = readSqliteDocument(db, number(doc.id));
    if (document.version !== 1) return new Map();
    value = document.value as Data;
  } catch { return new Map(); }
  return new Map(Object.values(value?.byId ?? {}).filter((chat: any) =>
    chat && (key === undefined || value.keys?.[key] === chat.id) && typeof chat.id === "string" && chat.id.startsWith(`${chat.agent}:`))
    .map((chat: any) => [chat.id, chat]));
}
/** Chat titles and origins are listed in each agent's own store. */
async function chatIndex(run: WatchRun) {
  const index = new Map<string, Data>();
  for (const store of run.stores) if (!store.chat) {
    try { for (const [id, chat] of await withStore(store.path, db => chats(db, store.namespace))) index.set(id, chat); }
    catch { /* The catalog reports an unreadable store where it reads its conversations. */ }
  }
  return index;
}

async function validateStore(path: string, pids: number[], namespace?: string, chatOf?: string): Promise<WatchStore> {
  const agent = chatOf ?? basename(dirname(path));
  const chat = chatOf ? `${chatOf}:${basename(dirname(path))}` : undefined;
  let status: Data | undefined;
  const statusPath = join(dirname(path), "status.json");
  try {
    await ownedPath(statusPath, false);
    status = JSON.parse(await readFile(statusPath, "utf8"));
    if (status?.agent !== agent) throw new Error("Status agent identity does not match its store.");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return withStore(path, db => {
    const kinds = db.prepare("SELECT kind FROM documents WHERE scope_kind='session'").all()
      .map(row => decodeIndexedColumn(db, row.kind)).filter((kind): kind is string => typeof kind === "string");
    const namespaces = kinds.filter(kind => kind.endsWith(".runner"))
      .map(kind => kind.slice(0, -7)).filter(value => !namespace || namespace === value);
    if (namespaces.length !== 1) throw new Error("Store does not match the configured Runner namespace.");
    // Recipient hosts exist before their first chat. The Runner status supplies
    // agent identity then; only a writable handle establishes process presence.
    if (!kinds.includes(`${namespaces[0]}.chats`) && !status)
      throw new Error("Runner host has no retained agent identity.");
    const registered = [...chats(db, namespaces[0]).values()];
    if (registered.some(chat => chat.agent !== agent)) throw new Error("Stored agent identity does not match its directory.");
    if (chat) {
      const doc = db.prepare("SELECT id FROM documents WHERE kind=? AND scope_kind='session'").get(encodeIndexedColumn(db, `${namespaces[0]}.chat`));
      if (!doc || (readSqliteDocument(db, number(doc.id)).value as Data)?.id !== chat) throw new Error("Stored chat identity does not match its directory.");
    }
    return { agent, ...(chat ? { chat } : {}), path, namespace: namespaces[0], pids };
  });
}

/** Current writable handles establish process presence; unfinished tasks do not. */
export async function discoverWatchRuns(options: WatchOptions): Promise<{ runs: WatchRun[]; issues: string[] }> {
  if (!isAbsolute(options.stateRoot)) throw new Error("stateRoot must be an absolute path.");
  if (options.session !== undefined && !isWatchSessionKey(options.session)) throw new Error("Invalid session key.");
  const issues: string[] = [];
  let root: string;
  try { root = await realpath(options.stateRoot); await ownedPath(root, true); }
  catch (error) { return { runs: [], issues: [`Cannot read session directory: ${errorText(error)}`] }; }
  let output = "";
  if (process.platform === "win32") issues.push("Local process discovery is unavailable on Windows; choose a saved session explicitly.");
  else try {
    ({ stdout: output } = await exec(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
      ["-n", "-P", "-a", "-u", String(process.getuid!()), "-F", "pcfan"],
      { timeout: 15_000, maxBuffer: 32 * 1024 * 1024, signal: options.signal }));
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const failure = error as NodeJS.ErrnoException & { stdout?: string };
    if (Number(failure.code) === 1 && failure.stdout !== undefined) output = failure.stdout;
    else issues.push(`Could not inspect local processes: ${errorText(error)}`);
  }
  const owners = new Map<string, Set<number>>();
  let pid = 0, runtime = false, access = "";
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) { pid = Number(line.slice(1)); runtime = false; access = ""; }
    else if (line.startsWith("c")) runtime = /^(?:node|bun|deno|pi|dispatch|electron)(?:$|[ ._-])/i.test(line.slice(1));
    else if (line.startsWith("f")) access = "";
    else if (line.startsWith("a")) access = line.slice(1);
    else if (runtime && pid !== process.pid && line.startsWith("n/") && (access === "u" || access === "w")) {
      const path = line.slice(1), parts = relative(root, path).split(sep);
      if (parts.length < 2 || parts.at(-1) !== "session.sqlite" || !parts.slice(0, -1).every(part => keyPattern.test(part))) continue;
      const found = owners.get(path) ?? new Set<number>(); found.add(pid); owners.set(path, found);
    }
  }
  const agentDirectory = (path: string) => basename(dirname(dirname(path))) === "chats" ? dirname(dirname(dirname(path))) : dirname(path);
  const sessions = new Set([...owners.keys()].map(path => relative(root, dirname(agentDirectory(path))).split(sep).join("/") || "."));
  if (options.saved && options.session === undefined) {
    // One process census for the whole configured root, including retained runs.
    // Validate each ancestor; never follow a directory symlink into another store.
    async function walk(path: string) {
      try {
        await ownedPath(path, true);
        const children = await readdir(path, { withFileTypes: true });
        if (children.some(child => child.name === "session.sqlite")) {
          const session = relative(root, dirname(path)).split(sep).join("/") || ".";
          if (isWatchSessionKey(session)) sessions.add(session);
          return;
        }
        for (const child of children)
          if (child.isDirectory() && !child.isSymbolicLink() && keyPattern.test(child.name)) await walk(join(path, child.name));
      } catch (error) { issues.push(`Cannot read retained directory: ${errorText(error)}`); }
    }
    await walk(root);
  }
  if (options.session) { sessions.clear(); sessions.add(options.session); }
  const runs: WatchRun[] = [];
  for (const session of sessions) {
    const path = join(root, ...session.split("/")), runIssues: string[] = [], stores: WatchStore[] = [];
    try {
      let directory = root;
      for (const part of session === "." ? [] : session.split("/")) {
        directory = join(directory, part);
        await ownedPath(directory, true);
      }
      for (const child of await readdir(path, { withFileTypes: true })) {
        if (!child.isDirectory() || child.isSymbolicLink() || !keyPattern.test(child.name)) continue;
        const file = join(path, child.name, "session.sqlite");
        try { stores.push(await validateStore(file, [...owners.get(file) ?? []], options.namespace)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") runIssues.push(`${child.name}: ${errorText(error)}`);
          continue;
        }
        const chatsDirectory = join(path, child.name, "chats");
        for (const chat of await readdir(chatsDirectory, { withFileTypes: true }).catch(() => [])) {
          if (!chat.isDirectory() || chat.isSymbolicLink() || !keyPattern.test(chat.name)) continue;
          const chatFile = join(chatsDirectory, chat.name, "session.sqlite");
          try { stores.push(await validateStore(chatFile, [...owners.get(chatFile) ?? []], options.namespace, child.name)); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") runIssues.push(`${child.name}:${chat.name}: ${errorText(error)}`);
          }
        }
      }
    } catch (error) { issues.push(`${session}: ${errorText(error)}`); continue; }
    if (!stores.length) { issues.push(`${session}: No readable Runner stores.`, ...runIssues); continue; }
    const pids = [...new Set(stores.flatMap(store => store.pids))].sort((a, b) => a - b);
    if (!options.session && !options.saved && !pids.length) continue;
    runs.push({ key: path, path, session, pids, stores, observedAt: Date.now(), issues: runIssues });
  }
  runs.sort((a, b) => a.session.localeCompare(b.session));
  return { runs, issues };
}

function toolSummary(name: string, args: Data | undefined): string {
  const label = args?.title ?? args?.description ?? args?.url ?? args?.path ?? args?.id;
  if (typeof label === "string") return `${name}: ${redact(label).replace(/\s+/g, " ").slice(0, 180)}`;
  const command = args?.cmd ?? args?.command;
  if (typeof command === "string") return `${name}: ${redact(command).replace(/\s+/g, " ").slice(0, 180)}`;
  return name;
}
function projectEntries(store: WatchStore, rows: Row[]): WatchActivity[] {
  const items: WatchActivity[] = [];
  for (const row of rows) {
    const record = parse(row.record), conversationId = number(record.conversationId), entryId = number(record.id);
    let ordinal = 0;
    for (const message of messages(record)) {
      const base = { conversationKey: conversationKey(store, conversationId), entryId, sequence: number(row.commit_seq), at: timestamp(message.timestamp) };
      const id = () => `${storeName(store)}:${entryId}:${ordinal++}`;
      if (message.role === "toolResult") items.push({ ...base, id: id(), kind: "tool-result",
        title: String(message.toolName ?? "Tool result"), text: text(message.content),
        toolCallId: typeof message.toolCallId === "string" ? message.toolCallId : undefined, error: message.isError === true });
      else if (message.role === "user" || message.role === "assistant") {
        const prose = text(message.content);
        if (prose) items.push({ ...base, id: id(), kind: "message", role: message.role,
          title: message.role === "user" ? "Assignment" : "Assistant", text: prose });
        if (message.role === "assistant" && Array.isArray(message.content))
          for (const call of message.content)
            if (call?.type === "toolCall") items.push({ ...base, id: id(), kind: "tool-call",
              title: String(call.name ?? "Tool"), text: toolSummary(String(call.name ?? "Tool"), call.arguments),
              toolCallId: typeof call.id === "string" ? call.id : undefined, arguments: redact(call.arguments ?? {}) });
      }
    }
  }
  return items;
}
function attachResults(db: DatabaseSync, entries: WatchActivity[]): void {
  const calls = entries.filter(item => item.kind === "tool-call" && item.toolCallId);
  if (!calls.length) return;
  const first = calls[0], conversationId = Number(first.conversationKey.slice(first.conversationKey.lastIndexOf(":") + 1));
  // One scan per page rather than reparsing the entire conversation for every call.
  const rows = db.prepare(`SELECT m.value,e.commit_seq FROM entries e,json_each(e.record,'$.model') m
    WHERE e.conversation_id=? AND e.commit_seq>=? AND json_extract(m.value,'$.role')='toolResult'
    AND json_extract(m.value,'$.toolCallId') IN (SELECT value FROM json_each(?)) ORDER BY e.commit_seq,e.id`)
    .all(conversationId, Math.min(...calls.map(item => item.sequence)), JSON.stringify(calls.map(item => item.toolCallId)));
  const results = new Map(rows.map(row => { const result = parse(row.value); return [String(result.toolCallId), { result, sequence: number(row.commit_seq) }]; }));
  for (const item of calls) {
    const found = results.get(item.toolCallId!);
    if (found && found.sequence >= item.sequence) item.result = {
      text: text(found.result.content), error: found.result.isError === true, at: timestamp(found.result.timestamp),
    };
  }
}
const openingTitle = (entry: Data | undefined): string => {
  const opening = entry && messages(entry).find(message => message.role === "user");
  const prose = text(opening?.content);
  const lines = prose.split("\n");
  const scope = lines.find(line => /^(?:scope|categories|category)\s*:/i.test(line.trim()))
    ?? lines.find(line => /^(?:assignment|worker(?:_id)?)\s*:/i.test(line.trim()));
  const inlineScope = prose.match(/(?:^|[.!?]\s+|\n)\s*(?:scope|categories|category)[ \t]+([^:\n]{1,120}):/i)?.[1];
  return (inlineScope ?? scope ?? prose).replace(/\s+/g, " ").trim().slice(0, 180);
};

/** Lightweight retained navigation without latest activity/tool scans or providers.
 * Optional chat-index metadata may be absent/malformed; native entries remain
 * authoritative. Schema, I/O and stored agent identity validation still fail. */
export async function readWatchCatalog(run: WatchRun): Promise<WatchCatalog> {
  const conversations: WatchCatalogConversation[] = [], issues = [...run.issues];
  const registered = await chatIndex(run);
  for (const store of run.stores) try {
    conversations.push(...await withStore(store.path, db => {
      // Sort identifiers only, then fetch the winning record. Sorting full entry
      // payloads spills large histories to temporary storage on every refresh.
      return db.prepare(`SELECT c.id,c.record,
        (SELECT record FROM entries WHERE id=(SELECT e.id FROM entries e WHERE e.conversation_id=c.id ORDER BY e.commit_seq,e.id LIMIT 1)) AS first_entry,
        EXISTS(SELECT 1 FROM tasks t WHERE t.conversation_id=c.id AND t.status<>'terminal') AS active
        FROM conversations c ORDER BY c.id`).all().flatMap(row => {
          const record = parse(row.record), id = number(record.id), chat = store.chat && id === root ? registered.get(store.chat) : undefined;
          if (id < 1 || id !== number(row.id)) throw new Error("Unsupported native conversation identity.");
          if (!row.first_entry && !row.active && !chat && !record.owner) return [];
          const first = row.first_entry ? parse(row.first_entry) : undefined;
          const firstMessage = first && messages(first)[0];
          return [{ key: conversationKey(store, id), agent: store.agent, conversationId: id,
            title: redact(chat?.title) || openingTitle(first) || store.agent,
            store: store.path,
            ...(Number.isSafeInteger(record.owner?.conversationId)
              ? { parentKey: conversationKey(store, record.owner.conversationId), parentConversationId: record.owner.conversationId as number } : {}),
            startedAt: timestamp(chat?.createdAt) ?? timestamp(firstMessage?.timestamp),
            registered: Boolean(chat), ...(typeof chat?.source === "string" ? { transport: chat.source } : {}) }];
        });
    }));
  } catch (error) { issues.push(`${store.agent}: ${errorText(error)}`); }
  return { conversations, issues };
}

export async function readWatchRun(run: WatchRun, key?: string): Promise<WatchSnapshot> {
  const target = key === undefined ? undefined : locate(run, key);
  if (key !== undefined && !target) throw new Error("Unknown conversation in this run.");
  const selected = target?.conversationId;
  const conversations: WatchConversation[] = [], activity: WatchActivity[] = [], issues = [...run.issues];
  const unavailableAgents: string[] = [];
  const registered = await chatIndex(run);
  for (const store of run.stores) {
    if (target && store !== target.store) continue;
    try {
      const observed = await withStore(store.path, db => {
        const conversations: WatchConversation[] = [], activity: WatchActivity[] = [];
        const tasks = db.prepare(`SELECT record FROM tasks WHERE status<>'terminal' ${selected === undefined ? "" : "AND conversation_id=?"} ORDER BY id`)
          .all(...(selected === undefined ? [] : [selected])).map(row => parse(row.record));
        const rows = db.prepare(`SELECT c.record,
          (SELECT COUNT(*) FROM entries e WHERE e.conversation_id=c.id) AS entry_count,
          (SELECT record FROM entries WHERE id=(SELECT e.id FROM entries e WHERE e.conversation_id=c.id ORDER BY e.commit_seq,e.id LIMIT 1)) AS first_entry,
          (SELECT COUNT(*) FROM tasks t WHERE t.conversation_id=c.id AND t.status='terminal' AND json_extract(t.record,'$.state.outcome.status')='failed') AS failed
          FROM conversations c ${selected === undefined ? "" : "WHERE c.id=?"} ORDER BY c.id`)
          .all(...(selected === undefined ? [] : [selected]));
        for (const row of rows) {
          const record = parse(row.record), id = number(record.id), chat = store.chat && id === root ? registered.get(store.chat) : undefined;
          const active = tasks.filter(task => task.conversationId === id), entryCount = number(row.entry_count);
          if (!entryCount && !active.length && !chat && !record.owner) continue;
          const latestRows = db.prepare("SELECT record,commit_seq FROM entries WHERE conversation_id=? ORDER BY commit_seq DESC,id DESC LIMIT 8").all(id).reverse();
          const latest = projectEntries(store, latestRows), last = latest.at(-1);
          activity.push(...latest);
          const messageRow = db.prepare(`SELECT e.record,e.commit_seq FROM entries e
            WHERE e.conversation_id=? AND EXISTS (
              SELECT 1 FROM json_each(e.record,'$.model') m
              WHERE json_extract(m.value,'$.role')='assistant' AND (
                (json_type(m.value,'$.content')='text' AND length(trim(json_extract(m.value,'$.content')))>0)
                OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(m.value,'$.content')='array'
                  THEN json_extract(m.value,'$.content') ELSE '[]' END) p
                  WHERE p.type='object' AND json_extract(p.value,'$.type')='text' AND length(trim(json_extract(p.value,'$.text')))>0)))
            ORDER BY e.commit_seq DESC,e.id DESC LIMIT 1`).get(id);
          const latestMessage = messageRow && projectEntries(store, [messageRow]).filter(item => item.kind === "message" && item.role === "assistant").at(-1);
          const toolCalls = active.filter(task => task.kind === "pi.tool").flatMap(task => {
            if (!Number.isSafeInteger(task.input?.assistant)) return [];
            const callRow = db.prepare("SELECT record,commit_seq FROM entries WHERE id=? AND conversation_id=?").get(task.input.assistant, id);
            return callRow ? projectEntries(store, [callRow]).filter(item => item.kind === "tool-call" && item.toolCallId === task.input.callId) : [];
          });
          const agentWait = toolCalls.length > 0 && toolCalls.every(call => ["clone_agent", "delegate", "wait_for_agent"].includes(call.title));
          const hasWork = active.some(task => ["running", "runnable"].includes(task.state?.status));
          // A settled turn's native outcome, not process liveness, says whether it was answered.
          const settled = active.length ? undefined : db.prepare(`SELECT record FROM submissions
            WHERE conversation_id=? AND json_extract(record,'$.type') IN ('input','continue') ORDER BY id DESC LIMIT 1`).get(id);
          const outcome = settled && parse(settled.record);
          const unanswered = outcome?.status === "unanswered";
          const status: WatchConversation["status"] = !store.pids.length && active.length ? "unavailable"
            : agentWait || active.length && !hasWork ? "waiting" : hasWork ? "working" : unanswered ? "unanswered" : "idle";
          const generation = active.find(task => task.kind === "pi.generation");
          const detail = !store.pids.length && active.length ? "Unfinished native work; no process observed"
            : agentWait ? `Waiting for ${toolCalls.length} agent ${toolCalls.length === 1 ? "result" : "results"}`
            : toolCalls.length ? toolCalls.map(call => call.text).join(" · ")
              : generation ? generation.state?.checkpoint?.phase === "tools" ? "Running tools" : "Generating response"
                : active.some(task => /compaction/.test(task.kind)) ? "Compacting context"
                  : hasWork ? "Running native work" : active.length ? "Waiting on native work"
                    : unanswered ? `Last turn not answered (${String(outcome.reason)})${typeof outcome.detail === "string" ? `: ${redact(outcome.detail)}` : ""}`
                      : last?.text ?? "No recorded activity";
          const first = row.first_entry ? parse(row.first_entry) : undefined;
          const firstMessage = first && messages(first)[0];
          conversations.push({ key: conversationKey(store, id), agent: store.agent, conversationId: id,
            title: redact(chat?.title) || openingTitle(first) || store.agent,
            store: store.path,
            ...(Number.isSafeInteger(record.owner?.conversationId)
              ? { parentKey: conversationKey(store, record.owner.conversationId), parentConversationId: record.owner.conversationId as number } : {}),
            active: active.length, failed: number(row.failed), status, activity: detail.replace(/\s+/g, " ").slice(0, 240),
            updatedAt: last?.at, startedAt: timestamp(chat?.createdAt) ?? timestamp(firstMessage?.timestamp), entryCount,
            latestMessage, currentTools: toolCalls });
        }
        return { conversations, activity };
      });
      conversations.push(...observed.conversations);
      activity.push(...observed.activity);
    } catch (error) {
      unavailableAgents.push(store.agent);
      issues.push(`${store.agent}: ${errorText(error)}`);
    }
  }
  activity.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.id.localeCompare(b.id));
  conversations.sort((a, b) => Number(Boolean(a.parentKey)) - Number(Boolean(b.parentKey)) || a.agent.localeCompare(b.agent) || a.conversationId - b.conversationId);
  return { run, conversations, activity: activity.slice(-20), unavailableAgents, issues, observedAt: Date.now() };
}

/** Lightweight sidebar state: native tasks/submissions, no transcript or owner. */
export async function readWatchStates(run: WatchRun): Promise<{ key: string; status: WatchConversation["status"] }[]> {
  const result: { key: string; status: WatchConversation["status"] }[] = [];
  for (const store of run.stores) {
    const current = await withStore(store.path, db => {
      const tasks = db.prepare("SELECT record FROM tasks WHERE status<>'terminal'").all().map(row => parse(row.record));
      const conversations = db.prepare("SELECT id FROM conversations").all();
      const alive = store.pids.some(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
      return conversations.map(row => {
        const id = number(row.id), active = tasks.filter(task => task.conversationId === id);
        const calls = active.filter(task => task.kind === "pi.tool").flatMap(task => {
          if (!Number.isSafeInteger(task.input?.assistant)) return [];
          const row = db.prepare("SELECT record,commit_seq FROM entries WHERE id=? AND conversation_id=?").get(task.input.assistant, id);
          return row ? projectEntries(store, [row]).filter(item => item.kind === "tool-call" && item.toolCallId === task.input.callId) : [];
        });
        const agentWait = calls.length > 0 && calls.every(call => ["clone_agent", "delegate", "wait_for_agent"].includes(call.title));
        const settled = active.length ? undefined : db.prepare("SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type') IN ('input','continue') ORDER BY id DESC LIMIT 1").get(id);
        const status: WatchConversation["status"] = !alive && active.length ? "unavailable"
          : agentWait || active.length && !active.some(task => ["running", "runnable"].includes(task.state?.status)) ? "waiting"
          : active.length ? "working" : settled && parse(settled.record).status === "unanswered" ? "unanswered" : "idle";
        return { key: conversationKey(store, id), status };
      });
    });
    result.push(...current);
  }
  return result;
}

export async function readWatchConversation(run: WatchRun, key: string, before?: WatchCursor): Promise<WatchPage> {
  const target = locate(run, key);
  if (!target) throw new Error("Unknown conversation in this run.");
  const { store, conversationId } = target;
  if (before && (!Number.isSafeInteger(before.sequence) || !Number.isSafeInteger(before.entryId))) throw new Error("Invalid history cursor.");
  return withStore(store.path, db => {
    if (!db.prepare("SELECT id FROM conversations WHERE id=?").get(conversationId)) throw new Error("Conversation is no longer available.");
    const rows = db.prepare(`SELECT record,commit_seq FROM entries WHERE conversation_id=?
      ${before ? "AND (commit_seq<? OR (commit_seq=? AND id<?))" : ""} ORDER BY commit_seq DESC,id DESC LIMIT ?`)
      .all(conversationId, ...(before ? [before.sequence, before.sequence, before.entryId] : []), pageSize + 1);
    const hasEarlier = rows.length > pageSize, visible = rows.slice(0, pageSize).reverse();
    const entries = projectEntries(store, visible);
    attachResults(db, entries);
    const first = visible[0];
    return { entries, hasEarlier, before: first ? { sequence: number(first.commit_seq), entryId: number(parse(first.record).id) } : undefined, observedAt: Date.now() };
  });
}

/** Refresh one retained activity without moving the reader's history position. */
export async function readWatchActivity(run: WatchRun, activity: WatchActivity): Promise<WatchActivity | undefined> {
  const target = locate(run, activity.conversationKey);
  if (!target || !Number.isSafeInteger(activity.entryId) || activity.entryId < 1 || !Number.isSafeInteger(activity.sequence))
    throw new Error("Invalid activity identity in this run.");
  const { store, conversationId } = target;
  return withStore(store.path, db => {
    const row = db.prepare("SELECT record,commit_seq FROM entries WHERE id=? AND conversation_id=? AND commit_seq=?")
      .get(activity.entryId, conversationId, activity.sequence);
    if (!row) return undefined;
    const item = projectEntries(store, [row]).find(candidate => candidate.id === activity.id);
    if (item) attachResults(db, [item]);
    return item;
  });
}

/** Retained terminal-key lookup; never opens a writer or creates a chat. */
export async function readWatchChat(run: WatchRun, agent: string, key: string) {
  const store = run.stores.find(store => store.agent === agent && !store.chat);
  if (!store) return;
  return withStore(store.path, db => [...chats(db, store.namespace, key).values()][0] as import("./chat.js").Chat | undefined);
}

/** Full retained public chat projection from the selected native store; no owner. */
export async function readWatchChatProjection(run: WatchRun, key: string) {
  const target = locate(run, key);
  if (!target) throw new Error("Unknown native conversation.");
  const { store, conversationId: id } = target;
  return withStore(store.path, db => {
    const entries = db.prepare("SELECT record FROM entries WHERE conversation_id=? ORDER BY commit_seq,id").all(id).map(row => parse(row.record) as EntryRecord);
    const tasks = db.prepare("SELECT record FROM tasks WHERE conversation_id=? AND kind=?").all(id, encodeIndexedColumn(db, "pi.tool")).map(row => parse(row.record));
    const messages = projectChatMessages(store.namespace, entries);
    // Selected upload bytes are native input, not credential metadata. Preserve
    // them byte-for-byte for downloads/replay rather than redacting base64 text.
    return { messages: messages.map(message => ({...redact({...message, attachments: undefined}),
      ...(message.attachments ? {attachments:message.attachments} : {})})),
      toolCalls: redact(projectChatTools(entries, undefined, tasks as TaskRecord<unknown, unknown, unknown>[])),
      turns: projectChatTurns(db.prepare("SELECT record FROM submissions WHERE conversation_id=? ORDER BY id").all(id).map(row => parse(row.record) as SubmissionRecord)) };

  });
}
