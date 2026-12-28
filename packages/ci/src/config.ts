import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { SANDBOX_CONTRACT_VERSION, type JobContract } from "./receipt.js";

export type CheckCommand = "./scripts/check" | "./bin/check";
export type PackageCheckCommand = "./scripts/check-package";
export interface RepositoryConfig { name: string; check: CheckCommand; package?: PackageCheckCommand; nix?: boolean }
export interface ToolObjectSpec { path: string; version?: string }
export type ToolSpec = string | ToolObjectSpec;
export interface RunnerLimits { cpuQuota?: string; memoryMax?: string }
export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
export interface WorkerConfig {
  worker: string; state: string; keyFile: string; repositories: RepositoryConfig[];
  tools?: Record<string, ToolSpec>; timeoutMs: number; maxAttempts: number;
  maxLogBytes?: number; bwrap?: string; shareNet?: boolean; useSystemdRun?: boolean; runnerLimits?: RunnerLimits;
}
export interface ResolvedTool { name: string; path: string; version: string }
export interface ResolvedWorkerConfig {
  worker: string; state: string; keyFile: string; repositories: RepositoryConfig[];
  tools: ResolvedTool[]; timeoutMs: number; maxAttempts: number; maxLogBytes: number;
  bwrap: string; shareNet: boolean; useSystemdRun: boolean;
  runnerLimits?: RunnerLimits;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TOOL_RE = /^[A-Za-z0-9_.-]+$/;
const CPU_QUOTA_RE = /^(?:[1-9]\d*(?:\.\d+)?|0\.\d+)%$/;

export function parseMemoryLimitBytes(value: string): bigint {
  const m = /^([1-9]\d*)([KMGT])?$/.exec(value.trim());
  if (!m) throw new Error(`Config 'runnerLimits.memoryMax' must be positive bytes or end in K, M, G, T (got "${value}")`);
  const mult: Record<string, bigint> = { "": 1n, K: 1024n, M: 1024n ** 2n, G: 1024n ** 3n, T: 1024n ** 4n };
  return BigInt(m[1]) * mult[m[2] ?? ""];
}
const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const resPath = (target: string, base?: string): string =>
  isAbsolute(target) || !base ? resolve(target) : resolve(base, target);
const reqStr = (v: unknown, field: string): string => {
  if (typeof v !== "string" || v.trim().length === 0) throw new Error(`Config '${field}' must be a non-empty string`);
  return v.trim();
};
const optBool = (v: unknown, fallback: boolean, field: string): boolean => {
  if (v === undefined) return fallback;
  if (typeof v !== "boolean") throw new Error(`Config '${field}' must be a boolean`);
  return v;
};

export function validateConfig(raw: unknown, baseDir?: string): ResolvedWorkerConfig {
  if (!isRecord(raw)) throw new Error("Worker config must be a JSON object");
  const worker = reqStr(raw.worker, "worker");
  const state = resPath(reqStr(raw.state, "state"), baseDir);
  const keyFile = resPath(reqStr(raw.keyFile, "keyFile"), baseDir);
  if (typeof raw.timeoutMs !== "number" || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs <= 0) {
    throw new Error("Config 'timeoutMs' must be a positive integer");
  }
  if (typeof raw.maxAttempts !== "number" || !Number.isInteger(raw.maxAttempts) || raw.maxAttempts < 1) {
    throw new Error("Config 'maxAttempts' must be an integer >= 1");
  }
  if (!Array.isArray(raw.repositories)) throw new Error("Config 'repositories' must be an array");

  const seen = new Set<string>();
  const repositories: RepositoryConfig[] = raw.repositories.map((entry, idx) => {
    if (!isRecord(entry)) throw new Error(`repositories[${idx}] must be an object`);
    if (typeof entry.name !== "string" || !REPO_RE.test(entry.name)) throw new Error(`repositories[${idx}].name invalid`);
    if (seen.has(entry.name)) throw new Error(`Duplicate repository: ${entry.name}`);
    seen.add(entry.name);
    const check = entry.check ?? "./scripts/check";
    if (check !== "./scripts/check" && check !== "./bin/check") throw new Error(`repositories[${idx}].check invalid`);
    if (entry.package !== undefined && entry.package !== "./scripts/check-package") {
      throw new Error(`repositories[${idx}].package invalid`);
    }
    const nix = optBool(entry.nix, false, `repositories[${idx}].nix`);
    return { name: entry.name, check, ...(entry.package ? { package: entry.package } : {}), ...(nix ? { nix: true } : {}) };
  });

  const tools: ResolvedTool[] = [];
  if (raw.tools !== undefined) {
    if (!isRecord(raw.tools)) throw new Error("Config 'tools' must be an object");
    for (const name of Object.keys(raw.tools).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (!TOOL_RE.test(name)) throw new Error(`Invalid tool name: ${name}`);
      const spec = raw.tools[name];
      if (spec === undefined) continue;
      if (typeof spec === "string") {
        const p = reqStr(spec, `tools.${name}`);
        tools.push({ name, path: resPath(p, baseDir), version: p });
      } else if (isRecord(spec)) {
        const p = reqStr(spec.path, `tools.${name}.path`);
        tools.push({ name, path: resPath(p, baseDir), version: spec.version !== undefined ? reqStr(spec.version, `tools.${name}.version`) : p });
      } else throw new Error(`tools.${name} must be a path string or { path, version? }`);
    }
  }

  let runnerLimits: RunnerLimits | undefined;
  if (raw.runnerLimits !== undefined) {
    if (!isRecord(raw.runnerLimits)) throw new Error("Config 'runnerLimits' must be an object");
    const cpuQuota = raw.runnerLimits.cpuQuota !== undefined ? reqStr(raw.runnerLimits.cpuQuota, "runnerLimits.cpuQuota") : undefined;
    const memoryMax = raw.runnerLimits.memoryMax !== undefined ? reqStr(raw.runnerLimits.memoryMax, "runnerLimits.memoryMax") : undefined;
    if (cpuQuota !== undefined && !CPU_QUOTA_RE.test(cpuQuota)) throw new Error(`Config 'runnerLimits.cpuQuota' must be like "200%" (got "${cpuQuota}")`);
    if (memoryMax !== undefined) parseMemoryLimitBytes(memoryMax);
    if (cpuQuota || memoryMax) runnerLimits = { ...(cpuQuota ? { cpuQuota } : {}), ...(memoryMax ? { memoryMax } : {}) };
  }

  let maxLogBytes = DEFAULT_MAX_LOG_BYTES;
  if (raw.maxLogBytes !== undefined) {
    if (typeof raw.maxLogBytes !== "number" || !Number.isInteger(raw.maxLogBytes) || raw.maxLogBytes <= 0) throw new Error("Config 'maxLogBytes' invalid");
    maxLogBytes = raw.maxLogBytes;
  }

  return {
    worker, state, keyFile, repositories, tools,
    timeoutMs: raw.timeoutMs, maxAttempts: raw.maxAttempts, maxLogBytes,
    bwrap: raw.bwrap !== undefined ? reqStr(raw.bwrap, "bwrap") : "bwrap",
    shareNet: optBool(raw.shareNet, true, "shareNet"),
    useSystemdRun: optBool(raw.useSystemdRun, true, "useSystemdRun"),
    ...(runnerLimits ? { runnerLimits } : {}),
  };
}

export async function loadConfig(configPath: string): Promise<ResolvedWorkerConfig> {
  const abs = resolve(configPath);
  return validateConfig(JSON.parse(await readFile(abs, "utf8")) as unknown, dirname(abs));
}

export function findRepository(config: ResolvedWorkerConfig, name: string): RepositoryConfig {
  const repo = config.repositories.find((e) => e.name === name);
  if (!repo) throw new Error(`Repository is not enrolled: ${name}`);
  return repo;
}

export function buildJobContract(repo: RepositoryConfig, config: ResolvedWorkerConfig): JobContract {
  const tools: Record<string, string> = {};
  for (const t of config.tools) tools[t.name] = t.version;
  return {
    checks: repo.package ? [repo.check, repo.package] : [repo.check],
    capabilities: { nix: Boolean(repo.nix), shareNet: config.shareNet },
    tools,
    timeoutMs: config.timeoutMs,
    maxLogBytes: config.maxLogBytes,
    ...(config.runnerLimits ? { limits: { ...config.runnerLimits } } : {}),
    sandboxContract: SANDBOX_CONTRACT_VERSION,
  };
}
