#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { generateKeyPair } from "./receipt.js";
import { createShallowPack } from "./sandbox.js";
import { writeFileAtomic, type JobStatus } from "./storage.js";
import { CiWorker, ensureDetachedRunner, type EnsureRunnerResult } from "./worker.js";

const VALUE_FLAGS = new Set([
  "--config", "--repository", "--commit", "--pack", "--pack-sha256",
  "--worktree", "--job", "--timeout-ms", "--attempt", "--out",
]);

function parseArgs(argv: string[]): { flags: Map<string, string | boolean>; pos: string[] } {
  const flags = new Map<string, string | boolean>();
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      if (eq !== -1) flags.set(t.slice(0, eq), t.slice(eq + 1));
      else if (VALUE_FLAGS.has(t)) {
        const next = argv[++i];
        if (next === undefined) throw new Error(`Missing value for flag ${t}`);
        flags.set(t, next);
      } else flags.set(t, true);
    } else pos.push(t);
  }
  return { flags, pos };
}

const str = (f: Map<string, string | boolean>, k: string): string | undefined => typeof f.get(k) === "string" ? (f.get(k) as string) : undefined;
const req = (f: Map<string, string | boolean>, k: string): string => { const v = str(f, k); if (!v?.trim()) throw new Error(`Missing required flag ${k}`); return v; };
const flag = (f: Map<string, string | boolean>, k: string): boolean => { const v = f.get(k); return v === true || v === "true" || v === "1"; };
const posInt = (f: Map<string, string | boolean>, k: string): number | undefined => {
  const raw = str(f, k);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Flag ${k} must be a positive integer`);
  return n;
};
const reqJob = (p: { flags: Map<string, string | boolean>; pos: string[] }): string => {
  const id = str(p.flags, "--job") ?? p.pos[0];
  if (!id?.trim()) throw new Error("Missing required job id");
  return id.trim();
};
const out = (v: unknown): void => { process.stdout.write(`${JSON.stringify(v, null, 2)}\n`); };

async function withSignal<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const stop = (): void => ctrl.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try { return await fn(ctrl.signal); } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    process.stderr.write("Usage: dispatch-ci <keygen|submit|status|wait|receipt|cancel|log|run> [options]\n");
    process.exit(command ? 0 : 1);
  }
  const p = parseArgs(rest);

  if (command === "keygen") {
    const pair = generateKeyPair();
    const outPath = str(p.flags, "--out");
    if (outPath) {
      const abs = resolve(outPath);
      await writeFileAtomic(abs, pair.privateKeyPem, 0o600);
      out({ keyId: pair.keyId, keyFile: abs, publicKeyPem: pair.publicKeyPem });
    } else out(pair);
    return;
  }

  const configPath = resolve(req(p.flags, "--config"));
  const config = await loadConfig(configPath);
  const worker = new CiWorker(config);
  const ensureRunner = (): Promise<EnsureRunnerResult> =>
    ensureDetachedRunner(config, { configPath, command: [process.execPath, fileURLToPath(import.meta.url)] });
  const ensureIfUnfinished = async (st: JobStatus): Promise<void> => {
    if (st.state !== "finished" && st.state !== "cancelled") await ensureRunner();
  };
  const onRunnerError = (err: string): void => { process.stderr.write(`${err}\n`); };

  switch (command) {
    case "submit": {
      if (flag(p.flags, "--no-start") && flag(p.flags, "--wait")) {
        throw new Error("--no-start and --wait cannot be used together");
      }
      const repository = req(p.flags, "--repository");
      const commit = req(p.flags, "--commit");
      const worktree = str(p.flags, "--worktree");
      const pack = str(p.flags, "--pack");
      if (Boolean(worktree) === Boolean(pack)) throw new Error("Specify either --worktree or --pack");
      let tempPack: string | null = null;
      try {
        let packPath: string;
        let packSha256: string;
        if (worktree) {
          tempPack = join(tmpdir(), `dispatch-ci-pack-${process.pid}-${randomBytes(6).toString("hex")}.pack`);
          ({ packPath, packSha256 } = await createShallowPack(worktree, commit, tempPack));
        } else {
          packPath = resolve(pack!);
          packSha256 = req(p.flags, "--pack-sha256");
        }
        const status = await worker.submit({ repository, commit, pack: packPath, packSha256, retry: flag(p.flags, "--retry") });
        if (!flag(p.flags, "--no-start")) await ensureIfUnfinished(status);
        out(flag(p.flags, "--wait")
          ? await withSignal((signal) => worker.wait(status.id, { timeoutMs: posInt(p.flags, "--timeout-ms"), signal, ensureRunner, onRunnerError }))
          : await worker.status(status.id));
      } finally { if (tempPack) await rm(tempPack, { force: true }).catch(() => {}); }
      return;
    }
    case "status": {
      const jobId = reqJob(p);
      await ensureIfUnfinished(await worker.status(jobId));
      return out(await worker.status(jobId));
    }
    case "wait": {
      const jobId = reqJob(p);
      await ensureIfUnfinished(await worker.status(jobId));
      return out(await withSignal((signal) => worker.wait(jobId, { timeoutMs: posInt(p.flags, "--timeout-ms"), signal, ensureRunner, onRunnerError })));
    }
    case "receipt": {
      const attempt = posInt(p.flags, "--attempt");
      return out(await worker.receipt(reqJob(p), attempt !== undefined ? { attempt } : undefined));
    }
    case "cancel": return out(await worker.cancel(reqJob(p)));
    case "log": {
      const jobId = reqJob(p);
      const attempt = posInt(p.flags, "--attempt");
      return out({ jobId, attempt: attempt ?? null, log: await worker.log(jobId, attempt !== undefined ? { attempt } : undefined) });
    }
    case "run": {
      // This process only runs jobs, so it may be killed: the kernel frees its lock and nothing of it can act later.
      const watchdog = setTimeout(() => { process.kill(process.pid, "SIGKILL"); }, Number(process.env.DISPATCH_CI_SETUP_TIMEOUT_MS) || 10_000);
      watchdog.unref();
      const onStep = (step: string): void => { if (step === "ready") clearTimeout(watchdog); };
      return out(await withSignal((signal) => worker.run({ once: !flag(p.flags, "--watch"), signal, onStep })));
    }
    default: throw new Error(`Unknown command: ${command}`);
  }
}

main().catch((err) => { process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); });
