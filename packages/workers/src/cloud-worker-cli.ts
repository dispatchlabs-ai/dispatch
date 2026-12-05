#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { startCloudWorker } from "./cloud-worker.js";

const coordinatorUrl = process.env.DISPATCH_COORDINATOR_URL;
const token = process.env.DISPATCH_WORKER_TOKEN;
const workerId = process.env.DISPATCH_WORKER_ID ?? `w-${randomUUID().slice(0, 12)}`;
const coordinatorCa = process.env.DISPATCH_COORDINATOR_CA;
const allowInsecureLoopback = process.env.DISPATCH_ALLOW_INSECURE_LOOPBACK === "1";
const definitionsRoot = resolve(process.env.DISPATCH_DEFINITIONS_ROOT ?? process.cwd());
const workspaceRoot = resolve(process.env.DISPATCH_WORKSPACE_ROOT ?? "/workspace");
const idleMs = process.env.DISPATCH_WORKER_IDLE_MS ? Number(process.env.DISPATCH_WORKER_IDLE_MS) : undefined;

if (!coordinatorUrl || !token) {
  console.error("DISPATCH_COORDINATOR_URL and DISPATCH_WORKER_TOKEN are required.");
  process.exit(1);
}

const worker = await startCloudWorker({
  coordinatorUrl,
  token,
  workerId,
  coordinatorCa,
  allowInsecureLoopback,
  definitionsRoot,
  workspaceRoot,
  idleMs: Number.isFinite(idleMs) ? idleMs : undefined,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void worker.close(false);
  });
}

await worker.closed;
process.exit(0);
