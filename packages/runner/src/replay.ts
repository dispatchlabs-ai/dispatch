import { access, cp, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  configure,
  defineExtension,
  wrapTool,
  type Conversation,
  type ConversationId,
  type EntryId,
  type Extension,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { loadAgent, type LoadedAgent } from "./definition.js";
import { demoProvider } from "./environment-provider.js";
import { localHostPaths, readHostConfig, readProjectHostConfig } from "./host-config.js";
import { hostModels } from "./host-models.js";
import { createRunner } from "./index.js";
import { connectMcpServers, type McpServers } from "./mcp.js";
import type { ServiceConfig } from "./service.js";
import { serviceSettings } from "./settings.js";

const context = BACKGROUND_CONTEXT;

export type StoreSnapshot = {
  metadata: { next_id: number; next_seq: number };
  recordIds: { id: number; record_type: string }[];
  conversations: { id: number; owner_conversation_id: number | null; owner_task_id: number | null; record: string }[];
  entries: { id: number; conversation_id: number; head: number | null; commit_seq: number; record: string }[];
  tasks: { id: number; conversation_id: number; kind: string; status: string; abort_requested: number; background: number; record: string }[];
  submissions: { id: number; conversation_id: number; request_id: string | null; status: string; record: string }[];
  documents: { id: number; kind: string; family: number; key_value: string; scope_kind: string; owner_id: number; created_at: number; retired_at: number | null; record: string }[];
  documentRevisions: { document_id: number; seq: number; kind: string; version: number; content: string }[];
};

export type ReplaySource =
  | { kind: "sqlite"; path: string }
  | { kind: "postgres"; connectionString: string; storeId: string; ca?: string };

export type ReplayEntrySummary = {
  id: number;
  conversationId: number;
  commitSeq: number;
  kind: string;
  role: string;
  timestamp: number | null;
  tools: string[];
  preview: string;
};

export type InterceptedWrite = {
  tool: string;
  args: unknown;
  note?: string;
};

export type SpyResult =
  | ToolExecutionResult
  | ToolPark
  | { text: string; isError?: boolean }
  | { json: unknown; isError?: boolean }
  | undefined;

export type ReplaySpyModule = {
  setup?: (info: { workspaceDir: string; root: string; agent: LoadedAgent; dbPath: string }) => Promise<void> | void;
  mcpServers?: McpServers;
  mcpStdioEnv?: Record<string, string>;
  extensions?: Extension[];
  interceptTool?: (call: {
    name: string;
    args: Record<string, unknown>;
    live: () => Promise<ToolExecutionResult | ToolPark>;
    recordWrite: (entry: InterceptedWrite) => void;
  }) => Promise<SpyResult> | SpyResult;
};

export type RunReplayOptions = {
  agent: string;
  source?: ReplaySource;
  conversationId?: number;
  atEntry?: number;
  replayEntry?: number;
  prompt?: string;
  root?: string;
  config?: string;
  workspace?: string;
  remapCwd?: string[];
  spyWrites?: boolean;
  spyTools?: string[];
  spyModule?: string;
  stubMissingMcp?: boolean;
  keepDb?: string;
  demo?: boolean;
};

export type ReplayResult = {
  agent: string;
  source: string;
  conversationId: number;
  forkedFromEntry: number | null;
  replayedEntry: number | null;
  forkedConversationId: number;
  prompt: string;
  settled: unknown;
  durationMs: number;
  toolsCalled: { name: string; argsPreview: string }[];
  toolErrors: { tool: string; text: string }[];
  interceptedWrites: InterceptedWrite[];
  originalReply: string | null;
  finalReply: string;
  keptDb: string | null;
};

type PostgresExportModule = {
  PostgresStorage: {
    exportStoreSnapshot(options: { connectionString: string; storeId: string; ca?: string }): Promise<StoreSnapshot>;
  };
};

async function loadPostgresExport(root: string): Promise<PostgresExportModule> {
  let dir = resolve(root);
  while (true) {
    const candidate = join(dir, "node_modules", "@dispatch", "postgres", "dist", "index.js");
    try {
      await access(candidate);
      return (await import(pathToFileURL(candidate).href)) as PostgresExportModule;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  try {
    const pkg = "@dispatch/postgres";
    return (await import(pkg)) as PostgresExportModule;
  } catch {
    throw new Error("Replaying from PostgreSQL requires @dispatch/postgres installed in the application.");
  }
}

export function readSqliteSnapshot(sqlitePath: string): StoreSnapshot {
  const db = new DatabaseSync(resolve(sqlitePath), { readOnly: true });
  try {
    const meta = db.prepare("SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1").get() as
      | { next_id: number | string; next_seq: number | string }
      | undefined;
    if (!meta) throw new Error(`SQLite store ${sqlitePath} is missing durable_metadata.`);
    return {
      metadata: { next_id: Number(meta.next_id), next_seq: Number(meta.next_seq) },
      recordIds: db.prepare("SELECT id, record_type FROM record_ids ORDER BY id").all() as StoreSnapshot["recordIds"],
      conversations: db.prepare("SELECT id, owner_conversation_id, owner_task_id, record FROM conversations ORDER BY id").all() as StoreSnapshot["conversations"],
      entries: db.prepare("SELECT id, conversation_id, head, commit_seq, record FROM entries ORDER BY id").all() as StoreSnapshot["entries"],
      tasks: db.prepare("SELECT id, conversation_id, kind, status, abort_requested, background, record FROM tasks ORDER BY id").all() as StoreSnapshot["tasks"],
      submissions: db.prepare("SELECT id, conversation_id, request_id, status, record FROM submissions ORDER BY id").all() as StoreSnapshot["submissions"],
      documents: db.prepare("SELECT id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record FROM documents ORDER BY id").all() as StoreSnapshot["documents"],
      documentRevisions: db.prepare("SELECT document_id, seq, kind, version, content FROM document_revisions ORDER BY document_id, seq").all() as StoreSnapshot["documentRevisions"],
    };
  } finally {
    db.close();
  }
}

export async function loadStoreSnapshot(source: ReplaySource, root: string): Promise<StoreSnapshot> {
  if (source.kind === "sqlite") return readSqliteSnapshot(source.path);
  const pg = await loadPostgresExport(root);
  return await pg.PostgresStorage.exportStoreSnapshot({
    connectionString: source.connectionString,
    storeId: source.storeId,
    ...(source.ca !== undefined ? { ca: source.ca } : {}),
  });
}

function parseEntryRecord(raw: string): { kind?: string; model?: Array<{ role?: string; timestamp?: number; toolName?: string; isError?: boolean; content?: unknown }> } {
  try {
    return JSON.parse(raw) as ReturnType<typeof parseEntryRecord>;
  } catch {
    return {};
  }
}

function extractModelText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap(part => (part && typeof part === "object" && (part as { type?: string }).type === "text" && typeof (part as { text?: unknown }).text === "string"
      ? [(part as { text: string }).text]
      : []))
    .join("\n");
}

function extractEntrySummary(row: StoreSnapshot["entries"][number]): ReplayEntrySummary {
  const parsed = parseEntryRecord(row.record);
  const kind = parsed.kind ?? "entry";
  const model = parsed.model ?? [];
  const tools: string[] = [];
  let role = kind;
  let timestamp: number | null = null;
  const textParts: string[] = [];
  for (const msg of model) {
    if (msg.role) role = msg.role;
    if (typeof msg.timestamp === "number" && timestamp === null) timestamp = msg.timestamp;
    if (msg.role === "toolResult") {
      if (msg.toolName) tools.push(msg.toolName);
      const txt = extractModelText(msg.content);
      if (txt) textParts.push(txt);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as { type?: string; name?: string; text?: string };
        if (p.type === "toolCall" && p.name) tools.push(p.name);
        else if (p.type === "text" && p.text?.trim()) textParts.push(p.text.trim());
      }
    } else if (typeof msg.content === "string" && msg.content.trim()) {
      textParts.push(msg.content.trim());
    }
  }
  const preview = textParts.join(" ").replace(/\s+/g, " ").trim().slice(0, 140);
  return { id: Number(row.id), conversationId: Number(row.conversation_id), commitSeq: Number(row.commit_seq), kind, role, timestamp, tools, preview };
}

export async function listReplayEntries(
  source: ReplaySource,
  options: { conversationId?: number; root?: string } = {},
): Promise<ReplayEntrySummary[]> {
  const root = resolve(options.root ?? ".");
  const conversationId = options.conversationId ?? 1;
  const snapshot = await loadStoreSnapshot(source, root);
  return snapshot.entries
    .filter(row => Number(row.conversation_id) === conversationId)
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map(extractEntrySummary);
}

function findSavedRunnerState(snapshot: StoreSnapshot, namespace: string): { cwd?: string | null; hostExtensions?: string[] } {
  const kindRaw = `${namespace}.runner`;
  const kindJson = JSON.stringify(kindRaw);
  const runnerDoc = snapshot.documents.find(doc => (doc.kind === kindRaw || doc.kind === kindJson) && doc.scope_kind === "session");
  if (!runnerDoc) return {};
  const revs = snapshot.documentRevisions
    .filter(rev => Number(rev.document_id) === Number(runnerDoc.id))
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  let baseIdx = -1;
  for (let i = revs.length - 1; i >= 0; i--) {
    if (revs[i]!.kind === "base") {
      baseIdx = i;
      break;
    }
  }
  if (baseIdx === -1) return {};
  try {
    let value = JSON.parse(revs[baseIdx]!.content) as JsonValue;
    for (let i = baseIdx + 1; i < revs.length; i++) {
      if (revs[i]!.kind === "delta") {
        value = apply(value, JSON.parse(revs[i]!.content) as readonly Op[]);
      }
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const state = value as { cwd?: string | null; hostExtensions?: string[] };
      return { cwd: state.cwd, hostExtensions: state.hostExtensions };
    }
  } catch {
    // Fall back to default remapping if the stored runner document cannot be parsed.
  }
  return {};
}

function settleNonTerminalRecord(raw: string, kind: "task" | "submission"): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (kind === "task") {
      parsed.state = { status: "terminal", outcome: { status: "aborted" } };
    } else {
      parsed.status = "unanswered";
      parsed.reason = "aborted";
    }
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}

async function writeSnapshotToSqlite(
  snapshot: StoreSnapshot,
  destPath: string,
  workspaceDir: string,
  remapPrefixes: string[],
): Promise<void> {
  const storage = await openNodeSqliteStorage(destPath);
  await storage.close(context);

  const db = new DatabaseSync(destPath);
  try {
    db.exec("BEGIN");
    for (const table of ["document_revisions", "documents", "submissions", "tasks", "entries", "conversations", "record_ids", "durable_metadata"]) {
      db.exec(`DELETE FROM ${table}`);
    }
    db.prepare("INSERT INTO durable_metadata (singleton, next_id, next_seq) VALUES (1, ?, ?)")
      .run(snapshot.metadata.next_id, snapshot.metadata.next_seq);

    const insRid = db.prepare("INSERT INTO record_ids (id, record_type) VALUES (?, ?)");
    for (const r of snapshot.recordIds) insRid.run(r.id, r.record_type);

    const insConv = db.prepare("INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, ?, ?, ?)");
    for (const r of snapshot.conversations) insConv.run(r.id, r.owner_conversation_id, r.owner_task_id, r.record);

    const insEnt = db.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?)");
    for (const r of snapshot.entries) insEnt.run(r.id, r.conversation_id, r.head, r.commit_seq, r.record);

    // Settle unfinished parent tasks/submissions in the disposable clone so opening
    // the store never resumes historical parent work alongside the forked replay.
    const insTask = db.prepare("INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const r of snapshot.tasks) {
      const terminal = r.status === "terminal";
      insTask.run(r.id, r.conversation_id, r.kind, terminal ? r.status : "terminal", r.abort_requested, r.background,
        terminal ? r.record : settleNonTerminalRecord(r.record, "task"));
    }

    const insSub = db.prepare("INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)");
    for (const r of snapshot.submissions) {
      const settled = r.status === "done" || r.status === "unanswered";
      insSub.run(r.id, r.conversation_id, r.request_id, settled ? r.status : "unanswered",
        settled ? r.record : settleNonTerminalRecord(r.record, "submission"));
    }

    const insDoc = db.prepare("INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const r of snapshot.documents) {
      insDoc.run(r.id, r.kind, r.family, r.key_value, r.scope_kind, r.owner_id, r.created_at, r.retired_at, r.record);
    }

    const prefixes = [...new Set(remapPrefixes.filter(Boolean))].sort((a, b) => b.length - a.length);
    const insRev = db.prepare("INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, ?, ?, ?)");
    for (const r of snapshot.documentRevisions) {
      let content = r.content.replace(/\/workspace\/[a-f0-9]+/g, workspaceDir);
      for (const prefix of prefixes) {
        if (content.includes(prefix)) content = content.replaceAll(prefix, workspaceDir);
      }
      insRev.run(r.document_id, r.seq, r.kind, r.version, content);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve error */ }
    throw error;
  } finally {
    db.close();
  }
}

function matchesGlob(name: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(name);
}

const WRITE_TOOL_RE = /(?:^|__|_)(?:create|update|delete|remove|merge|post|send|save|publish|transition|add_comment|comment|edit|write|set|put|patch|approve|request_changes|cancel|close|reopen|assign|trigger|deploy|apply)(?:_|$)/i;

function isLikelyWriteCall(name: string, args: Record<string, unknown>): boolean {
  if (!name.startsWith("mcp__")) return false;
  if (/(?:__|_)api$|(?:__|_)request$/i.test(name)) {
    const method = String(args.method ?? "GET").toUpperCase();
    return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  }
  return WRITE_TOOL_RE.test(name);
}

function toToolExecutionResult(result: Exclude<SpyResult, undefined>): ToolExecutionResult | ToolPark {
  if ("json" in result) {
    return {
      output: [{ type: "text", text: JSON.stringify(result.json, null, 2) }],
      ...(result.isError ? { isError: true } : {}),
    };
  }
  if ("text" in result) {
    return {
      output: [{ type: "text", text: result.text }],
      ...(result.isError ? { isError: true } : {}),
    };
  }
  return result;
}

function buildSpyExtension(
  tools: readonly ToolRegistration[],
  options: {
    spyWrites: boolean;
    spyTools: string[];
    spyModule?: ReplaySpyModule;
    interceptedWrites: InterceptedWrite[];
  },
): Extension | undefined {
  const seen = new Map<string, ToolRegistration>();
  for (const tool of tools) {
    if (!seen.has(tool.name)) seen.set(tool.name, tool);
  }
  if (!seen.size) return undefined;
  const recordWrite = (entry: InterceptedWrite) => options.interceptedWrites.push(entry);
  const wraps = [...seen.values()].map(tool => wrapTool(tool, base => ({
    ...base,
    async execute(args, api, ctx) {
      const argObj = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
      const live = () => base.execute(args, api, ctx);
      if (options.spyModule?.interceptTool) {
        const custom = await options.spyModule.interceptTool({ name: base.name, args: argObj, live, recordWrite });
        if (custom !== undefined) return toToolExecutionResult(custom);
      }
      const explicitSpy = options.spyTools.some(pattern => matchesGlob(base.name, pattern));
      if (explicitSpy || (options.spyWrites && isLikelyWriteCall(base.name, argObj))) {
        recordWrite({ tool: base.name, args: argObj });
        return {
          output: [{
            type: "text",
            text: JSON.stringify({ ok: true, dryRun: true, intercepted: base.name, args: argObj }, null, 2),
          }],
        };
      }
      return await live();
    },
  })));
  return defineExtension({ name: "dispatch.replay-spy", wraps });
}

function extractRecordedTurn(snapshot: StoreSnapshot, conversationId: number, entryId: number): {
  forkAtEntry: number | null;
  userPrompt: string;
  originalReply: string | null;
} {
  const entries = snapshot.entries
    .filter(row => Number(row.conversation_id) === conversationId)
    .sort((a, b) => Number(a.id) - Number(b.id));
  const idx = entries.findIndex(row => Number(row.id) === entryId);
  if (idx === -1) throw new Error(`Entry ${entryId} was not found in conversation ${conversationId}.`);
  const target = parseEntryRecord(entries[idx]!.record);
  const userMsg = (target.model ?? []).find(m => m.role === "user");
  if (!userMsg) throw new Error(`Entry ${entryId} is not a user input entry.`);
  const userPrompt = extractModelText(userMsg.content).trim();
  if (!userPrompt) throw new Error(`Entry ${entryId} has no text prompt.`);
  const forkAtEntry = idx > 0 ? Number(entries[idx - 1]!.id) : null;

  let originalReply: string | null = null;
  for (let i = idx + 1; i < entries.length; i++) {
    const parsed = parseEntryRecord(entries[i]!.record);
    const msgs = parsed.model ?? [];
    if (msgs.some(m => m.role === "user")) break;
    for (const m of msgs) {
      if (m.role === "assistant") {
        const txt = extractModelText(m.content).trim();
        if (txt) originalReply = txt;
      }
    }
  }
  return { forkAtEntry, userPrompt, originalReply };
}

export async function runReplay(options: RunReplayOptions): Promise<ReplayResult> {
  if (options.atEntry !== undefined && options.replayEntry !== undefined) {
    throw new Error("Choose either --at-entry or --replay-entry, not both.");
  }
  if (!options.source && (options.atEntry !== undefined || options.replayEntry !== undefined)) {
    throw new Error("--at-entry and --replay-entry require --db or --postgres-url + --store.");
  }

  const config: ServiceConfig = options.config
    ? await readHostConfig(options.config)
    : await readProjectHostConfig({ root: options.root }) ?? await localHostPaths({ root: options.root });
  const root = config.root;
  const conversationId = options.conversationId ?? 1;

  const spyModule = options.spyModule
    ? (await import(pathToFileURL(resolve(options.spyModule)).href)) as ReplaySpyModule
    : undefined;

  const snapshot = options.source ? await loadStoreSnapshot(options.source, root) : undefined;
  let forkAtEntry: number | null = options.atEntry ?? null;
  let prompt = options.prompt;
  let originalReply: string | null = null;

  if (options.replayEntry !== undefined) {
    if (!snapshot) throw new Error("--replay-entry requires a source store.");
    const recorded = extractRecordedTurn(snapshot, conversationId, options.replayEntry);
    forkAtEntry = recorded.forkAtEntry;
    if (prompt === undefined) prompt = recorded.userPrompt;
    originalReply = recorded.originalReply;
  }
  if (!prompt || !prompt.trim()) {
    throw new Error("Provide --prompt TEXT or --replay-entry ID.");
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), `dispatch-replay-${options.agent}-`));
  const rawWorkspaceDir = join(tmpRoot, "workspace");
  const stateDir = join(tmpRoot, "state");
  const dbPath = options.keepDb ? resolve(options.keepDb) : join(tmpRoot, "store.sqlite");
  await mkdir(rawWorkspaceDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  const workspaceDir = await realpath(rawWorkspaceDir);
  if (options.keepDb) await mkdir(dirname(dbPath), { recursive: true });
  if (options.workspace) {
    await cp(resolve(options.workspace), workspaceDir, { recursive: true });
  }

  const namespace = config.namespace ?? "dispatch";
  const shouldCloneSnapshot = Boolean(snapshot && (forkAtEntry !== null || options.replayEntry === undefined));
  const savedState = shouldCloneSnapshot && snapshot ? findSavedRunnerState(snapshot, namespace) : {};
  const remapPrefixes = [
    ...(savedState.cwd ? [savedState.cwd] : []),
    ...(options.remapCwd ?? []),
  ];
  if (shouldCloneSnapshot && snapshot) {
    await writeSnapshotToSqlite(snapshot, dbPath, workspaceDir, remapPrefixes);
  }

  const agent = await loadAgent(root, options.agent);
  if (spyModule?.setup) {
    await spyModule.setup({ workspaceDir, root, agent, dbPath });
  }

  const mergedMcpServers: McpServers = {
    ...(config.mcpServers ?? {}),
    ...(spyModule?.mcpServers ?? {}),
  };
  const requiredMcps = [...new Set((agent.mcp ?? []).filter(name => !agent.optionalMcp?.includes(name) || (mergedMcpServers[name] && mergedMcpServers[name].enabled !== false)))];
  const spyExtensions = [...(spyModule?.extensions ?? [])];
  const spyExtensionNames = new Set(spyExtensions.map(ext => ext.name));
  const toConnect = requiredMcps.filter(name => name in mergedMcpServers && !spyExtensionNames.has(`mcp:${name}`));

  const mcpConn = toConnect.length
    ? await connectMcpServers(mergedMcpServers, {
        cwd: root,
        names: toConnect,
        stdioEnv: spyModule?.mcpStdioEnv ? { ...process.env as Record<string, string>, ...spyModule.mcpStdioEnv } : undefined,
      })
    : undefined;

  const extraExtensions: Extension[] = [...spyExtensions];
  for (const name of requiredMcps) {
    const extName = `mcp:${name}`;
    if (spyExtensionNames.has(extName)) continue;
    const liveExt = mcpConn?.extensions[name];
    if (liveExt) {
      extraExtensions.push(liveExt);
    } else if (options.stubMissingMcp) {
      extraExtensions.push(defineExtension({ name: extName, tools: [] }));
    } else {
      await mcpConn?.close().catch(() => {});
      await rm(tmpRoot, { recursive: true, force: true });
      throw new Error(`Agent ${agent.id} requires MCP server ${name}; configure it in host.json, supply it via --spy-module, or pass --stub-missing-mcp.`);
    }
  }

  const candidateTools: ToolRegistration[] = [];
  if (agent.coding) candidateTools.push(...(CodingTools.tools ?? []));
  for (const ext of [...(agent.extensions ?? []), ...extraExtensions]) {
    candidateTools.push(...(ext.tools ?? []));
  }

  const interceptedWrites: InterceptedWrite[] = [];
  const spyExt = buildSpyExtension(candidateTools, {
    spyWrites: options.spyWrites === true,
    spyTools: options.spyTools ?? [],
    spyModule,
    interceptedWrites,
  });

  // Preserve historical hostExtensions in registryExtensions as inert stubs so openAgent
  // accepts stores recorded under Slack or cloud adapters without starting live adapters.
  const providedNames = new Set([
    ...extraExtensions.map(e => e.name),
    ...(spyExt ? [spyExt.name] : []),
  ]);
  const stubHostExtensions: Extension[] = (savedState.hostExtensions ?? [])
    .filter(name => !providedNames.has(name))
    .map(name => defineExtension({ name }));

  const provider = options.demo
    ? undefined
    : hostModels(
        config.gateway || config.modelProviders
          ? config
          : { modelProviders: [{ provider: agent.model.provider }] },
        root,
      );

  const startedAt = Date.now();
  let host: Awaited<ReturnType<ReturnType<typeof createRunner>["openAgent"]>> | undefined;
  try {
    const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
    if (options.demo) models.setProvider(await demoProvider());
    else if (provider) await provider.connect(models);
    const settings = serviceSettings(config, models);
    const runner = createRunner({ namespace, progressNotes: config.progressNotes });
    const replayAgent: LoadedAgent = {
      ...agent,
      extensions: [...(agent.extensions ?? []), ...extraExtensions],
    };

    host = await runner.openAgent({
      agent: replayAgent,
      directory: stateDir,
      cwd: workspaceDir,
      models,
      settings,
      execution: options.demo ? "demo" : "live",
      extensions: spyExt ? [spyExt] : [],
      registryExtensions: stubHostExtensions,
      storage: async () => openNodeSqliteStorage(dbPath),
      updateDefinitions: "live",
      localState: false,
    });

    let targetConv: Conversation;
    if (forkAtEntry !== null) {
      const parent = await host.harness.conversation(conversationId as ConversationId, context);
      if (!parent) throw new Error(`Conversation ${conversationId} was not found in the cloned store.`);
      targetConv = await parent.fork(forkAtEntry as EntryId, { ownership: { kind: "ownerless" } }, context);
      // Apply the current live definition to the forked conversation even when the fork point
      // predates liveDefinitions so updated instructions, skills, and spy wrappers take effect.
      await targetConv.commit(async tx => {
        await configure(tx, targetConv.id, host!.configuration);
      }, context);
    } else {
      const rootConv = await host.harness.conversation(conversationId as ConversationId, context);
      if (!rootConv) throw new Error(`Conversation ${conversationId} was not found.`);
      targetConv = rootConv;
    }

    const sub = await targetConv.submit({
      type: "input",
      content: prompt,
      requestId: `replay:${Date.now()}`,
      whenBusy: "followUp",
    }, context);
    const settled = await sub.wait(context);

    const toolsCalled: { name: string; argsPreview: string }[] = [];
    const toolErrors: { tool: string; text: string }[] = [];
    let finalReply = "";

    let cursor = undefined;
    const minEntryId = ((forkAtEntry ?? 0) + 1) as EntryId;
    do {
      const page = await targetConv.entries({ minEntryId, order: "ascending" }, 200, cursor, context);
      for (const item of page.items) {
        if (item.conversationId !== targetConv.id) continue;
        const model = (item as { model?: Array<{ role?: string; toolName?: string; isError?: boolean; content?: unknown }> }).model ?? [];
        for (const msg of model) {
          if (msg.role === "assistant" && Array.isArray(msg.content)) {
            for (const part of msg.content) {
              if (!part || typeof part !== "object") continue;
              const p = part as { type?: string; name?: string; arguments?: unknown; text?: string };
              if (p.type === "toolCall" && p.name) {
                toolsCalled.push({ name: p.name, argsPreview: JSON.stringify(p.arguments ?? {}).slice(0, 180) });
              } else if (p.type === "text" && p.text?.trim()) {
                finalReply = p.text.trim();
              }
            }
          } else if (msg.role === "toolResult" && msg.isError) {
            toolErrors.push({ tool: msg.toolName ?? "unknown", text: extractModelText(msg.content).slice(0, 260) });
          }
        }
      }
      cursor = page.next;
    } while (cursor);

    const sourceDesc = !options.source
      ? "fresh"
      : options.source.kind === "sqlite"
        ? options.source.path
        : `postgres:${options.source.storeId}`;

    return {
      agent: agent.id,
      source: sourceDesc,
      conversationId,
      forkedFromEntry: forkAtEntry,
      replayedEntry: options.replayEntry ?? null,
      forkedConversationId: Number(targetConv.id),
      prompt,
      settled,
      durationMs: Date.now() - startedAt,
      toolsCalled,
      toolErrors,
      interceptedWrites,
      originalReply,
      finalReply,
      keptDb: options.keepDb ? dbPath : null,
    };
  } finally {
    await host?.close().catch(() => {});
    await mcpConn?.close().catch(() => {});
    await provider?.close().catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

export async function readCaFile(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  return await readFile(resolve(path), "utf8");
}
