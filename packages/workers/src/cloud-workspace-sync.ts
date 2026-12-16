import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";

const execFileAsync = promisify(execFile);

export interface S3WorkspaceSyncConfig {
  type: "s3";
  bucket: string;
  /** Key prefix under bucket (default "workspaces"). Full path is `<prefix>/<workspaceHash>/`. */
  prefix?: string;
  /** Optional AWS region passed to `aws s3 sync --region`. */
  region?: string;
  /** Extra `--exclude` patterns in addition to default transient exclusions. */
  exclude?: string[];
  /** Sync timeout in milliseconds (default 120_000). */
  timeoutMs?: number;
}

export interface LocalWorkspaceSyncConfig {
  type: "local";
  /** Base directory for persisted workspaces (primarily for local dev and integration tests). */
  dir: string;
  prefix?: string;
  exclude?: string[];
}

export type WorkspaceSyncConfig = S3WorkspaceSyncConfig | LocalWorkspaceSyncConfig;

export const DEFAULT_WORKSPACE_SYNC_EXCLUDES = [
  ".state/*",
  ".attachments/*",
  "node_modules/*",
  "*/node_modules/*",
  "**/node_modules/*",
  ".venv/*",
  "*/.venv/*",
];

const S3_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const AWS_REGION_RE = /^[a-z]{2}-[a-z-]+-\d$/;

export function validateWorkspaceSyncConfig(config: WorkspaceSyncConfig): void {
  if (!config || (config.type !== "s3" && config.type !== "local")) {
    throw new Error("workspaceSync.type must be \"s3\" or \"local\".");
  }
  if (config.prefix !== undefined) {
    if (typeof config.prefix !== "string" || config.prefix.includes("..") || /[\0\r\n]/.test(config.prefix)) {
      throw new Error("workspaceSync.prefix contains invalid characters.");
    }
  }
  if (config.exclude !== undefined) {
    if (!Array.isArray(config.exclude) || config.exclude.some(p => typeof p !== "string" || !p.trim() || /[\0\r\n]/.test(p))) {
      throw new Error("workspaceSync.exclude must be an array of non-empty strings.");
    }
  }
  if (config.type === "s3") {
    if (typeof config.bucket !== "string" || !S3_BUCKET_RE.test(config.bucket)) {
      throw new Error(`Invalid S3 bucket name for workspaceSync: ${String(config.bucket)}`);
    }
    if (config.region !== undefined && (typeof config.region !== "string" || !AWS_REGION_RE.test(config.region))) {
      throw new Error(`Invalid AWS region for workspaceSync: ${String(config.region)}`);
    }
  } else if (typeof config.dir !== "string" || !config.dir.trim()) {
    throw new Error("Local workspaceSync requires a non-empty dir.");
  }
}

export function workspaceSyncHash(workspaceKey: string): string {
  return createHash("sha256").update(workspaceKey).digest("hex").slice(0, 16);
}

function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(start, end);
}

export function resolveWorkspaceSyncLocation(config: WorkspaceSyncConfig, workspaceKey: string): string {
  const prefix = trimSlashes(config.prefix ?? "workspaces");
  const hash = workspaceSyncHash(workspaceKey);
  if (config.type === "s3") {
    return prefix ? `s3://${config.bucket}/${prefix}/${hash}/` : `s3://${config.bucket}/${hash}/`;
  }
  return prefix ? join(config.dir, prefix, hash) : join(config.dir, hash);
}

export function buildS3SyncArgs(
  source: string,
  destination: string,
  config: S3WorkspaceSyncConfig,
  options: { delete?: boolean } = {},
): string[] {
  const excludes = [...new Set([...DEFAULT_WORKSPACE_SYNC_EXCLUDES, ...(config.exclude ?? [])])];
  const args = ["s3", "sync", source, destination, "--no-progress", "--only-show-errors"];
  if (options.delete) args.push("--delete");
  if (config.region) args.push("--region", config.region);
  for (const pattern of excludes) {
    args.push("--exclude", pattern);
  }
  return args;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function isExcludedRelPath(relPath: string, patterns: RegExp[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return patterns.some(re => re.test(norm) || re.test(`${norm}/`));
}

async function syncLocalDir(srcDir: string, dstDir: string, excludes: string[], deleteMissing: boolean): Promise<void> {
  const patterns = excludes.map(globToRegex);
  await mkdir(dstDir, { recursive: true, mode: 0o700 });
  const srcExists = await stat(srcDir).then(s => s.isDirectory()).catch(() => false);
  if (!srcExists) return;

  const copiedRelPaths = new Set<string>();
  const walkCopy = async (currentSrc: string) => {
    const entries = await readdir(currentSrc, { withFileTypes: true });
    for (const entry of entries) {
      const fullSrc = join(currentSrc, entry.name);
      const rel = relative(srcDir, fullSrc).replace(/\\/g, "/");
      if (isExcludedRelPath(rel, patterns)) continue;
      const fullDst = join(dstDir, rel);
      copiedRelPaths.add(rel);
      if (entry.isDirectory()) {
        await mkdir(fullDst, { recursive: true, mode: 0o700 });
        await walkCopy(fullSrc);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        await cp(fullSrc, fullDst, { force: true, verbatimSymlinks: true });
      }
    }
  };
  await walkCopy(srcDir);

  if (deleteMissing) {
    const walkPrune = async (currentDst: string) => {
      const entries = await readdir(currentDst, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const fullDst = join(currentDst, entry.name);
        const rel = relative(dstDir, fullDst).replace(/\\/g, "/");
        if (isExcludedRelPath(rel, patterns)) continue;
        if (!copiedRelPaths.has(rel)) {
          await rm(fullDst, { recursive: true, force: true });
        } else if (entry.isDirectory()) {
          await walkPrune(fullDst);
        }
      }
    };
    await walkPrune(dstDir);
  }
}

export interface WorkspaceSyncSession {
  readonly location: string;
  readonly config: WorkspaceSyncConfig;
  hydrate(): Promise<{ ok: boolean; durationMs: number; error?: string }>;
  checkpoint(reason: string): Promise<{ ok: boolean; durationMs: number; error?: string }>;
}

export function createWorkspaceSyncSession(
  config: WorkspaceSyncConfig,
  workspaceKey: string,
  workspaceDir: string,
): WorkspaceSyncSession {
  validateWorkspaceSyncConfig(config);
  const location = resolveWorkspaceSyncLocation(config, workspaceKey);
  const excludes = [...new Set([...DEFAULT_WORKSPACE_SYNC_EXCLUDES, ...(config.exclude ?? [])])];
  let chain: Promise<unknown> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };

  return {
    location,
    config,
    hydrate: () =>
      serialize(async () => {
        const started = Date.now();
        try {
          await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
          if (config.type === "s3") {
            const args = buildS3SyncArgs(location, workspaceDir, config, { delete: false });
            await execFileAsync("aws", args, {
              timeout: config.timeoutMs ?? 120_000,
              maxBuffer: 10 * 1024 * 1024,
            });
          } else {
            await syncLocalDir(location, workspaceDir, excludes, false);
          }
          const durationMs = Date.now() - started;
          console.log(`[workspace-sync] hydrated ${location} -> ${workspaceDir} (${durationMs}ms)`);
          return { ok: true, durationMs };
        } catch (error) {
          const durationMs = Date.now() - started;
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[workspace-sync] hydrate failed for ${location}: ${message}`);
          return { ok: false, durationMs, error: message };
        }
      }),
    checkpoint: (reason: string) =>
      serialize(async () => {
        const started = Date.now();
        try {
          if (config.type === "s3") {
            const args = buildS3SyncArgs(workspaceDir, location, config, { delete: true });
            await execFileAsync("aws", args, {
              timeout: config.timeoutMs ?? 120_000,
              maxBuffer: 10 * 1024 * 1024,
            });
          } else {
            await syncLocalDir(workspaceDir, location, excludes, true);
          }
          const durationMs = Date.now() - started;
          console.log(`[workspace-sync] checkpoint (${reason}) ${workspaceDir} -> ${location} (${durationMs}ms)`);
          return { ok: true, durationMs };
        } catch (error) {
          const durationMs = Date.now() - started;
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[workspace-sync] checkpoint (${reason}) failed for ${location}: ${message}`);
          return { ok: false, durationMs, error: message };
        }
      }),
  };
}

export function createWorkspaceSyncExtension(session: WorkspaceSyncSession): Extension {
  const syncTool = defineTool({
    name: "sync_workspace",
    description:
      "Immediately checkpoint this thread's local workspace files to durable remote storage (S3). " +
      "Workspaces are automatically hydrated on worker start and checkpointed after idle turns and shutdown; " +
      "call this explicitly after expensive intermediate milestones (e.g. generated media takes or completed builds).",
    parameters: Type.Object({
      reason: Type.Optional(Type.String({ description: "Short milestone label for audit logging." })),
    }),
    replay: "safe",
    async execute(rawArgs) {
      const reason = ((rawArgs as { reason?: string } | undefined)?.reason ?? "manual").slice(0, 64);
      const result = await session.checkpoint(reason);
      if (!result.ok) {
        throw new Error(`Workspace checkpoint failed: ${result.error ?? "unknown error"}`);
      }
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, location: session.location, durationMs: result.durationMs, reason }),
          },
        ],
      };
    },
  });

  return defineExtension({
    name: "dispatch.workspace-sync",
    tools: [syncTool],
    sections: [
      section(
        "workspace_persistence",
        () =>
          `This worker's workspace is durably persisted to \`${session.location}\` across container restarts ` +
          "(automatically hydrated on start and checkpointed when turns complete or the worker idles out; `node_modules` and transient caches are excluded). " +
          "Call `sync_workspace` after major intermediate milestones so work survives unexpected interruption.",
      ),
    ],
  });
}
