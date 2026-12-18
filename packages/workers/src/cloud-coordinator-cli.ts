#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { startCloudCoordinator, type CloudCoordinatorConfig } from "./cloud-coordinator.js";

function expandEnv(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const resolved = process.env[name];
      if (resolved === undefined) throw new Error(`Environment variable ${name} is not set.`);
      return resolved;
    });
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  }
  return value;
}

const args = process.argv.slice(2);
const configFlag = args.indexOf("--config");
const configPath = configFlag >= 0 ? args[configFlag + 1] : process.env.DISPATCH_COORDINATOR_CONFIG;
if (!configPath) {
  console.error("Usage: dispatch-coordinator --config <coordinator.json>");
  process.exit(1);
}

const resolvedPath = resolve(configPath);
const baseDir = dirname(resolvedPath);
const raw = JSON.parse(await readFile(resolvedPath, "utf8"));
const config = expandEnv(raw) as CloudCoordinatorConfig;
if (config.definitionsRoot && !config.definitionsRoot.startsWith("/")) {
  config.definitionsRoot = resolve(baseDir, config.definitionsRoot);
}

const startup = new AbortController();
let coordinator: Awaited<ReturnType<typeof startCloudCoordinator>> | undefined;
function incomplete() {
  console.error("Coordinator shutdown incomplete. Verify ownership and pending work before recovery.");
  process.exit(1);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (startup.signal.aborted) return;
    console.log(`Received ${signal}; shutting down Dispatch Cloud Coordinator...`);
    startup.abort();
    setTimeout(incomplete, 25_000);
    if (coordinator) void coordinator.close().then(() => process.exit(0), incomplete);
  });
}
try {
  coordinator = await startCloudCoordinator(config, startup.signal);
  console.log(`Dispatch Cloud Coordinator listening on ${coordinator.origin} (port ${coordinator.port})`);
} catch (error) {
  if (error === startup.signal.reason && startup.signal.aborted) process.exit(0);
  throw error;
}
