import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, watch } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ResolvedTool } from "./config.js";
import type { ActiveJob } from "./lock.js";
import type { JobContract, Outcome, Receipt, SignedReceipt } from "./receipt.js";

export type JobState = "queued" | "running" | "finished" | "cancelled";
export interface AttemptSummary {
  attempt: number;
  outcome: Outcome | "queued" | "running" | "cancelled" | "abandoned";
  startedAt: number;
  finishedAt?: number;
  hasReceipt: boolean;
  logBytes?: number;
}
export interface AttemptSpec {
  version: 1; id: string; worker: string; repository: string; commit: string;
  attempt: number; packSha256: string; contract: JobContract; tools: ResolvedTool[];
  bwrap: string; maxAttempts: number; queuedAt: number;
}
export interface JobStatus {
  id: string; worker: string; repository: string; commit: string; contract: JobContract;
  state: JobState; outcome: Outcome | null; attempt: number; queuedAt: number;
  startedAt: number | null; finishedAt: number | null; attempts: AttemptSummary[];
  runnerError?: string;
}
export interface AttemptEntry {
  dirNumber: number; dirPath: string; spec: AttemptSpec;
  signedReceipt: SignedReceipt | null; receipt: Receipt | null;
  tries: number[]; cancelRequested: boolean; cancelled: boolean;
}
export interface AttemptSlot { attempt: number; entry: AttemptEntry; tryNum: number | null; isLastTry: boolean }
export interface RunnerErrorRecord { error: string; at: number; launchId?: string }

export const jobsRoot = (s: string): string => join(s, "jobs");
export const workRoot = (s: string): string => join(s, "work");
export const launchesRoot = (s: string): string => join(s, "launches");
export const jobDir = (s: string, id: string): string => join(s, "jobs", id);
export const attemptPath = (d: string, name: string): string => join(d, name);
export const tryMarkerPath = (d: string, n: number): string => join(d, `try-${n}`);
export const tryLogPath = (d: string, n: number): string => join(d, `try-${n}.log`);
export const runnerErrorPath = (s: string): string => join(s, "runner-error.json");
export const ensureDir = (dir: string): Promise<string | undefined> => mkdir(dir, { recursive: true, mode: 0o700 });

export async function fsyncDir(dir: string): Promise<void> {
  let fh;
  try { fh = await open(dir, "r"); await fh.sync(); } catch {} finally { await fh?.close(); }
}

async function writeSyncedFile(filePath: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  const fh = await open(filePath, "w", mode);
  try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
}

async function publishTemp(filePath: string, data: string | Uint8Array, exclusive: boolean, mode = 0o600): Promise<boolean> {
  const dir = dirname(filePath);
  await ensureDir(dir);
  const tmp = join(dir, `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeSyncedFile(tmp, data, mode);
    if (exclusive) { await link(tmp, filePath); await unlink(tmp).catch(() => {}); }
    else await rename(tmp, filePath);
    await fsyncDir(dir);
    return true;
  } catch (err) {
    await unlink(tmp).catch(() => {});
    if (exclusive && (err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

export const writeFileAtomic = async (filePath: string, data: string | Uint8Array, mode = 0o600): Promise<void> => {
  await publishTemp(filePath, data, false, mode);
};
export const writeFileExclusiveAtomic = (filePath: string, data: string | Uint8Array, mode = 0o600): Promise<boolean> =>
  publishTemp(filePath, data, true, mode);

export async function createAttemptDirAtomic(
  stateDir: string, jobId: string, attemptNumber: number, spec: AttemptSpec, packBytes: Uint8Array,
): Promise<boolean> {
  const jDir = jobDir(stateDir, jobId);
  await ensureDir(jDir);
  const tmpDir = join(jDir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  try {
    await writeSyncedFile(attemptPath(tmpDir, "pack.pack"), packBytes);
    await writeSyncedFile(attemptPath(tmpDir, "spec.json"), `${JSON.stringify(spec, null, 2)}\n`);
    await fsyncDir(tmpDir);
    await rename(tmpDir, join(jDir, String(attemptNumber)));
    await fsyncDir(jDir);
    return true;
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTEMPTY" || code === "EEXIST") return false;
    throw err;
  }
}

export async function readRunnerError(stateDir: string): Promise<RunnerErrorRecord | null> {
  try {
    const p = JSON.parse(await readFile(runnerErrorPath(stateDir), "utf8")) as Partial<RunnerErrorRecord>;
    if (typeof p.error !== "string" || typeof p.at !== "number") return null;
    return { error: p.error, at: p.at, ...(typeof p.launchId === "string" ? { launchId: p.launchId } : {}) };
  } catch { return null; }
}

export const writeRunnerError = (s: string, rec: RunnerErrorRecord): Promise<void> =>
  writeFileAtomic(runnerErrorPath(s), `${JSON.stringify(rec, null, 2)}\n`);
export const clearRunnerError = (s: string): Promise<void> => rm(runnerErrorPath(s), { force: true }).catch(() => {});

const DAY_MS = 24 * 60 * 60 * 1000;
const STAGE_DIR_RE = /^stage-[0-9a-f]{12}-s\d+-t\d+-i\d+-[0-9a-f]{8}$/;
const LAUNCH_FILE_RE = /^launch-[0-9a-f]{12}\.(?:log|step|ok|held)$/;
const TMP_ENTRY_RE = /^(?:\.tmp-\d+-[0-9a-f]{12}|\.[\w.-]+\.\d+\.[0-9a-f]{12}\.tmp)$/;

async function isRealDir(dir: string): Promise<boolean> {
  try { const st = await lstat(dir); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}

export async function sweepDebris(stateDir: string, maxAgeMs = DAY_MS): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  const sweep = async (
    dir: string,
    pattern: RegExp,
    kind: "dir" | "file" | "any",
    checkAge: boolean,
  ): Promise<void> => {
    if (!(await isRealDir(dir))) return;
    let names: string[];
    try { names = await readdir(dir); } catch { return; }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const full = join(dir, name);
      let st;
      try { st = await lstat(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (kind === "dir" && !st.isDirectory()) continue;
      if (kind === "file" && !st.isFile()) continue;
      if (checkAge && st.mtimeMs >= cutoff) continue;
      await (st.isFile() ? unlink(full) : rm(full, { recursive: true, force: true })).catch(() => {});
    }
  };
  await sweep(workRoot(stateDir), STAGE_DIR_RE, "dir", false);
  await sweep(launchesRoot(stateDir), LAUNCH_FILE_RE, "file", true);
  if (await isRealDir(jobsRoot(stateDir))) {
    await sweep(jobsRoot(stateDir), TMP_ENTRY_RE, "any", true);
    for (const jobId of await listJobIds(stateDir)) {
      await sweep(jobDir(stateDir, jobId), TMP_ENTRY_RE, "any", true);
    }
  }
}

export function sha256File(
  filePath: string,
  options?: { deadlineMs?: number; signal?: AbortSignal; maxBytes?: number },
): Promise<{ sha256: string; bytes: number }> {
  return new Promise((res, rej) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stream: ReturnType<typeof createReadStream> | null = null;
    const finish = (err?: Error, value?: { sha256: string; bytes: number }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      if (err) { stream?.destroy(); rej(err); }
      else res(value!);
    };
    const onAbort = (): void => finish(new Error("File hash cancelled"));
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    if (options?.signal?.aborted) return onAbort();
    if (options?.deadlineMs !== undefined) {
      const rem = options.deadlineMs - Date.now();
      if (rem <= 0) return finish(new Error("File hash timed out"));
      timer = setTimeout(() => finish(new Error("File hash timed out")), rem);
      timer.unref();
    }
    const hash = createHash("sha256");
    let bytes = 0;
    stream = createReadStream(filePath);
    stream.on("data", (c: Buffer | string) => {
      const b = typeof c === "string" ? Buffer.from(c) : c;
      bytes += b.length;
      if (options?.maxBytes !== undefined && bytes > options.maxBytes) {
        return finish(new Error(`File exceeds maximum size of ${options.maxBytes} bytes`));
      }
      hash.update(b);
    });
    stream.on("error", (err) => finish(err));
    stream.on("end", () => finish(undefined, { sha256: hash.digest("hex"), bytes }));
  });
}

export async function readLogTail(filePath: string, maxChars: number): Promise<string> {
  let info;
  try { info = await stat(filePath); } catch { return ""; }
  if (info.size === 0) return "";
  const start = Math.max(0, info.size - maxChars * 4);
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(info.size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    return buf.subarray(0, bytesRead).toString("utf8").slice(-maxChars);
  } finally { await fh.close(); }
}

export async function listTryNumbers(dir: string): Promise<number[]> {
  try {
    return (await readdir(dir)).flatMap((n) => {
      const m = /^try-(\d+)$/.exec(n);
      return m ? [Number(m[1])] : [];
    }).sort((a, b) => a - b);
  } catch { return []; }
}

export async function listJobAttempts(stateDir: string, jobId: string): Promise<AttemptEntry[]> {
  let entries;
  try { entries = await readdir(jobDir(stateDir, jobId), { withFileTypes: true }); } catch { return []; }
  const nums = entries.filter((e) => e.isDirectory() && /^\d+$/.test(e.name)).map((e) => Number(e.name)).sort((a, b) => a - b);
  const out: AttemptEntry[] = [];
  for (const num of nums) {
    const dir = join(jobDir(stateDir, jobId), String(num));
    let spec: AttemptSpec;
    try { spec = JSON.parse(await readFile(attemptPath(dir, "spec.json"), "utf8")) as AttemptSpec; } catch { continue; }
    let signedReceipt: SignedReceipt | null = null;
    let receipt: Receipt | null = null;
    try {
      signedReceipt = JSON.parse(await readFile(attemptPath(dir, "receipt.json"), "utf8")) as SignedReceipt;
      receipt = JSON.parse(Buffer.from(signedReceipt.payload, "base64").toString("utf8")) as Receipt;
    } catch { signedReceipt = null; receipt = null; }
    out.push({ dirNumber: num, dirPath: dir, spec, signedReceipt, receipt, tries: await listTryNumbers(dir), cancelRequested: existsSync(attemptPath(dir, "cancel.req")), cancelled: existsSync(attemptPath(dir, "cancelled")) });
  }
  return out;
}

export function flattenAttemptSlots(entries: AttemptEntry[]): AttemptSlot[] {
  const slots: AttemptSlot[] = [];
  let attempt = 0;
  for (const entry of entries) {
    if (entry.tries.length === 0) slots.push({ attempt: ++attempt, entry, tryNum: null, isLastTry: true });
    else entry.tries.forEach((tryNum, i) => slots.push({ attempt: ++attempt, entry, tryNum, isLastTry: i === entry.tries.length - 1 }));
  }
  return slots;
}

export async function listJobIds(stateDir: string): Promise<string[]> {
  try { return (await readdir(jobsRoot(stateDir), { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name); }
  catch { return []; }
}

export async function deriveJobStatus(stateDir: string, jobId: string, activeJob: ActiveJob | null, runnerError?: string): Promise<JobStatus | null> {
  const entries = await listJobAttempts(stateDir, jobId);
  if (entries.length === 0) return null;
  const slots = flattenAttemptSlots(entries);
  const summaries: AttemptSummary[] = [];
  for (const slot of slots) {
    const e = slot.entry;
    const running = activeJob?.jobId === jobId && activeJob.attempt === e.dirNumber;
    let logBytes: number | undefined;
    if (slot.tryNum !== null) try { logBytes = (await stat(tryLogPath(e.dirPath, slot.tryNum))).size; } catch {}
    if (slot.isLastTry && e.receipt) {
      summaries.push({ attempt: slot.attempt, outcome: e.receipt.outcome, startedAt: e.receipt.startedAt, finishedAt: e.receipt.finishedAt, hasReceipt: true, logBytes: e.receipt.log.bytes });
    } else {
      const outcome = slot.isLastTry && e.cancelled ? "cancelled" : slot.isLastTry && running ? "running" : slot.tryNum !== null ? "abandoned" : "queued";
      summaries.push({ attempt: slot.attempt, outcome, startedAt: e.spec.queuedAt, hasReceipt: false, logBytes });
    }
  }
  const latest = entries[entries.length - 1];
  const running = activeJob?.jobId === jobId && activeJob.attempt === latest.dirNumber;
  const state: JobState = latest.receipt ? "finished" : latest.cancelled ? "cancelled" : running ? "running" : "queued";
  return {
    id: latest.spec.id, worker: latest.spec.worker, repository: latest.spec.repository, commit: latest.spec.commit,
    contract: latest.spec.contract, state, outcome: latest.receipt ? latest.receipt.outcome : null,
    attempt: slots[slots.length - 1].attempt, queuedAt: latest.spec.queuedAt,
    startedAt: latest.receipt ? latest.receipt.startedAt : (running ? latest.spec.queuedAt : null),
    finishedAt: latest.receipt ? latest.receipt.finishedAt : null, attempts: summaries,
    ...(state === "queued" && runnerError ? { runnerError } : {}),
  };
}

export async function waitForJobChange(
  stateDir: string, jobId: string, checkStatus: () => Promise<JobStatus>,
  predicate: (status: JobStatus) => boolean, options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<JobStatus> {
  if (options?.signal?.aborted) throw new Error("Wait aborted");
  const initial = await checkStatus();
  if (predicate(initial)) return initial;
  return new Promise((res, rej) => {
    let settled = false;
    let busy = false;
    let watcher: ReturnType<typeof watch> | null = null;
    const cleanup = (): void => { watcher?.close(); clearInterval(poll); if (timeout) clearTimeout(timeout); options?.signal?.removeEventListener("abort", onAbort); };
    const fail = (err: Error): void => { if (!settled) { settled = true; cleanup(); rej(err); } };
    const onAbort = (): void => fail(new Error("Wait aborted"));
    const check = async (): Promise<void> => {
      if (settled || busy) return;
      busy = true;
      try { const st = await checkStatus(); if (predicate(st) && !settled) { settled = true; cleanup(); res(st); } }
      catch (err) { fail(err instanceof Error ? err : new Error(String(err))); }
      finally { busy = false; }
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = options?.timeoutMs !== undefined
      ? setTimeout(() => fail(new Error(`Timed out waiting for job ${jobId} after ${options.timeoutMs}ms`)), options.timeoutMs) : null;
    timeout?.unref();
    try { watcher = watch(jobDir(stateDir, jobId), () => { void check(); }); watcher.on("error", () => {}); } catch {}
    const poll = setInterval(() => { void check(); }, 50);
    poll.unref();
    void check();
  });
}
