import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream, createWriteStream, existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ResolvedTool } from "./config.js";
import { ensureDir, fsyncDir, sha256File } from "./storage.js";

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_REPORT_BYTES = 64 * 1024;
export const MAX_CHECK_SCRIPT_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 120_000;

export interface PackResult { packPath: string; packSha256: string; bytes: number }
export interface UnpackResult { checkoutDir: string; tree: string }
export interface UnpackOptions { deadlineMs?: number; signal?: AbortSignal }
export class UnpackInterruptedError extends Error {
  constructor(readonly kind: "timeout" | "cancelled", message: string) { super(message); }
}
export type CheckFilesVerification =
  | { ok: true; checkSources: Record<string, string> }
  | { ok: false; checkSources: Record<string, string>; reason: string };
export interface SandboxStageOptions {
  bwrap: string; stageDir: string; command: string; tools: ResolvedTool[];
  nix: boolean; shareNet: boolean; onOutput: (chunk: Buffer) => void; deadlineMs: number; signal?: AbortSignal;
}
export class BoundedLogWriter {
  private chain: Promise<void> = Promise.resolve();
  private sandboxBytes = 0;
  private droppedBytes = 0;
  private fh: Awaited<ReturnType<typeof open>> | null = null;
  private closed = false;
  constructor(private readonly filePath: string, private readonly maxBytes: number) {}
  async open(): Promise<void> { this.fh = await open(this.filePath, "w", 0o600); }
  writeWorker(text: string): Promise<void> { return this.enqueue(Buffer.from(text, "utf8")); }
  writeSandbox(chunk: Buffer): void {
    const take = Math.min(chunk.length, Math.max(0, this.maxBytes - this.sandboxBytes));
    if (take > 0) {
      this.sandboxBytes += take;
      void this.enqueue(take === chunk.length ? chunk : chunk.subarray(0, take));
    }
    this.droppedBytes += chunk.length - take;
  }
  async flush(): Promise<void> { await this.chain; await this.fh?.sync(); }
  async finalize(): Promise<{ truncated: boolean }> {
    if (this.closed) return { truncated: this.droppedBytes > 0 };
    this.closed = true;
    if (this.droppedBytes > 0) {
      await this.enqueue(Buffer.from(`\n[dispatch-ci] output truncated at ${this.maxBytes} bytes (${this.droppedBytes} bytes omitted)\n`, "utf8"));
    }
    await this.chain;
    try { await this.fh?.sync(); } finally { await this.fh?.close().catch(() => {}); this.fh = null; }
    return { truncated: this.droppedBytes > 0 };
  }
  private enqueue(buf: Buffer): Promise<void> {
    this.chain = this.chain.then(async () => { if (this.fh) await this.fh.writeFile(buf); });
    return this.chain;
  }
}
export interface SandboxStageOutcome {
  started: boolean; exitCode: number | null; timedOut: boolean; cancelled: boolean;
  ms: number; cause?: string; errorMessage?: string;
}

const cleanGitEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
});
const gitBase = (dir: string): string[] => ["-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

function runGit(
  args: string[], env: NodeJS.ProcessEnv, opts?: { stdinFile?: string; deadlineMs?: number; signal?: AbortSignal },
): Promise<string> {
  return new Promise((res, rej) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ChildProcess | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (err?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onAbort);
      err ? rej(err) : res(stdout);
    };
    const onAbort = (): void => { child?.kill("SIGKILL"); done(new UnpackInterruptedError("cancelled", `git ${args[0] ?? ""} cancelled`)); };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts?.signal?.aborted) return onAbort();
    const limitMs = opts?.deadlineMs !== undefined ? Math.min(GIT_TIMEOUT_MS, opts.deadlineMs - Date.now()) : GIT_TIMEOUT_MS;
    if (limitMs <= 0) return done(new UnpackInterruptedError("timeout", `git ${args[0] ?? ""} timed out`));

    child = spawn("git", args, { env, stdio: [opts?.stdinFile ? "pipe" : "ignore", "pipe", "pipe"] });
    timer = setTimeout(() => {
      child?.kill("SIGKILL");
      done(opts?.deadlineMs !== undefined
        ? new UnpackInterruptedError("timeout", `git ${args.join(" ")} timed out`)
        : new Error(`git ${args.join(" ")} timed out`));
    }, Math.max(1, limitMs));
    timer.unref();
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { if (stderr.length < 4096) stderr += d.toString("utf8"); });
    child.on("error", done);
    child.on("close", (c) => done(c === 0 ? undefined : new Error(`git ${args.join(" ")} failed (exit ${c}): ${stderr.trim()}`)));
    if (opts?.stdinFile && child.stdin) {
      const stream = createReadStream(opts.stdinFile);
      stream.on("error", (err) => { child?.kill("SIGKILL"); done(err); });
      child.stdin.on("error", () => {});
      stream.pipe(child.stdin);
    }
  });
}

export async function createShallowPack(worktreePath: string, commit: string, destPackPath: string): Promise<PackResult> {
  if (!HEX40.test(commit)) throw new Error(`Invalid commit SHA: ${commit}`);
  const env = cleanGitEnv(dirname(destPackPath));
  const base = gitBase(resolve(worktreePath));
  const type = (await runGit([...base, "cat-file", "-t", commit], env)).trim();
  if (type !== "commit") throw new Error(`Object ${commit} is not a commit (found ${type})`);

  const destDir = dirname(destPackPath);
  await ensureDir(destDir);
  const tmpPath = join(destDir, `.${basename(destPackPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const hash = createHash("sha256");
  let bytes = 0;

  try {
    await new Promise<void>((res, rej) => {
      const rev = spawn("git", [...base, "rev-list", "--objects", "--no-walk", commit], { env, stdio: ["ignore", "pipe", "pipe"] });
      const pack = spawn("git", [...base, "pack-objects", "--stdout", "--quiet"], { env, stdio: ["pipe", "pipe", "pipe"] });
      const out = createWriteStream(tmpPath, { mode: 0o600 });
      let errText = "";
      let settled = false;
      let pending = 3;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rev.kill("SIGKILL");
        pack.kill("SIGKILL");
        out.destroy();
        rej(err);
      };
      const oneDone = (code?: number | null): void => {
        if (code !== undefined && code !== 0) return fail(new Error(`git pack pipeline failed (exit ${code}): ${errText.trim()}`));
        if (--pending === 0 && !settled) { settled = true; clearTimeout(timer); res(); }
      };
      const timer = setTimeout(() => fail(new Error("Creating shallow pack timed out")), GIT_TIMEOUT_MS);
      timer.unref();
      const collectErr = (d: Buffer): void => { if (errText.length < 4096) errText += d.toString("utf8"); };
      rev.stderr.on("data", collectErr); pack.stderr.on("data", collectErr);
      rev.on("error", fail); pack.on("error", fail); out.on("error", fail);
      pack.stdin.on("error", () => {});
      rev.stdout.pipe(pack.stdin);
      pack.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        hash.update(chunk);
        if (!out.write(chunk)) { pack.stdout.pause(); out.once("drain", () => pack.stdout.resume()); }
      });
      pack.stdout.on("end", () => out.end());
      rev.on("close", oneDone); pack.on("close", oneDone); out.on("close", () => oneDone());
    });
    const fh = await open(tmpPath, "r+");
    try { await fh.sync(); } finally { await fh.close(); }
    await rename(tmpPath, destPackPath);
    await fsyncDir(destDir);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return { packPath: destPackPath, packSha256: hash.digest("hex"), bytes };
}

async function hashWithInterrupt(
  filePath: string, label: string, options?: UnpackOptions & { maxBytes?: number },
): Promise<{ sha256: string; bytes: number }> {
  try {
    return await sha256File(filePath, { deadlineMs: options?.deadlineMs, signal: options?.signal, maxBytes: options?.maxBytes });
  } catch (err) {
    if (options?.signal?.aborted || (err instanceof Error && /cancel/i.test(err.message))) {
      throw new UnpackInterruptedError("cancelled", `${label} cancelled`);
    }
    if ((options?.deadlineMs !== undefined && options.deadlineMs <= Date.now()) || (err instanceof Error && /timed out/i.test(err.message))) {
      throw new UnpackInterruptedError("timeout", `${label} timed out`);
    }
    throw err;
  }
}

export async function unpackVerifiedPack(
  packPath: string, expectedPackSha256: string, commit: string, stageDir: string, options?: UnpackOptions,
): Promise<UnpackResult> {
  if (!HEX40.test(commit)) throw new Error(`Invalid commit SHA: ${commit}`);
  if (!HEX64.test(expectedPackSha256)) throw new Error(`Invalid pack SHA-256: ${expectedPackSha256}`);
  const actual = await hashWithInterrupt(packPath, "Pack hash", options);
  if (actual.sha256 !== expectedPackSha256) throw new Error(`Pack SHA-256 mismatch: expected ${expectedPackSha256}, got ${actual.sha256}`);

  const checkoutDir = join(stageDir, "repo");
  await mkdir(checkoutDir, { recursive: true, mode: 0o700 });
  const env = cleanGitEnv(stageDir);
  const g = gitBase(checkoutDir);
  const gitOpts = { deadlineMs: options?.deadlineMs, signal: options?.signal };
  await runGit([...g, "init", "--quiet", "--initial-branch=main"], env, gitOpts);
  await writeFile(join(checkoutDir, ".git", "shallow"), `${commit}\n`, { mode: 0o600 });
  await runGit([...g, "index-pack", "--stdin"], env, { ...gitOpts, stdinFile: packPath });
  await runGit([...g, "update-ref", "refs/heads/main", commit], env, gitOpts);
  await runGit([...g, "fsck", "--connectivity-only", "--no-reflogs", commit], env, gitOpts);
  await runGit([...g, "checkout", "--quiet", "--force", "--detach", commit], env, gitOpts);
  await rm(join(checkoutDir, ".git", "config"), { force: true });

  const head = (await runGit(["-C", checkoutDir, "rev-parse", "HEAD"], env, gitOpts)).trim();
  if (head !== commit) throw new Error(`Unpacked HEAD (${head}) does not match commit (${commit})`);
  const tree = (await runGit(["-C", checkoutDir, "rev-parse", "HEAD^{tree}"], env, gitOpts)).trim();
  if (!HEX40.test(tree)) throw new Error(`Invalid tree SHA: ${tree}`);
  return { checkoutDir, tree };
}

export async function verifyCheckFiles(
  checkoutDir: string, commands: readonly string[], options?: UnpackOptions,
): Promise<CheckFilesVerification> {
  const checkSources: Record<string, string> = {};
  const absRoot = resolve(checkoutDir);
  let reason: string | null = null;
  for (const cmd of commands) {
    if (options?.signal?.aborted) throw new UnpackInterruptedError("cancelled", "Check file verification cancelled");
    if (options?.deadlineMs !== undefined && options.deadlineMs <= Date.now()) throw new UnpackInterruptedError("timeout", "Check file verification timed out");
    const rel = relative(absRoot, resolve(absRoot, cmd));
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) { reason ??= `Check command ${cmd} escapes repository root.`; continue; }
    let cur = absRoot;
    let valid = true;
    const parts = rel.split(sep);
    for (let i = 0; i < parts.length; i++) {
      cur = join(cur, parts[i]);
      let st;
      try { st = await lstat(cur); } catch (err) {
        reason ??= (err as NodeJS.ErrnoException).code === "ENOENT" ? `Check command ${cmd} does not exist in commit.` : `Check command ${cmd} could not be inspected.`;
        valid = false;
        break;
      }
      if (st.isSymbolicLink() || (i < parts.length - 1 ? !st.isDirectory() : !st.isFile())) { reason ??= `Check command ${cmd} is not a regular file.`; valid = false; break; }
      if (i === parts.length - 1 && st.size > MAX_CHECK_SCRIPT_BYTES) { reason ??= `Check command ${cmd} exceeds maximum size of ${MAX_CHECK_SCRIPT_BYTES} bytes (1 MiB).`; valid = false; break; }
    }
    if (valid) {
      try { checkSources[cmd] = (await hashWithInterrupt(cur, "Check file hash", { ...options, maxBytes: MAX_CHECK_SCRIPT_BYTES })).sha256; }
      catch (err) {
        if (err instanceof Error && /exceeds maximum size/i.test(err.message)) reason ??= `Check command ${cmd} exceeds maximum size of ${MAX_CHECK_SCRIPT_BYTES} bytes (1 MiB).`;
        else throw err;
      }
    }
  }
  return reason ? { ok: false, checkSources, reason } : { ok: true, checkSources };
}

const BWRAP_BASE = [
  "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
  "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib", "/lib64",
  "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
];

export function buildBwrapArgs(input: {
  repoDir: string; homeDir: string; passwdFile: string; groupFile: string; reportFile: string;
  command: string; tools: ResolvedTool[]; nix: boolean; shareNet: boolean;
}): string[] {
  const pathParts = [...(input.nix ? ["/opt/nix/bin"] : []), ...input.tools.map((t) => `/opt/${t.name}/bin`), "/usr/bin"];
  const args: string[] = [
    ...BWRAP_BASE, ...(input.shareNet ? ["--share-net"] : []), "--dir", "/etc",
    "--ro-bind", input.passwdFile, "/etc/passwd", "--ro-bind", input.groupFile, "/etc/group",
  ];
  if (input.shareNet && existsSync("/etc/resolv.conf")) args.push("--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf");
  const ca = "/etc/ssl/certs/ca-certificates.crt";
  if (existsSync(ca)) args.push("--ro-bind", realpathSync(ca), "/etc/ssl/cert.pem", "--setenv", "SSL_CERT_FILE", "/etc/ssl/cert.pem");
  for (const t of input.tools) {
    args.push("--ro-bind", t.path, `/opt/${t.name}`);
    if (t.name === "ansible") {
      args.push("--setenv", "PYTHONPATH", "/opt/ansible", "--setenv", "ANSIBLE_HOME", "/work/home/.ansible", "--setenv", "ANSIBLE_LOCAL_TEMP", "/tmp/ansible-local");
    }
  }
  if (input.nix) {
    args.push(
      "--ro-bind", "/nix/store", "/nix/store", "--ro-bind", "/nix/var/nix/daemon-socket", "/nix/var/nix/daemon-socket",
      "--ro-bind", "/nix/var/nix/profiles/default", "/opt/nix", "--setenv", "NIX_REMOTE", "daemon",
      "--setenv", "NIX_CONFIG", "experimental-features = nix-command flakes\naccept-flake-config = false",
    );
  }
  args.push(
    "--dir", "/work", "--bind", input.repoDir, "/work/repo", "--bind", input.homeDir, "/work/home",
    "--bind", input.reportFile, "/work/report.jsonl",
    "--setenv", "PATH", pathParts.join(":"), "--setenv", "HOME", "/work/home", "--setenv", "GOPATH", "/work/home/go",
    "--setenv", "GOMAXPROCS", "4", "--setenv", "CARGO_BUILD_JOBS", "4", "--setenv", "DISPATCH_CI_REPORT", "/work/report.jsonl",
    "--chdir", "/work/repo", "--info-fd", "3", "/bin/sh", input.command,
  );
  return args;
}

function killProcessTree(child: ChildProcess): void {
  if (child.pid !== undefined) {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  try { child.kill("SIGKILL"); } catch {}
}

async function readReportedCauseNoFollow(reportPath: string): Promise<string | undefined> {
  let fh;
  try { fh = await open(reportPath, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return undefined; }
  let text = "";
  try {
    const info = await fh.stat();
    if (!info.isFile() || info.size === 0) return undefined;
    const buf = Buffer.alloc(Math.min(info.size, MAX_REPORT_BYTES));
    text = buf.subarray(0, (await fh.read(buf, 0, buf.length, 0)).bytesRead).toString("utf8");
  } finally { await fh.close(); }
  let lastCause: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const p: unknown = JSON.parse(line);
      if (typeof p === "object" && p !== null && !Array.isArray(p)) {
        const c = (p as Record<string, unknown>).cause;
        if (typeof c === "string" && c.trim().length > 0) lastCause = c.trim();
      }
    } catch {}
  }
  return lastCause;
}

export async function runSandboxedStage(options: SandboxStageOptions): Promise<SandboxStageOutcome> {
  const startedAt = Date.now();
  const [repoDir, homeDir, etcDir] = [join(options.stageDir, "repo"), join(options.stageDir, "home"), join(options.stageDir, "worker", "etc")];
  const [passwdFile, groupFile, reportFile] = [join(etcDir, "passwd"), join(etcDir, "group"), join(options.stageDir, "worker", "report.jsonl")];
  const uid = process.getuid ? process.getuid() : 1000;
  const gid = process.getgid ? process.getgid() : 1000;
  await Promise.all([mkdir(homeDir, { recursive: true, mode: 0o700 }), mkdir(etcDir, { recursive: true, mode: 0o700 })]);
  await Promise.all([
    writeFile(passwdFile, `builder:x:${uid}:${gid}:Build user:/work/home:/bin/sh\n`, { mode: 0o600 }),
    writeFile(groupFile, `builder:x:${gid}:\n`, { mode: 0o600 }),
    writeFile(reportFile, "", { mode: 0o600 }),
  ]);

  const args = buildBwrapArgs({
    repoDir, homeDir, passwdFile, groupFile, reportFile,
    command: options.command, tools: options.tools, nix: options.nix, shareNet: options.shareNet,
  });

  const res = await new Promise<Omit<SandboxStageOutcome, "cause">>((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let infoText = "";
    let child: ChildProcess | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (r: Omit<SandboxStageOutcome, "cause">): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const onAbort = (): void => { cancelled = true; if (child) killProcessTree(child); };
    // Register abort listener and check both signal and deadline synchronously right before spawn.
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) return finish({ started: false, exitCode: null, timedOut: false, cancelled: true, ms: Date.now() - startedAt });
    const remainingMs = options.deadlineMs - Date.now();
    if (remainingMs <= 0) return finish({ started: false, exitCode: null, timedOut: true, cancelled: false, ms: Date.now() - startedAt });
    try { child = spawn(options.bwrap, args, { detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"] }); }
    catch (err) { return finish({ started: false, exitCode: null, timedOut: false, cancelled: false, ms: Date.now() - startedAt, errorMessage: err instanceof Error ? err.message : String(err) }); }
    child.stdout?.on("data", options.onOutput);
    child.stderr?.on("data", options.onOutput);
    const infoStream = child.stdio[3];
    if (infoStream && "on" in infoStream) infoStream.on("data", (d: Buffer) => { if (infoText.length < 4096) infoText += d.toString("utf8"); });
    timer = setTimeout(() => { timedOut = true; if (child) killProcessTree(child); }, Math.max(1, remainingMs));
    timer.unref();
    child.on("error", (err) => finish({ started: false, exitCode: null, timedOut, cancelled, ms: Date.now() - startedAt, errorMessage: err.message }));
    child.on("close", (code) => {
      let started = false;
      try { started = typeof (JSON.parse(infoText) as Record<string, unknown>)["child-pid"] === "number"; } catch {}
      finish({
        started, exitCode: timedOut || cancelled ? null : code, timedOut, cancelled, ms: Date.now() - startedAt,
        ...(!started && !cancelled && !timedOut ? { errorMessage: `Sandbox exited with code ${String(code)} before starting command.` } : {}),
      });
    });
  });

  const cause = res.started && res.exitCode !== 0 && !res.cancelled ? await readReportedCauseNoFollow(reportFile) : undefined;
  return cause !== undefined ? { ...res, cause } : res;
}

export function isBwrapAvailable(bwrapPath = "bwrap"): Promise<boolean> {
  return new Promise((res) => {
    const child = spawn(bwrapPath, [...BWRAP_BASE, "/bin/sh", "-c", "exit 0"], { stdio: "ignore" });
    const timer = setTimeout(() => { child.kill("SIGKILL"); res(false); }, 5000);
    timer.unref();
    child.on("error", () => { clearTimeout(timer); res(false); });
    child.on("close", (code) => { clearTimeout(timer); res(code === 0); });
  });
}
