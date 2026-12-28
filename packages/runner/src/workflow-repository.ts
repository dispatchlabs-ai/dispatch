import { execFile } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createCliCiClient } from "@dispatch/ci/client";
import { localCommand } from "@dispatch/ci/command";
import type { TrustedKeys } from "@dispatch/ci/receipt";
import type { Policy, Requirement } from "@dispatch/workflow";
import type { Git } from "@dispatch/workflow/git";
import { createRepositoryHost, githubPullRequests, type RepositoryHost } from "@dispatch/workflow/repository";

export type HostCiConfig =
  | string
  | {
      /** Path to the `dispatch-ci` config file. */
      config: string;
      /** Optional command vector used to invoke `dispatch-ci`. */
      command?: string[];
    };

export type HostRepositoryConfig = {
  /** `owner/name`, as CI and policies know it. */
  name: string;
  /** The person's own checkout. Runs work in worktrees of it and never in it. */
  checkout: string;
  remote?: string;
  base?: string;
  /** A folder outside `checkout` for runs' worktrees. */
  worktrees: string;
  /** Commands a CI receipt must show as passed. */
  requiredChecks: string[];
  /** Path to the `dispatch-ci` config file, or `{ config, command }`. */
  ci: HostCiConfig;
  /** Worker name to public key PEM file paths. */
  trustedKeys: Record<string, string[]>;
  /** Merge policy. Its `target` is this repository and base, as `owner/name#base`. Absent means nothing merges. */
  policy?: Policy;
};

export type PreparedRepository = {
  readonly prepared: true;
  readonly name: string;
  readonly checkout: string;
  readonly remote: string;
  readonly base: string;
  readonly worktrees: string;
  readonly requiredChecks: readonly string[];
  readonly ciConfig: string;
  readonly ciCommand?: readonly string[];
  readonly trustedKeys: TrustedKeys;
  readonly policy?: Policy;
  readonly host: RepositoryHost;
};

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ACTION_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const REPO_KEYS = ["name", "checkout", "remote", "base", "worktrees", "requiredChecks", "ci", "trustedKeys", "policy"] as const;
const CI_KEYS = ["config", "command"] as const;
const POLICY_KEYS = ["target", "allows", "requires"] as const;

const sourceFiles = new WeakMap<object, string>();

export function rememberRepositorySource(config: HostRepositoryConfig, filename: string): void {
  sourceFiles.set(config, filename);
}

function isPreparedRepository(value: HostRepositoryConfig | PreparedRepository): value is PreparedRepository {
  return typeof value === "object" && value !== null && "prepared" in value && value.prepared === true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`${label} has an unsupported setting ${key}. It accepts ${allowed.join(", ")}.`);
    }
  }
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function gitRefToken(value: unknown, label: string): string {
  const token = nonEmptyString(value, label);
  if (token.startsWith("-") || /\s/.test(token)) {
    throw new Error(`${label} must not start with "-" or contain whitespace.`);
  }
  return token;
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveRealPath(target: string): Promise<string> {
  const absolute = resolve(target);
  const missing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const real = await realpath(current);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(relative(parent, current));
      current = parent;
    }
  }
}

function validatePolicy(raw: unknown): Policy {
  if (!isPlainObject(raw)) throw new Error("repository.policy must be an object with target, allows and requires.");
  checkAllowedKeys(raw, POLICY_KEYS, "repository.policy");
  const target = nonEmptyString(raw.target, "repository.policy.target");
  if (!Array.isArray(raw.allows)) throw new Error("repository.policy.allows must be a list of action names.");
  const allows = raw.allows.map((item, idx) => {
    const action = nonEmptyString(item, `repository.policy.allows[${idx}]`);
    if (!ACTION_NAME.test(action)) throw new Error(`repository.policy.allows[${idx}] must be a lower-case action name.`);
    return action;
  });
  if (!Array.isArray(raw.requires)) throw new Error("repository.policy.requires must be a list of requirements.");
  const requires: Requirement[] = raw.requires.map((item, idx) => {
    const label = `repository.policy.requires[${idx}]`;
    if (!isPlainObject(item)) throw new Error(`${label} must be an object with either receipt or review.`);
    const hasReceipt = Object.hasOwn(item, "receipt");
    const hasReview = Object.hasOwn(item, "review");
    if (hasReceipt === hasReview) {
      throw new Error(`${label} must set exactly one of receipt or review.`);
    }
    if (hasReceipt) {
      checkAllowedKeys(item, ["receipt"], label);
      return { receipt: nonEmptyString(item.receipt, `${label}.receipt`) };
    }
    checkAllowedKeys(item, ["review", "independent"], label);
    const review = nonEmptyString(item.review, `${label}.review`);
    if (item.independent !== undefined && typeof item.independent !== "boolean") {
      throw new Error(`${label}.independent must be a boolean.`);
    }
    return item.independent === undefined ? { review } : { review, independent: item.independent };
  });
  return { target, allows, requires };
}

function validateCiCommand(raw: unknown, transformFirst?: (token: string) => string): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("repository.ci.command must be a non-empty list of strings.");
  }
  return raw.map((part, idx) => {
    const token = nonEmptyString(part, `repository.ci.command[${idx}]`);
    return idx === 0 && transformFirst ? transformFirst(token) : token;
  });
}

function resolveCiPaths(raw: unknown, resolvePath: (value: string) => string): HostCiConfig {
  if (typeof raw === "string") return resolvePath(raw);
  if (!isPlainObject(raw)) {
    throw new Error("repository.ci must be a config file path or an object with config and optional command.");
  }
  checkAllowedKeys(raw, CI_KEYS, "repository.ci");
  const config = resolvePath(nonEmptyString(raw.config, "repository.ci.config"));
  if (raw.command === undefined) return { config };
  const command = validateCiCommand(raw.command, token =>
    token.startsWith("./") || token.startsWith("../") || token.startsWith("~/") ? resolvePath(token) : token);
  return { config, command };
}

/** Resolve file paths in `host.json`'s `repository` block relative to the config file directory. */
export function resolveHostRepositoryPaths(
  raw: unknown,
  resolvePath: (value: string) => string,
  configFile?: string,
): HostRepositoryConfig {
  if (!isPlainObject(raw)) throw new Error("repository must be a JSON object.");
  checkAllowedKeys(raw, REPO_KEYS, "repository");
  if (!isPlainObject(raw.trustedKeys)) {
    throw new Error("repository.trustedKeys must map worker names to lists of public key file paths.");
  }
  const trustedKeys: Record<string, string[]> = {};
  for (const [worker, files] of Object.entries(raw.trustedKeys)) {
    if (!worker.trim()) throw new Error("repository.trustedKeys worker names must be non-empty strings.");
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error(`repository.trustedKeys.${worker} must be a non-empty list of public key file paths.`);
    }
    trustedKeys[worker] = files.map((file, idx) => resolvePath(nonEmptyString(file, `repository.trustedKeys.${worker}[${idx}]`)));
  }
  const resolved: HostRepositoryConfig = {
    ...(raw as HostRepositoryConfig),
    checkout: resolvePath(nonEmptyString(raw.checkout, "repository.checkout")),
    worktrees: resolvePath(nonEmptyString(raw.worktrees, "repository.worktrees")),
    ci: resolveCiPaths(raw.ci, resolvePath),
    trustedKeys,
  };
  if (configFile) rememberRepositorySource(resolved, configFile);
  return resolved;
}

function runProcess(
  file: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveResult) => {
    execFile(file, args, { ...options, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolveResult({ code: 0, stdout, stderr });
      const rawCode = (error as NodeJS.ErrnoException & { code?: unknown }).code;
      resolveResult({ code: typeof rawCode === "number" ? rawCode : 128, stdout: stdout ?? "", stderr: stderr || error.message });
    });
  });
}

const runGit: Git = (cwd, args) =>
  runProcess("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000 });

const runGh = (args: string[]) =>
  runProcess("gh", args, { env: process.env, timeout: 60_000 });

async function assertRegularFile(filePath: string, label: string): Promise<string> {
  if (!isAbsolute(filePath)) throw new Error(`${label} must be an absolute path.`);
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`${label} does not exist: ${filePath}`);
    }
    throw error;
  }
  const real = await realpath(filePath);
  const targetInfo = info.isSymbolicLink() ? await lstat(real) : info;
  if (!targetInfo.isFile()) throw new Error(`${label} must be a regular file: ${filePath}`);
  return real;
}

/** Validate host `repository` settings at startup, load Ed25519 keys, and enforce host/worktree boundaries. */
export async function prepareHostRepository(
  config: HostRepositoryConfig | PreparedRepository,
  options: { workingDirs?: readonly string[]; configFile?: string } = {},
): Promise<PreparedRepository> {
  if (isPreparedRepository(config)) return config;
  if (!isPlainObject(config)) throw new Error("repository must be a JSON object.");
  checkAllowedKeys(config, REPO_KEYS, "repository");

  const name = nonEmptyString(config.name, "repository.name");
  if (!REPO_NAME.test(name)) {
    throw new Error(`repository.name must be in owner/name form (got ${JSON.stringify(name)}).`);
  }

  const checkoutInput = nonEmptyString(config.checkout, "repository.checkout");
  if (!isAbsolute(checkoutInput)) throw new Error("repository.checkout must be an absolute path.");
  let checkoutReal: string;
  try {
    checkoutReal = await realpath(checkoutInput);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`repository.checkout does not exist: ${checkoutInput}`);
    }
    throw error;
  }
  if (!(await lstat(checkoutReal)).isDirectory()) {
    throw new Error(`repository.checkout must be a directory: ${checkoutInput}`);
  }
  const gitCheck = await runGit(checkoutReal, ["rev-parse", "--git-dir"]);
  if (gitCheck.code !== 0) {
    throw new Error(`repository.checkout is not a Git repository: ${checkoutReal}`);
  }

  const remote = config.remote === undefined ? "origin" : gitRefToken(config.remote, "repository.remote");
  const base = config.base === undefined ? "main" : gitRefToken(config.base, "repository.base");

  const worktreesInput = nonEmptyString(config.worktrees, "repository.worktrees");
  if (!isAbsolute(worktreesInput)) throw new Error("repository.worktrees must be an absolute path.");
  const worktreesReal = await resolveRealPath(worktreesInput);
  if (within(checkoutReal, worktreesReal) || within(worktreesReal, checkoutReal)) {
    throw new Error("repository.worktrees must be outside repository.checkout (and must not contain it).");
  }

  if (!Array.isArray(config.requiredChecks)) {
    throw new Error("repository.requiredChecks must be a list of check commands.");
  }
  const requiredChecks = config.requiredChecks.map((item, idx) => nonEmptyString(item, `repository.requiredChecks[${idx}]`));

  let ciConfigInput: string;
  let ciCommand: string[] | undefined;
  if (typeof config.ci === "string") {
    ciConfigInput = nonEmptyString(config.ci, "repository.ci");
  } else if (isPlainObject(config.ci)) {
    checkAllowedKeys(config.ci, CI_KEYS, "repository.ci");
    ciConfigInput = nonEmptyString(config.ci.config, "repository.ci.config");
    if (config.ci.command !== undefined) ciCommand = validateCiCommand(config.ci.command);
  } else {
    throw new Error("repository.ci must be a config file path or an object with config and optional command.");
  }
  const ciConfigReal = await assertRegularFile(ciConfigInput, "repository.ci");

  if (!isPlainObject(config.trustedKeys)) {
    throw new Error("repository.trustedKeys must map worker names to lists of public key file paths.");
  }
  const trustedKeys: Record<string, string[]> = {};
  const trustedKeyFiles: { worker: string; path: string }[] = [];
  for (const [worker, files] of Object.entries(config.trustedKeys)) {
    if (!worker.trim()) throw new Error("repository.trustedKeys worker names must be non-empty strings.");
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error(`repository.trustedKeys.${worker} must be a non-empty list of public key file paths.`);
    }
    const pems: string[] = [];
    for (let idx = 0; idx < files.length; idx++) {
      const label = `repository.trustedKeys.${worker}[${idx}]`;
      const keyReal = await assertRegularFile(nonEmptyString(files[idx], label), label);
      const pem = await readFile(keyReal, "utf8");
      try {
        const key = createPublicKey(pem);
        if (key.asymmetricKeyType !== "ed25519") {
          throw new Error(`unsupported key type ${key.asymmetricKeyType ?? "unknown"}`);
        }
      } catch (error) {
        throw new Error(`${label} (${keyReal}) is not a valid Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`);
      }
      pems.push(pem);
      trustedKeyFiles.push({ worker, path: keyReal });
    }
    trustedKeys[worker] = pems;
  }

  const policy = config.policy === undefined ? undefined : validatePolicy(config.policy);

  // Enforce that host-owned CI config and trusted public keys do not live inside any agent working folder.
  const protectedDirs = [
    checkoutReal,
    worktreesReal,
    ...(await Promise.all((options.workingDirs ?? []).filter(Boolean).map(resolveRealPath))),
  ];
  for (const dir of protectedDirs) {
    if (within(dir, ciConfigReal)) {
      throw new Error(`repository.ci (${ciConfigReal}) must not live inside an agent working folder (${dir}).`);
    }
    for (const keyFile of trustedKeyFiles) {
      if (within(dir, keyFile.path)) {
        throw new Error(`repository.trustedKeys.${keyFile.worker} (${keyFile.path}) must not live inside an agent working folder (${dir}).`);
      }
    }
  }
  const sourceFile = options.configFile ?? sourceFiles.get(config);
  if (sourceFile) {
    const sourceReal = await resolveRealPath(sourceFile);
    for (const dir of [checkoutReal, worktreesReal]) {
      if (within(dir, sourceReal)) {
        throw new Error(`Host settings file (${sourceReal}) must not live inside ${dir}.`);
      }
    }
  }

  // Created here, so settings it refuses, such as a policy for another target, stop the host at start.
  const host = createRepositoryHost({
    repository: name,
    checkout: checkoutReal,
    remote,
    base,
    worktrees: worktreesReal,
    git: runGit,
    ci: createCliCiClient({ configPath: ciConfigReal, command: ciCommand ?? localCommand() }),
    trustedKeys,
    requiredChecks,
    ...(policy ? { policy } : {}),
    pullRequest: githubPullRequests(runGh, name),
  });
  return {
    prepared: true,
    name,
    checkout: checkoutReal,
    remote,
    base,
    worktrees: worktreesReal,
    requiredChecks,
    ciConfig: ciConfigReal,
    ...(ciCommand ? { ciCommand } : {}),
    trustedKeys,
    ...(policy ? { policy } : {}),
    host,
  };
}
