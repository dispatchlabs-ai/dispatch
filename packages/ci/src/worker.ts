import { execFile, spawn } from "node:child_process";
import { createPrivateKey, randomBytes, type KeyObject } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, openSync, readFileSync } from "node:fs";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import {
  buildJobContract, findRepository, loadConfig, parseMemoryLimitBytes, type ResolvedWorkerConfig,
} from "./config.js";
import { acquireRunnerLock, queryRunner, type ActiveJob } from "./lock.js";
import {
  buildEvidence, computeCheckIdentity, computeJobId, EVIDENCE_LOG_TAIL_CHARS,
  sha256Hex, signReceipt, type Outcome, type Receipt, type SignedReceipt, type StageResult,
} from "./receipt.js";
import {
  BoundedLogWriter, runSandboxedStage, UnpackInterruptedError, unpackVerifiedPack, verifyCheckFiles,
} from "./sandbox.js";
import {
  attemptPath, clearRunnerError, createAttemptDirAtomic, deriveJobStatus, ensureDir,
  flattenAttemptSlots, launchesRoot, listJobAttempts, listJobIds, listTryNumbers, readLogTail,
  readRunnerError, sha256File, sweepDebris, tryLogPath, tryMarkerPath, waitForJobChange, workRoot,
  writeFileAtomic, writeFileExclusiveAtomic, writeRunnerError,
  type AttemptEntry, type AttemptSpec, type JobStatus,
} from "./storage.js";

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DEFAULT_COMMAND: readonly string[] = ["dispatch-ci"];
const LAUNCH_ID_ENV = "DISPATCH_CI_LAUNCH_ID";
const INITIAL_RETRY_MS = 200;
const MAX_RETRY_MS = 30_000;

export interface SubmitInput { repository: string; commit: string; pack: Uint8Array | string; packSha256: string; retry?: boolean }
export interface WaitOptions {
  signal?: AbortSignal; timeoutMs?: number;
  ensureRunner?: () => Promise<{ error?: string }>; onRunnerError?: (error: string) => void;
}
export interface AttemptSelectOptions { attempt?: number }
export interface RunOptions {
  signal?: AbortSignal; once?: boolean;
  /** Called before each setup step with its name, then once with "ready". */
  onStep?: (step: string) => void;
  onBeforeRelease?: () => Promise<void> | void;
}
export interface RunResult { acquired: boolean; ran: number }
export interface EnsureRunnerOptions { configPath: string; command?: readonly string[]; readyTimeoutMs?: number }
export interface EnsureRunnerResult { ready: boolean; error?: string }

const launchFile = (state: string, launchId: string, ext: "log" | "step" | "ok" | "held"): string =>
  join(launchesRoot(state), `launch-${launchId}.${ext}`);

function resolveExecutable(bin: string): string | null {
  const ok = (p: string): boolean => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };
  if (bin.includes("/")) return ok(bin) ? resolve(bin) : null;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && ok(join(dir, bin))) return join(dir, bin);
  }
  return null;
}

export async function ensureDetachedRunner(config: ResolvedWorkerConfig, options: EnsureRunnerOptions): Promise<EnsureRunnerResult> {
  if ((await queryRunner(config.state, { wake: true })).alive) return { ready: true };
  const launchId = randomBytes(6).toString("hex");
  const notReady = async (error: string): Promise<EnsureRunnerResult> => {
    await writeRunnerError(config.state, { error, at: Date.now(), launchId }).catch(() => {});
    return { ready: false, error };
  };
  const cmd = options.command ?? DEFAULT_COMMAND;
  if (cmd.length === 0 || cmd[0].trim().length === 0) throw new Error("EnsureRunnerOptions.command must be non-empty");
  const resolvedBin = resolveExecutable(cmd[0]);
  if (!resolvedBin) return notReady(`CI command "${cmd[0]}" was not found (ensure it is on PATH or pass command: [...])`);
  if (config.runnerLimits && (!config.useSystemdRun || process.platform !== "linux")) {
    return notReady("Runner cannot start: configured runnerLimits require systemd-run --user on Linux.");
  }

  await ensureDir(launchesRoot(config.state));
  const launchLog = launchFile(config.state, launchId, "log");
  const readyFile = launchFile(config.state, launchId, "ok");
  const heldFile = launchFile(config.state, launchId, "held");
  // Finding another runner holding the lock is not a failure, so it is returned but never recorded.
  const held = async (): Promise<EnsureRunnerResult | null> => {
    const step = await readFile(heldFile, "utf8").catch(() => null);
    return step === null ? null : { ready: false, ...(step ? { error: `Runner is still starting: ${step}` } : {}) };
  };
  const configPath = resolve(options.configPath);
  const spawnState: { err: Error | null } = { err: null };

  const systemdErr = config.useSystemdRun && process.platform === "linux"
    ? await new Promise<string | null>((res) => {
        const seg = config.worker.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "worker";
        execFile("systemd-run", [
          "--user", "--collect", "--no-block", `--unit=dispatch-ci-${seg}-${launchId}`,
          "-p", `StandardOutput=file:${launchLog}`, "-p", `StandardError=file:${launchLog}`,
          ...(config.runnerLimits?.cpuQuota ? ["-p", `CPUQuota=${config.runnerLimits.cpuQuota}`] : []),
          ...(config.runnerLimits?.memoryMax ? ["-p", `MemoryMax=${config.runnerLimits.memoryMax}`] : []),
          `--setenv=PATH=${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
          `--setenv=${LAUNCH_ID_ENV}=${launchId}`,
          "--", resolvedBin, ...cmd.slice(1), "run", "--config", configPath,
        ], { timeout: 5000 }, (err, _o, stderr) => res(err ? (stderr?.trim() || err.message) : null));
      })
    : "systemd-run disabled or unavailable";

  if (systemdErr !== null) {
    if (config.runnerLimits) return notReady(`Runner cannot start with required runnerLimits via systemd-run: ${systemdErr}`);
    const fd = openSync(launchLog, "w", 0o600);
    try {
      const child = spawn(resolvedBin, [...cmd.slice(1), "run", "--config", configPath], {
        detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, [LAUNCH_ID_ENV]: launchId },
      });
      child.once("error", (err) => { spawnState.err = err; });
      child.unref();
    } finally { closeSync(fd); }
  }

  const deadline = Date.now() + (options.readyTimeoutMs ?? 2000);
  try {
    while (Date.now() < deadline) {
      if (spawnState.err) return await notReady(`Runner did not start: ${spawnState.err.message}`);
      if ((await queryRunner(config.state, { timeoutMs: 50 })).alive || existsSync(readyFile)) return { ready: true };
      const recErr = await readRunnerError(config.state);
      if (recErr && recErr.launchId === launchId) return { ready: false, error: recErr.error };
      const other = await held();
      if (other) return other;
      await new Promise<void>((r) => setTimeout(r, 15));
    }
    const step = await readFile(launchFile(config.state, launchId, "step"), "utf8").catch(() => "");
    if (step) return await notReady(`Runner did not finish starting: ${step}`);
    const tail = (await readLogTail(launchLog, 1000)).trim();
    const other = await held(); // Last: the runner records this before it prints anything.
    if (other) return other;
    return await notReady(tail ? `Runner did not start: ${tail}` : "Runner did not start");
  } finally {
    await rm(readyFile, { force: true }).catch(() => {});
    await rm(heldFile, { force: true }).catch(() => {});
    await rm(launchLog, { force: true }).catch(() => {});
  }
}

function verifyKernelLimits(limits: { cpuQuota?: string; memoryMax?: string }): string | null {
  if (process.platform !== "linux") return "Recorded CPU/memory limits cannot be verified on non-Linux hosts.";
  let cgDir: string;
  try {
    const rel = readFileSync("/proc/self/cgroup", "utf8").split(/\r?\n/).find((l) => l.startsWith("0::"))?.slice(3).trim();
    if (!rel) return "Recorded CPU/memory limits require cgroup v2 enforcement.";
    cgDir = `/sys/fs/cgroup${rel}`;
  } catch { return "Recorded CPU/memory limits cannot be read from /proc/self/cgroup."; }
  if (limits.cpuQuota) {
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(limits.cpuQuota.trim());
    try {
      const [q, p] = readFileSync(`${cgDir}/cpu.max`, "utf8").trim().split(/\s+/);
      if (!q || q === "max" || !p || (pct && Math.abs(Number(q) / Number(p) - Number(pct[1]) / 100) > 0.02)) {
        return `Recorded CPU limit (${limits.cpuQuota}) is not enforced in cgroup (${q ?? "none"} ${p ?? ""}).`;
      }
    } catch { return `Recorded CPU limit (${limits.cpuQuota}) could not be verified in cgroup.`; }
  }
  if (limits.memoryMax) {
    try {
      const actual = readFileSync(`${cgDir}/memory.max`, "utf8").trim();
      if (actual === "max" || BigInt(actual) > parseMemoryLimitBytes(limits.memoryMax)) {
        return `Recorded memory limit (${limits.memoryMax}) is not enforced in cgroup (${actual}).`;
      }
    } catch (err) { return `Recorded memory limit (${limits.memoryMax}) could not be verified: ${err instanceof Error ? err.message : String(err)}`; }
  }
  return null;
}

function findEnvironmentMismatch(spec: AttemptSpec, config: ResolvedWorkerConfig): string | null {
  const byName = new Map(config.tools.map((t) => [t.name, t]));
  for (const tool of spec.tools) {
    const cur = byName.get(tool.name);
    if (!cur) return `Recorded tool "${tool.name}" is no longer configured on this worker.`;
    if (cur.path !== tool.path || cur.version !== tool.version) return `Recorded tool "${tool.name}" (${tool.version} at ${tool.path}) does not match worker config (${cur.version} at ${cur.path}).`;
    if (!existsSync(tool.path)) return `Recorded tool "${tool.name}" path does not exist: ${tool.path}.`;
  }
  return spec.contract.limits ? verifyKernelLimits(spec.contract.limits) : null;
}

export class CiWorker {
  readonly config: ResolvedWorkerConfig;
  constructor(config: ResolvedWorkerConfig) { this.config = config; }
  static async fromConfigFile(configPath: string): Promise<CiWorker> { return new CiWorker(await loadConfig(configPath)); }

  async submit(input: SubmitInput): Promise<JobStatus> {
    const repo = findRepository(this.config, input.repository);
    if (!HEX40.test(input.commit)) throw new Error(`Invalid commit SHA: ${input.commit}`);
    if (!HEX64.test(input.packSha256)) throw new Error(`Invalid pack SHA-256: ${input.packSha256}`);
    const packBytes = typeof input.pack === "string" ? await readFile(input.pack) : input.pack;
    if (sha256Hex(packBytes) !== input.packSha256) throw new Error("Pack SHA-256 mismatch");

    const contract = buildJobContract(repo, this.config);
    const id = computeJobId({ worker: this.config.worker, repository: repo.name, commit: input.commit, contract });
    const existing = await listJobAttempts(this.config.state, id);
    let nextDir = 1;
    if (existing.length > 0) {
      const latest = existing[existing.length - 1];
      if (!latest.receipt && !latest.cancelled) {
        await queryRunner(this.config.state, { wake: true }).catch(() => {});
        return this.status(id);
      }
      const retryable = latest.cancelled || latest.receipt?.outcome === "timeout" || latest.receipt?.outcome === "infrastructure";
      if (!retryable || input.retry !== true) return this.status(id);
      nextDir = latest.dirNumber + 1;
    }

    const spec: AttemptSpec = {
      version: 1, id, worker: this.config.worker, repository: repo.name, commit: input.commit,
      attempt: nextDir, packSha256: input.packSha256, contract,
      tools: this.config.tools.map((t) => ({ ...t })), bwrap: this.config.bwrap,
      maxAttempts: this.config.maxAttempts, queuedAt: Date.now(),
    };
    await createAttemptDirAtomic(this.config.state, id, nextDir, spec, packBytes);
    await queryRunner(this.config.state, { wake: true }).catch(() => {});
    return this.status(id);
  }

  async status(jobId: string): Promise<JobStatus> {
    const live = await queryRunner(this.config.state);
    const runnerError = live.alive ? undefined : (await readRunnerError(this.config.state))?.error;
    const st = await deriveJobStatus(this.config.state, jobId, live.alive ? live.activeJob : null, runnerError);
    if (!st) throw new Error(`Job not found: ${jobId}`);
    return st;
  }

  async wait(jobId: string, options?: WaitOptions): Promise<JobStatus> {
    let nextEnsureAt = 0;
    let pauseMs = INITIAL_RETRY_MS;
    let lastErr: string | undefined;
    const report = (err?: string): void => { if (err && err !== lastErr) { lastErr = err; options?.onRunnerError?.(err); } };
    const check = async (): Promise<JobStatus> => {
      let st = await this.status(jobId);
      if (st.state === "running") { pauseMs = INITIAL_RETRY_MS; nextEnsureAt = 0; }
      report(st.runnerError);
      if (st.state === "queued" && options?.ensureRunner && Date.now() >= nextEnsureAt) {
        nextEnsureAt = Date.now() + pauseMs;
        pauseMs = Math.min(MAX_RETRY_MS, pauseMs * 2);
        const launched = await options.ensureRunner().catch(() => null);
        st = await this.status(jobId);
        report(st.runnerError ?? (st.state === "queued" ? launched?.error : undefined));
      }
      return st;
    };
    try {
      return await waitForJobChange(this.config.state, jobId, check, (s) => s.state === "finished" || s.state === "cancelled", options);
    } catch (err) {
      if (lastErr && err instanceof Error && err.message.startsWith("Timed out waiting")) {
        throw new Error(`${err.message} (last runner error: ${lastErr})`);
      }
      throw err;
    }
  }

  async receipt(jobId: string, options?: AttemptSelectOptions): Promise<SignedReceipt | null> {
    const entries = await listJobAttempts(this.config.state, jobId);
    if (entries.length === 0) throw new Error(`Job not found: ${jobId}`);
    if (options?.attempt !== undefined) {
      const slot = flattenAttemptSlots(entries).find((s) => s.attempt === options.attempt);
      return slot?.isLastTry ? (slot.entry.signedReceipt ?? null) : null;
    }
    return [...entries].reverse().find((e) => e.signedReceipt)?.signedReceipt ?? null;
  }

  async log(jobId: string, options?: AttemptSelectOptions): Promise<string | null> {
    const entries = await listJobAttempts(this.config.state, jobId);
    if (entries.length === 0) throw new Error(`Job not found: ${jobId}`);
    const slots = flattenAttemptSlots(entries);
    for (const s of options?.attempt !== undefined ? slots.filter((x) => x.attempt === options.attempt) : [...slots].reverse()) {
      if (s.tryNum !== null) try { return await readFile(tryLogPath(s.entry.dirPath, s.tryNum), "utf8"); } catch {}
    }
    return null;
  }

  async cancel(jobId: string): Promise<JobStatus> {
    const entries = await listJobAttempts(this.config.state, jobId);
    if (entries.length === 0) throw new Error(`Job not found: ${jobId}`);
    const latest = entries[entries.length - 1];
    if (latest.receipt || latest.cancelled) return this.status(jobId);
    await writeFileAtomic(attemptPath(latest.dirPath, "cancel.req"), `${Date.now()}\n`);
    return waitForJobChange(this.config.state, jobId, async () => {
      const q = await queryRunner(this.config.state, { wake: true });
      if (!q.alive) {
        const lock = await acquireRunnerLock(this.config.state, () => {}, () => ({ ready: false, activeJob: null }));
        if (lock) {
          try {
            if (!existsSync(attemptPath(latest.dirPath, "receipt.json")) && !existsSync(attemptPath(latest.dirPath, "cancelled"))) {
              await writeFileExclusiveAtomic(attemptPath(latest.dirPath, "cancelled"), `${Date.now()}\n`);
            }
          } finally { await lock.release(); }
        }
      }
      const st = await deriveJobStatus(this.config.state, jobId, q.alive ? q.activeJob : null);
      if (!st) throw new Error(`Job not found: ${jobId}`);
      return st;
    }, (st) => st.state === "cancelled" || st.state === "finished", { timeoutMs: 15_000 });
  }

  async run(options?: RunOptions): Promise<RunResult> {
    const once = options?.once ?? true;
    const signal = options?.signal;
    const launchId = process.env[LAUNCH_ID_ENV];
    let ready = false;
    let activeJob: ActiveJob | null = null;
    let currentStep: string | undefined;
    const state = (): { ready: boolean; activeJob: ActiveJob | null; step?: string } => ({ ready, activeJob, step: currentStep });
    let woken = false;
    const wakeListeners = new Set<() => void>();
    const onWake = (): void => { woken = true; for (const fn of wakeListeners) fn(); };

    let lock = await acquireRunnerLock(this.config.state, onWake, state);
    if (!lock) {
      const holder = await queryRunner(this.config.state, { wake: true, timeoutMs: 200 });
      if (launchId) await writeFileAtomic(launchFile(this.config.state, launchId, "held"), holder.step ?? "");
      return { acquired: false, ran: 0 };
    }

    const step = async (name: string): Promise<void> => {
      if (launchId) await writeFile(launchFile(this.config.state, launchId, "step"), name, { mode: 0o600 });
      currentStep = name;
      options?.onStep?.(name);
    };
    let ran = 0;
    try {
      let privateKey: KeyObject;
      try {
        await step("reading keyFile");
        privateKey = createPrivateKey(await readFile(this.config.keyFile, "utf8"));
        if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 private key");
        await step("preparing work directory");
        await ensureDir(workRoot(this.config.state));
        await step("sweeping debris");
        await sweepDebris(this.config.state);
        await step("clearing startup error");
        await clearRunnerError(this.config.state);
        if (launchId) await rename(launchFile(this.config.state, launchId, "step"), launchFile(this.config.state, launchId, "ok"));
      } catch (err) {
        await writeRunnerError(this.config.state, { error: `Runner failed to start: ${err instanceof Error ? err.message : String(err)}`, at: Date.now(), launchId }).catch(() => {});
        if (launchId) await rm(launchFile(this.config.state, launchId, "step"), { force: true }).catch(() => {});
        throw err;
      }
      ready = true;
      currentStep = undefined;
      options?.onStep?.("ready");
      while (!signal?.aborted) {
        woken = false;
        const next = await this.pickNext();
        if (next) {
          activeJob = { jobId: next[next.length - 1].spec.id, attempt: next[next.length - 1].dirNumber };
          try { if (await this.executeAttempt(next, privateKey, wakeListeners, signal)) ran += 1; }
          finally { activeJob = null; }
          continue;
        }
        if (once) {
          if (woken) continue;
          lock.beginShutdown();
          if (options?.onBeforeRelease) await options.onBeforeRelease();
          await lock.release();
          lock = null;
          // Scan once more AFTER releasing the lock so any job queued before release is never stranded.
          if (!(await this.pickNext())) break;
          lock = await acquireRunnerLock(this.config.state, onWake, state);
          if (!lock) break;
          continue;
        }
        await new Promise<void>((res) => {
          if (woken || signal?.aborted) return res();
          const finish = (): void => { clearTimeout(t); wakeListeners.delete(finish); signal?.removeEventListener("abort", finish); res(); };
          wakeListeners.add(finish);
          signal?.addEventListener("abort", finish, { once: true });
          const t = setTimeout(finish, 250);
          t.unref();
        });
      }
    } finally { ready = false; activeJob = null; if (lock) await lock.release(); }
    return { acquired: true, ran };
  }

  private async pickNext(): Promise<AttemptEntry[] | null> {
    const pending: AttemptEntry[][] = [];
    for (const jobId of await listJobIds(this.config.state)) {
      const entries = await listJobAttempts(this.config.state, jobId);
      const latest = entries[entries.length - 1];
      if (latest && !latest.receipt && !latest.cancelled) pending.push(entries);
    }
    pending.sort((a, b) => a[a.length - 1].spec.queuedAt - b[b.length - 1].spec.queuedAt || (a[a.length - 1].spec.id < b[b.length - 1].spec.id ? -1 : 1));
    return pending[0] ?? null;
  }

  private async writeSignedReceipt(
    entry: AttemptEntry, attemptNumber: number, privateKey: KeyObject, logPath: string, truncated: boolean,
    data: { tree: string; checkSources: Record<string, string>; outcome: Outcome; stages: StageResult[]; evidence: string; startedAt: number; finishedAt: number },
  ): Promise<void> {
    const digest = await sha256File(logPath);
    const receipt: Receipt = {
      version: 1, worker: entry.spec.worker, repository: entry.spec.repository, commit: entry.spec.commit,
      tree: data.tree, checkIdentity: computeCheckIdentity(entry.spec.contract, data.checkSources),
      checkSources: data.checkSources, outcome: data.outcome, stages: data.stages,
      evidence: data.outcome === "passed" ? "" : data.evidence,
      log: { sha256: digest.sha256, bytes: digest.bytes, ...(truncated ? { truncated: true } : {}) },
      attempt: attemptNumber, startedAt: data.startedAt, finishedAt: Math.max(data.startedAt, data.finishedAt),
    };
    await writeFileExclusiveAtomic(attemptPath(entry.dirPath, "receipt.json"), `${JSON.stringify(signReceipt(receipt, privateKey), null, 2)}\n`);
  }

  private async executeAttempt(
    entries: AttemptEntry[], privateKey: KeyObject,
    wakeListeners: Set<() => void>, runnerSignal?: AbortSignal,
  ): Promise<boolean> {
    const entry = entries[entries.length - 1];
    const { dirPath, spec } = entry;
    const cancelReqPath = attemptPath(dirPath, "cancel.req");
    if (existsSync(attemptPath(dirPath, "receipt.json")) || existsSync(attemptPath(dirPath, "cancelled"))) return false;
    if (existsSync(cancelReqPath)) { await writeFileExclusiveAtomic(attemptPath(dirPath, "cancelled"), `${Date.now()}\n`); return false; }

    const priorSlots = flattenAttemptSlots(entries.slice(0, -1)).length;
    const existingTries = await listTryNumbers(dirPath);
    if (existingTries.length >= spec.maxAttempts) {
      const logPath = tryLogPath(dirPath, existingTries[existingTries.length - 1] ?? 1);
      const fh = await open(logPath, "a", 0o600);
      try { await fh.sync(); } finally { await fh.close(); }
      const finishedAt = Date.now();
      const attemptNum = priorSlots + existingTries.length;
      await this.writeSignedReceipt(entry, attemptNum, privateKey, logPath, false, {
        tree: "", checkSources: {}, outcome: "infrastructure", stages: [],
        startedAt: Math.min(spec.queuedAt, finishedAt), finishedAt,
        evidence: buildEvidence({
          outcome: "infrastructure",
          reason: `Worker died before completing attempt ${attemptNum} (reached maxAttempts=${spec.maxAttempts}).`,
          logTail: await readLogTail(logPath, EVIDENCE_LOG_TAIL_CHARS),
        }),
      });
      return true;
    }

    const tryNum = existingTries.length + 1;
    const attemptNum = priorSlots + tryNum;
    const startedAt = Date.now();
    await writeFileExclusiveAtomic(tryMarkerPath(dirPath, tryNum), `${startedAt}\n`);
    const logPath = tryLogPath(dirPath, tryNum);
    const logWriter = new BoundedLogWriter(logPath, spec.contract.maxLogBytes);
    await logWriter.open();

    const cancelCtrl = new AbortController();
    const checkCancel = (): void => { if (runnerSignal?.aborted || existsSync(cancelReqPath)) cancelCtrl.abort(); };
    wakeListeners.add(checkCancel);
    const onAbort = (): void => cancelCtrl.abort();
    runnerSignal?.addEventListener("abort", onAbort, { once: true });
    const cancelPoll = setInterval(checkCancel, 50);
    cancelPoll.unref();

    let tree = "";
    let checkSources: Record<string, string> = {};
    const stages: StageResult[] = [];
    let outcome: Outcome = "passed";
    let evidence = "";
    let abortKind: "none" | "user" | "runner" = "none";
    const recordAbort = (): boolean => {
      checkCancel();
      if (!cancelCtrl.signal.aborted && !existsSync(cancelReqPath)) return false;
      abortKind = existsSync(cancelReqPath) ? "user" : "runner";
      return true;
    };
    const failWith = async (outOutcome: Outcome, line: string, evInput: Parameters<typeof buildEvidence>[0]): Promise<void> => {
      if (line) await logWriter.writeWorker(line);
      await logWriter.flush();
      outcome = outOutcome;
      evidence = buildEvidence({ ...evInput, outcome: outOutcome });
    };
    const handleInterrupt = async (err: UnpackInterruptedError, step: string): Promise<void> => {
      if (err.kind === "cancelled" || recordAbort()) {
        await logWriter.writeWorker(`\n${step} cancelled.\n`);
        abortKind = existsSync(cancelReqPath) ? "user" : "runner";
      } else {
        await failWith("timeout", `\nTimed out during ${step} after ${spec.contract.timeoutMs}ms.\n`, {
          outcome: "timeout", command: step, timeoutMs: spec.contract.timeoutMs, logTail: await readLogTail(logPath, EVIDENCE_LOG_TAIL_CHARS),
        });
      }
    };

    try {
      const mismatch = recordAbort() ? null : findEnvironmentMismatch(spec, this.config);
      if (mismatch) await failWith("infrastructure", `Infrastructure error: ${mismatch}\n`, { outcome: "infrastructure", reason: mismatch });
      const deadlineMs = Date.now() + spec.contract.timeoutMs;
      for (let idx = 0; abortKind === "none" && outcome === "passed" && idx < spec.contract.checks.length; idx++) {
        if (recordAbort()) break;
        const command = spec.contract.checks[idx];
        const stageDir = join(workRoot(this.config.state), `stage-${spec.id.slice(0, 12)}-s${entry.dirNumber}-t${tryNum}-i${idx}-${randomBytes(4).toString("hex")}`);
        await ensureDir(stageDir);
        let step: "unpack" | "verify" = "unpack";
        try {
          let checkoutDir: string;
          try {
            const unpacked = await unpackVerifiedPack(attemptPath(dirPath, "pack.pack"), spec.packSha256, spec.commit, stageDir, { deadlineMs, signal: cancelCtrl.signal });
            checkoutDir = unpacked.checkoutDir;
            if (idx === 0) tree = unpacked.tree;
            if (idx === 0) {
              step = "verify";
              const verified = await verifyCheckFiles(checkoutDir, spec.contract.checks, { deadlineMs, signal: cancelCtrl.signal });
              checkSources = verified.checkSources;
              if (!verified.ok) { await failWith("setup", `Setup error: ${verified.reason}\n`, { outcome: "setup", reason: verified.reason }); break; }
            }
          } catch (err) {
            if (err instanceof UnpackInterruptedError) { await handleInterrupt(err, step); break; }
            if (step === "unpack") {
              const msg = err instanceof Error ? err.message : String(err);
              await failWith("infrastructure", `Unpack failed: ${msg}\n`, { outcome: "infrastructure", reason: `Pack unpack failed: ${msg}` });
              break;
            }
            throw err;
          }
          await logWriter.writeWorker(`\nRunning ${command}\n`);
          await logWriter.flush();
          const res = await runSandboxedStage({
            bwrap: spec.bwrap, stageDir, command, tools: spec.tools,
            nix: spec.contract.capabilities.nix, shareNet: spec.contract.capabilities.shareNet,
            onOutput: (chunk) => logWriter.writeSandbox(chunk), deadlineMs, signal: cancelCtrl.signal,
          });
          if (res.cancelled || recordAbort()) { abortKind = existsSync(cancelReqPath) ? "user" : "runner"; break; }
          if (!res.started && !res.timedOut) {
            const msg = res.errorMessage ?? "Sandbox failed to start.";
            await failWith("infrastructure", `\nInfrastructure error: ${msg}\n`, {
              outcome: "infrastructure", command, reason: `Sandbox failed to start for ${command}: ${msg}`,
              logTail: await readLogTail(logPath, EVIDENCE_LOG_TAIL_CHARS),
            });
            break;
          }
          stages.push({ command, exitCode: res.exitCode, ms: res.ms, ...(res.cause !== undefined ? { cause: res.cause } : {}) });
          if (res.timedOut || res.exitCode !== 0) {
            const outOutcome: Outcome = res.timedOut ? "timeout" : "failed";
            await failWith(outOutcome, res.timedOut ? `\nTimed out running ${command} after ${spec.contract.timeoutMs}ms.\n` : "", {
              outcome: outOutcome, command, exitCode: res.exitCode, timeoutMs: res.timedOut ? spec.contract.timeoutMs : undefined,
              cause: res.cause, logTail: await readLogTail(logPath, EVIDENCE_LOG_TAIL_CHARS),
            });
            break;
          }
        } finally { await rm(stageDir, { recursive: true, force: true }).catch(() => {}); }
      }
    } finally {
      clearInterval(cancelPoll);
      wakeListeners.delete(checkCancel);
      runnerSignal?.removeEventListener("abort", onAbort);
    }

    const { truncated } = await logWriter.finalize();
    if (abortKind === "user") { await writeFileExclusiveAtomic(attemptPath(dirPath, "cancelled"), `${Date.now()}\n`); return true; }
    if (abortKind === "runner") return true;
    await this.writeSignedReceipt(entry, attemptNum, privateKey, logPath, truncated, {
      tree, checkSources, outcome, stages, evidence, startedAt, finishedAt: Date.now(),
    });
    return true;
  }
}
