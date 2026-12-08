import { listReplayEntries, readCaFile, runReplay, type ReplaySource } from "./replay.js";
import { terminalText } from "./terminal-output.js";

export type ReplayCliOptions = {
  agent?: string;
  db?: string;
  postgresUrl?: string;
  store?: string;
  pgCa?: string;
  list?: boolean;
  conversation?: string;
  atEntry?: string;
  replayEntry?: string;
  prompt?: string;
  root?: string;
  config?: string;
  workspace?: string;
  remapCwd?: string[];
  spyWrites?: boolean;
  spyTool?: string[];
  spyModule?: string;
  stubMissingMcp?: boolean;
  keepDb?: string;
  demo?: boolean;
  json?: boolean;
};

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${flag} must be a positive integer.`);
  return value;
}

async function resolveSource(options: ReplayCliOptions): Promise<ReplaySource | undefined> {
  if (options.db && (options.postgresUrl || options.store)) {
    throw new Error("Choose either --db PATH or --postgres-url URL --store STORE_ID, not both.");
  }
  if (options.db) return { kind: "sqlite", path: options.db };
  if (options.postgresUrl || options.store) {
    if (!options.postgresUrl || !options.store) {
      throw new Error("PostgreSQL replay requires both --postgres-url URL and --store STORE_ID.");
    }
    const ca = await readCaFile(options.pgCa);
    return { kind: "postgres", connectionString: options.postgresUrl, storeId: options.store, ...(ca ? { ca } : {}) };
  }
  return undefined;
}

export async function replayCommand(options: ReplayCliOptions): Promise<void> {
  const source = await resolveSource(options);
  const conversationId = parsePositiveInt(options.conversation, "--conversation") ?? 1;

  if (options.list) {
    if (!source) throw new Error("Use --db PATH or --postgres-url URL --store STORE_ID with --list.");
    const entries = await listReplayEntries(source, { conversationId, root: options.root });
    if (options.json) {
      console.log(JSON.stringify({ conversationId, entries }, null, 2));
      return;
    }
    if (!entries.length) {
      console.log(`No entries found in conversation ${conversationId}.`);
      return;
    }
    for (const e of entries) {
      const ts = e.timestamp ? new Date(e.timestamp).toISOString() : "-";
      const tools = e.tools.length ? ` [${e.tools.join(", ")}]` : "";
      console.log(`${String(e.id).padStart(5)}  seq=${String(e.commitSeq).padEnd(5)}  ${e.role.padEnd(10)}  ${ts}  ${e.preview}${tools}`);
    }
    return;
  }

  if (!options.agent) throw new Error("Select --agent NAME for dispatch replay.");
  const result = await runReplay({
    agent: options.agent,
    source,
    conversationId,
    atEntry: parsePositiveInt(options.atEntry, "--at-entry"),
    replayEntry: parsePositiveInt(options.replayEntry, "--replay-entry"),
    prompt: options.prompt,
    root: options.root,
    config: options.config,
    workspace: options.workspace,
    remapCwd: options.remapCwd,
    spyWrites: options.spyWrites,
    spyTools: options.spyTool,
    spyModule: options.spyModule,
    stubMissingMcp: options.stubMissingMcp,
    keepDb: options.keepDb,
    demo: options.demo,
  });

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const lines: string[] = [
    `Replay complete: ${result.agent} (${(result.durationMs / 1000).toFixed(1)}s)`,
    `Source: ${result.source} · conv=${result.conversationId} -> forked=${result.forkedConversationId} (atEntry=${result.forkedFromEntry ?? "fresh"})`,
    `Tools called (${result.toolsCalled.length}): ${result.toolsCalled.map(t => t.name).join(", ") || "(none)"}`,
    `Tool errors (${result.toolErrors.length})${result.toolErrors.length ? ": " + result.toolErrors.map(e => `${e.tool}: ${e.text}`).join(" | ") : ""}`,
    `Intercepted writes (${result.interceptedWrites.length}): ${result.interceptedWrites.map(w => w.tool + (w.note ? ` (${w.note})` : "")).join(", ") || "(none)"}`,
  ];
  if (result.keptDb) lines.push(`Retained SQLite DB: ${result.keptDb}`);
  if (result.originalReply) {
    lines.push("", "--- Original reply ---", result.originalReply);
  }
  lines.push("", "--- Replayed reply ---", result.finalReply || "(empty reply)");
  console.log(terminalText(lines.join("\n")));
}
