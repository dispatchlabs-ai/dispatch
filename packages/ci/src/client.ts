import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { SignedReceipt } from "./receipt.js";
import type { JobStatus } from "./storage.js";

export interface CiSubmitRequest {
  repository: string; commit: string; worktree?: string; pack?: string;
  packSha256?: string; retry?: boolean; noStart?: boolean;
}
export interface CiWaitOptions { signal?: AbortSignal; timeoutMs?: number }
export interface CiClient {
  submit(request: CiSubmitRequest): Promise<JobStatus>;
  wait(jobId: string, options?: CiWaitOptions): Promise<JobStatus>;
  status(jobId: string): Promise<JobStatus>;
  cancel(jobId: string): Promise<JobStatus>;
  receipt(jobId: string, options?: { attempt?: number }): Promise<SignedReceipt | null>;
}
export interface CliCiClientOptions {
  configPath: string; command?: readonly string[]; env?: NodeJS.ProcessEnv;
}

const DEFAULT_COMMAND: readonly string[] = ["dispatch-ci"];

function runCliJson<T>(
  command: readonly string[], args: string[], options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<T> {
  return new Promise((res, rej) => {
    if (options?.signal?.aborted) { rej(new Error("CLI operation aborted")); return; }
    const [bin, ...prefix] = command;
    const child = spawn(bin, [...prefix, ...args], { stdio: ["ignore", "pipe", "pipe"], env: options?.env ?? process.env });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      rej(err);
    };
    const onAbort = (): void => { child.kill("SIGTERM"); fail(new Error("CLI operation aborted")); };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        fail(new Error(`CI command "${bin}" was not found (ensure it is installed on PATH or pass command: [...])`));
      } else fail(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener("abort", onAbort);
      if (code !== 0) { rej(new Error(stderr.trim() || stdout.trim() || `${bin} exited with code ${String(code)}`)); return; }
      try { res(JSON.parse(stdout) as T); } catch (err) {
        rej(new Error(`${bin} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  });
}

export class CliCiClient implements CiClient {
  private readonly configPath: string;
  private readonly command: readonly string[];
  private readonly env?: NodeJS.ProcessEnv;

  constructor(options: CliCiClientOptions) {
    const cmd = options.command ?? DEFAULT_COMMAND;
    if (cmd.length === 0 || cmd[0].trim().length === 0) {
      throw new Error("CliCiClient option 'command' must be a non-empty string array");
    }
    this.configPath = resolve(options.configPath);
    this.command = [...cmd];
    this.env = options.env;
  }

  submit(req: CiSubmitRequest): Promise<JobStatus> {
    const args = ["submit", "--config", this.configPath, "--repository", req.repository, "--commit", req.commit];
    if (req.worktree !== undefined) args.push("--worktree", resolve(req.worktree));
    else if (req.pack !== undefined) {
      args.push("--pack", resolve(req.pack));
      if (req.packSha256 !== undefined) args.push("--pack-sha256", req.packSha256);
    } else throw new Error("submit requires either worktree or pack");
    if (req.retry) args.push("--retry");
    if (req.noStart) args.push("--no-start");
    return runCliJson(this.command, args, { env: this.env });
  }

  status(jobId: string): Promise<JobStatus> { return runCliJson(this.command, ["status", "--config", this.configPath, jobId], { env: this.env }); }
  cancel(jobId: string): Promise<JobStatus> { return runCliJson(this.command, ["cancel", "--config", this.configPath, jobId], { env: this.env }); }
  wait(jobId: string, options?: CiWaitOptions): Promise<JobStatus> {
    const args = ["wait", "--config", this.configPath, jobId, ...(options?.timeoutMs !== undefined ? ["--timeout-ms", String(options.timeoutMs)] : [])];
    return runCliJson(this.command, args, { env: this.env, signal: options?.signal });
  }
  receipt(jobId: string, options?: { attempt?: number }): Promise<SignedReceipt | null> {
    const args = ["receipt", "--config", this.configPath, jobId, ...(options?.attempt !== undefined ? ["--attempt", String(options.attempt)] : [])];
    return runCliJson(this.command, args, { env: this.env });
  }
}

export const createCliCiClient = (options: CliCiClientOptions): CiClient => new CliCiClient(options);
