import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { sha256Hex } from "./receipt.js";

export interface ActiveJob { jobId: string; attempt: number }
export interface RunnerInfo { pid: number; activeJob: ActiveJob | null }
export interface RunnerQueryResult { alive: boolean; pid: number | null; activeJob: ActiveJob | null; step?: string }
export interface RunnerLock { beginShutdown(): void; release(): Promise<void> }

function socketAddress(stateDir: string): { address: string; isFile: boolean } {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(stateDir);
  return process.platform === "linux"
    ? { address: `\0dispatch-ci-runner-${sha256Hex(canonical)}`, isFile: false }
    : { address: join(canonical, "runner.sock"), isFile: true };
}

export function queryRunner(
  stateDir: string,
  options?: { wake?: boolean; timeoutMs?: number },
): Promise<RunnerQueryResult> {
  const { address } = socketAddress(stateDir);
  return new Promise((resolve) => {
    let settled = false;
    let data = "";
    const empty: RunnerQueryResult = { alive: false, pid: null, activeJob: null };
    const done = (res: RunnerQueryResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(res);
    };
    const sock = connect(address);
    const timer = setTimeout(() => done(empty), options?.timeoutMs ?? 500);
    timer.unref();
    sock.on("connect", () => sock.write(options?.wake ? "wake\n" : "status\n"));
    sock.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl === -1) return;
      try {
        const p = JSON.parse(data.slice(0, nl)) as { ok?: boolean; pid?: number; activeJob?: ActiveJob | null; step?: string };
        done({ alive: p.ok === true, pid: typeof p.pid === "number" ? p.pid : null, activeJob: p.activeJob ?? null, step: p.step });
      } catch { done(empty); }
    });
    sock.on("error", () => done(empty));
    sock.on("end", () => done(empty));
  });
}

export async function readRunnerInfo(stateDir: string): Promise<RunnerInfo | null> {
  const r = await queryRunner(stateDir);
  return r.alive && r.pid !== null ? { pid: r.pid, activeJob: r.activeJob } : null;
}

const listenOnce = (server: Server, address: string): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const onErr = (err: NodeJS.ErrnoException): void => {
      server.off("listening", onOk);
      if (err.code === "EADDRINUSE") resolve(false);
      else reject(err);
    };
    const onOk = (): void => { server.off("error", onErr); resolve(true); };
    server.once("error", onErr);
    server.once("listening", onOk);
    server.listen(address);
  });

export async function acquireRunnerLock(
  stateDir: string,
  onWake: () => void,
  getState: () => { ready: boolean; activeJob: ActiveJob | null; step?: string },
): Promise<RunnerLock | null> {
  const { address, isFile } = socketAddress(stateDir);
  let shuttingDown = false;
  const sockets = new Set<Socket>();

  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let buf = "";
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const st = getState();
      if (!shuttingDown && st.ready && buf.slice(0, nl).trim() === "wake") onWake();
      sock.end(`${JSON.stringify({ ok: !shuttingDown && st.ready, pid: process.pid, activeJob: st.activeJob, step: st.step })}\n`);
    });
    sock.on("error", () => sock.destroy());
  });

  let bound = await listenOnce(server, address);
  if (!bound && isFile && !(await queryRunner(stateDir, { timeoutMs: 300 })).alive) {
    rmSync(address, { force: true });
    bound = await listenOnce(server, address);
  }
  if (!bound) { server.close(); return null; }

  let released = false;
  return {
    beginShutdown(): void { shuttingDown = true; },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      shuttingDown = true;
      for (const s of sockets) s.destroy();
      await new Promise<void>((res) => server.close(() => res()));
      if (isFile) rmSync(address, { force: true });
    },
  };
}
