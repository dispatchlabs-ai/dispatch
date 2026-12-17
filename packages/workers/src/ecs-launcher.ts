import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { awsCredentials, signAws } from "@dispatch/runner/gateway";

export interface LaunchedWorker {
  taskId: string;
}

export interface WorkerStopStatus {
  stopped: boolean;
  /** Positive proof that even detached children have stopped, not just the worker leader. */
  processTreeStopped?: boolean;
  lastStatus?: string;
  stopCode?: string;
  stoppedReason?: string;
}

/** Company-neutral container/process launcher for Dispatch cloud workers. */
export interface WorkerLauncher {
  launch(env: Record<string, string>, tags?: Record<string, string>): Promise<LaunchedWorker>;
  describe(taskId: string): Promise<WorkerStopStatus>;
  stop(taskId: string, reason: string): Promise<void>;
}

export interface EcsLauncherConfig {
  type: "ecs";
  region: string;
  cluster: string;
  taskDefinition: string;
  containerName: string;
  subnets: string[];
  securityGroups: string[];
  assignPublicIp?: "ENABLED" | "DISABLED";
  tags?: Record<string, string>;
  platformVersion?: string;
}

/** Zero-dependency AWS ECS Fargate worker launcher (RunTask / DescribeTasks / StopTask). */
export class EcsWorkerLauncher implements WorkerLauncher {
  private readonly credentials = awsCredentials();
  private readonly endpoint: URL;

  constructor(private readonly config: EcsLauncherConfig) {
    if (!config.region || !config.cluster || !config.taskDefinition || !config.containerName || !config.subnets.length) {
      throw new Error("ECS launcher requires region, cluster, taskDefinition, containerName, and subnets.");
    }
    this.endpoint = new URL(`https://ecs.${config.region}.amazonaws.com/`);
  }

  private async callEcs<T>(action: string, payload: Record<string, unknown>): Promise<T> {
    const body = JSON.stringify(payload);
    const headers = signAws({
      url: this.endpoint,
      method: "POST",
      body,
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `AmazonEC2ContainerServiceV20141113.${action}`,
      },
      credentials: await this.credentials(),
      region: this.config.region,
      service: "ecs",
    });
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`ECS ${action} failed (HTTP ${response.status}): ${text.slice(0, 300)}`);
    }
    return JSON.parse(text) as T;
  }

  async launch(env: Record<string, string>, tags?: Record<string, string>): Promise<LaunchedWorker> {
    const mergedTags = { ...this.config.tags, ...tags };
    const tagList = Object.entries(mergedTags).map(([key, value]) => ({ key, value }));
    const result = await this.callEcs<{
      tasks?: { taskArn?: string }[];
      failures?: { arn?: string; reason?: string; detail?: string }[];
    }>("RunTask", {
      cluster: this.config.cluster,
      taskDefinition: this.config.taskDefinition,
      launchType: "FARGATE",
      ...(this.config.platformVersion ? { platformVersion: this.config.platformVersion } : {}),
      count: 1,
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: this.config.subnets,
          securityGroups: this.config.securityGroups,
          assignPublicIp: this.config.assignPublicIp ?? "ENABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: this.config.containerName,
            environment: Object.entries(env).map(([name, value]) => ({ name, value })),
          },
        ],
      },
      ...(tagList.length ? { tags: tagList } : {}),
    });
    const taskArn = result.tasks?.[0]?.taskArn;
    if (!taskArn) {
      const failure = result.failures?.[0];
      throw new Error(`ECS RunTask did not start a task: ${failure?.reason ?? "unknown"} ${failure?.detail ?? ""}`.trim());
    }
    return { taskId: taskArn };
  }

  async describe(taskId: string): Promise<WorkerStopStatus> {
    const result = await this.callEcs<{
      tasks?: { taskArn?: string; lastStatus?: string; stopCode?: string; stoppedReason?: string }[];
      failures?: { arn?: string; reason?: string }[];
    }>("DescribeTasks", {
      cluster: this.config.cluster,
      tasks: [taskId],
    });
    const task = result.tasks?.[0];
    if (task?.taskArn === taskId) {
      return {
        stopped: task.lastStatus === "STOPPED",
        processTreeStopped: task.lastStatus === "STOPPED",
        lastStatus: task.lastStatus,
        stopCode: task.stopCode,
        stoppedReason: task.stoppedReason,
      };
    }
    const missing = result.failures?.some(f => f.reason === "MISSING");
    if (missing) {
      // An expired task record is not positive evidence of termination.
      return { stopped: false, lastStatus: "MISSING", stoppedReason: "Task no longer exists in ECS" };
    }
    throw new Error(`ECS DescribeTasks returned an ambiguous state for ${taskId}.`);
  }

  async stop(taskId: string, reason: string): Promise<void> {
    try {
      await this.callEcs("StopTask", {
        cluster: this.config.cluster,
        task: taskId,
        reason: reason.slice(0, 255),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/not found|already stopped/i.test(msg)) return;
      throw error;
    }
  }
}

export interface LocalLauncherConfig {
  type: "local";
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

/** Local child-process worker launcher for development and end-to-end integration tests. */
export class LocalProcessLauncher implements WorkerLauncher {
  private readonly processes = new Map<string, { child: ChildProcess; stopped: boolean; code?: number | null }>();

  constructor(private readonly config: LocalLauncherConfig) {}

  async launch(env: Record<string, string>): Promise<LaunchedWorker> {
    const taskId = `local:${randomUUID()}`;
    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: { ...process.env, ...this.config.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const entry = { child, stopped: false, code: undefined as number | null | undefined };
    this.processes.set(taskId, entry);
    child.stdout?.on("data", chunk => process.stderr.write(`[worker ${taskId.slice(0, 14)}] ${String(chunk)}`));
    child.stderr?.on("data", chunk => process.stderr.write(`[worker ${taskId.slice(0, 14)}] ${String(chunk)}`));
    child.once("exit", code => {
      entry.stopped = true;
      entry.code = code;
    });
    child.on("error", () => {
      // A failed kill also emits error. Only a failed spawn has no process.
      if (child.pid === undefined) entry.stopped = true;
    });
    return { taskId };
  }

  async describe(taskId: string): Promise<WorkerStopStatus> {
    const entry = this.processes.get(taskId);
    if (!entry) return { stopped: false, lastStatus: "MISSING" };
    return {
      stopped: entry.stopped,
      lastStatus: entry.stopped ? "STOPPED" : "RUNNING",
      stoppedReason: entry.stopped ? `exit ${entry.code ?? "signal"}` : undefined,
    };
  }

  async stop(taskId: string, _reason: string): Promise<void> {
    const entry = this.processes.get(taskId);
    if (!entry || entry.stopped) return;
    entry.child.kill("SIGTERM");
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        if (!entry.stopped) entry.child.kill("SIGKILL");
        resolve();
      }, 5_000);
      entry.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export type WorkerLauncherConfig = EcsLauncherConfig | LocalLauncherConfig;

export function createWorkerLauncher(config: WorkerLauncherConfig): WorkerLauncher {
  return config.type === "ecs" ? new EcsWorkerLauncher(config) : new LocalProcessLauncher(config);
}
