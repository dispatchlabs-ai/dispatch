import { isDeepStrictEqual } from "node:util";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { Chat } from "./chat.js";
import { encodeIndexedColumn, readSqliteDocument } from "./records.js";
import { privateWindowsPaths } from "./windows-permissions.js";

/** Open a store without writing beside it: SQLite treats a store with no pending log as immutable, so it creates no sidecar files. */
export function openStore(path: string) {
  const location = pathToFileURL(path);
  if (!statSync(`${path}-wal`, { throwIfNoEntry: false })?.size) location.searchParams.set("immutable", "1");
  return new DatabaseSync(location, { readOnly: true });
}

export function verifyChatIdentity(chat: Chat, doc: { version: number; value: unknown } | undefined) {
  const identity = doc?.value as Partial<Chat> | undefined;
  if (doc?.version !== 1 || identity?.id !== chat.id || identity.source !== chat.source ||
    identity.ownerUserId !== chat.ownerUserId || identity.visibility !== chat.visibility || !isDeepStrictEqual(identity.origin?.delegate, chat.origin?.delegate))
    throw new Error("Chat identity does not match the index.");
}

export function verifySqliteChat(db: DatabaseSync, namespace: string, chat: Chat) {
  const row = db.prepare(`SELECT id FROM documents WHERE scope_kind='session' AND owner_id=0
    AND family=0 AND kind=? AND retired_at IS NULL`).get(encodeIndexedColumn(db, `${namespace}.chat`));
  verifyChatIdentity(chat, row && readSqliteDocument(db, Number(row.id)));
}

/** Older owners could drop the reopen mark when the only work was held input.
 * Inspect a closed store under the agent lock, before scheduling can open it. */
export async function dormantStatus(root: string, namespace: string, chat: Chat, parked = false) {
  const match = /^([a-z][a-z0-9-]*):([1-9][0-9]*)$/.exec(chat.id);
  if (!match || match[1] !== chat.agent || chat.conversationId !== ROOT_CONVERSATION_ID) throw new Error("Invalid indexed chat.");
  const parent = join(root, chat.agent, "chats"), directory = join(parent, match[2]);
  const path = join(directory, "session.sqlite");
  const check = (file: string, folder = false) => {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && ((folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
      process.geteuid && (info.uid !== process.geteuid() || (info.mode & 0o077) !== 0)))
      throw new Error("Expected private, user-owned chat state.");
    return info;
  };
  if (!check(parent, true) || !check(directory, true) || !check(path) || await realpath(path) !== path ||
    lstatSync(join(directory, ".owner.lock"), { throwIfNoEntry: false })) throw new Error("Expected a closed chat store.");
  check(`${path}-shm`);
  if (check(`${path}-wal`)?.size || check(`${path}-journal`)?.size) throw new Error("Chat store needs log recovery.");
  if (process.platform === "win32") await privateWindowsPaths([
    { path: directory, directory: true, verify: true }, { path, directory: false, verify: true },
  ]);
  const db = openStore(path);
  try {
    verifySqliteChat(db, namespace, chat);
    if (parked && db.prepare(`SELECT 1 FROM documents WHERE scope_kind='session' AND kind=? AND retired_at IS NULL`)
      .get(encodeIndexedColumn(db, `${namespace}.schedules`))) throw new Error("Unexpected calendar in dormant chat.");
    // Probe both sides of terminal in tasks_by_status, not every completed task.
    if (db.prepare(`SELECT 1 FROM tasks WHERE status < 'terminal'
      UNION ALL SELECT 1 FROM tasks WHERE status > 'terminal' LIMIT 1`).get())
      throw new Error("Unmarked chat has unfinished tasks.");
    const pending = db.prepare(`SELECT conversation_id, sum(status='queued') AS queued FROM submissions
      WHERE status IN ('queued','placed') GROUP BY conversation_id`).all();
    const holds = pending.map(({ conversation_id, queued }) => ({
      id: conversation_id === ROOT_CONVERSATION_ID ? chat.id : `${chat.id}/${conversation_id}`, queued: Number(queued),
    }));
    if (holds.length) return { holds, unanswered: false };
    // Use the already verified handle. A presentation error is not a failed hold check.
    try {
      const latest = db.prepare(`SELECT status FROM submissions WHERE conversation_id=?
        AND json_extract(record,'$.type') IN ('input','continue') ORDER BY id DESC LIMIT 1`).get(ROOT_CONVERSATION_ID);
      return { holds, unanswered: latest?.status === "unanswered" };
    } catch { return { holds, unanswered: false }; }
  } finally { db.close(); }
}

/** Store files under a closed state root that hold unfinished work, by Runner's own definition of busy. Read-only. */
export function unfinishedStores(root: string, skip: string[] = []): string[] {
  const found: string[] = [];
  const walk = (directory: string, depth: number) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && depth < 4 && !entry.name.startsWith(".") && entry.name !== "artifacts" && !skip.includes(path)) walk(path, depth + 1);
      if (!entry.isFile() || !entry.name.endsWith(".sqlite")) continue;
      try {
        const db = openStore(path);
        try {
          if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get()) continue;
          // A calendar schedule asleep until its next occurrence is not work in progress.
          const pending = db.prepare(`SELECT (SELECT count(*) FROM tasks WHERE status<>'terminal' AND NOT (status='sleeping' AND (kind LIKE '%.calendar-schedule' OR kind LIKE '%.calendar-schedule"')))
            + (SELECT count(*) FROM submissions WHERE status IN ('queued','placed')) AS n`).get() as { n: number };
          if (pending.n) found.push(path);
        } finally { db.close(); }
      } catch { found.push(`${path} (unreadable)`); }
    }
  };
  if (existsSync(root)) walk(root, 0);
  return found;
}
