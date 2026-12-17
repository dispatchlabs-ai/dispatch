import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CloudCoordinatorConfig } from "./cloud-coordinator.js";

/** Write connection files without exposing incomplete or world-readable credentials. */
export async function coordinatorSecretFiles(directory: string) {
  await mkdir(directory, { mode: 0o700, recursive: true });
  return async (name: string, value: string) => {
    if (!name || basename(name) !== name || name === "." || name === "..") throw Error("Expected a credential filename.");
    const file = join(directory, name);
    const tmp = join(directory, randomUUID());
    await writeFile(tmp, value, { mode: 0o600, flag: "wx" });
    try {
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    return file;
  };
}

interface Options {
  definitionsRoot: string;
  storeNamespace: string;
  service: string;
  region: string;
  databaseUrlFile: string;
  databasePasswordSecretArn?: string;
  gateway: CloudCoordinatorConfig["gateway"];
  assignPublicIp: "ENABLED" | "DISABLED";
}

/** Standard ECS transport and launch settings. Applications add their grants and profiles. */
export function ecsCoordinatorConfig(options: Options, env: NodeJS.ProcessEnv = process.env): CloudCoordinatorConfig {
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw Error(`Missing required environment variable: ${key}`);
    return value;
  };
  const list = (key: string) => required(key).split(",").map(s => s.trim()).filter(Boolean);
  const publicOrigin = required("COORDINATOR_PUBLIC_ORIGIN");
  const assignPublicIp = env.ECS_WORKER_ASSIGN_PUBLIC_IP ?? options.assignPublicIp;
  if (assignPublicIp !== "ENABLED" && assignPublicIp !== "DISABLED") throw Error("Invalid worker public IP setting.");
  if (env.DISPATCH_USAGE_ADMISSION_ARN) required("DISPATCH_USAGE_COLLECTOR_ARN");
  return {
    definitionsRoot: options.definitionsRoot,
    namespace: "dispatch",
    storeNamespace: env.STORE_NAMESPACE ?? options.storeNamespace,
    database: {
      urlFile: options.databaseUrlFile, caFile: env.DATABASE_CA_FILE || undefined,
      passwordSecretArn: options.databasePasswordSecretArn,
    },
    publicOrigin,
    listen: {
      host: "0.0.0.0", port: Number(env.COORDINATOR_PORT ?? "8443"),
      tls: { selfSignedHosts: [new URL(publicOrigin).hostname, "localhost", "127.0.0.1"] },
    },
    gateway: { ...options.gateway, origin: env.INFERENCE_GATEWAY_ORIGIN ?? options.gateway.origin },
    ...(env.DISPATCH_USAGE_COLLECTOR_ARN ? { usage: {
      collectorArn: required("DISPATCH_USAGE_COLLECTOR_ARN"),
      activity: env.DISPATCH_USAGE_ACTIVITY === "true",
      admissionArn: env.DISPATCH_USAGE_ADMISSION_ARN || undefined,
      installation: required("DISPATCH_USAGE_INSTALLATION"),
      account: required("DISPATCH_USAGE_ACCOUNT"),
    } } : {}),
    launcher: {
      type: "ecs", region: env.AWS_REGION ?? options.region, cluster: required("ECS_CLUSTER"),
      taskDefinition: required("ECS_WORKER_TASK_DEF"), containerName: env.ECS_WORKER_CONTAINER_NAME ?? "worker",
      subnets: list("ECS_WORKER_SUBNETS"), securityGroups: list("ECS_WORKER_SECURITY_GROUPS"), assignPublicIp,
      tags: {
        Project: "Dispatch", Service: options.service,
        DispatchCoordinator: env.ECS_WORKER_COORDINATOR_TAG ?? options.service,
      },
    },
    warmPoolSize: Number(env.WARM_POOL_SIZE ?? "2"),
    workerIdleMs: Number(env.WORKER_IDLE_MS ?? "300000"),
  };
}
