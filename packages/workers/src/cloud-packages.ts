import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";

const execFileAsync = promisify(execFile);

const PACKAGE_SPEC_RE = /^[A-Za-z0-9@._/+:~=<>!\[\],-]+$/;
const MAX_PACKAGES_PER_CALL = 32;
const MAX_OUTPUT_BYTES = 16_000;

export interface WorkerPackageEnv {
  toolsRoot: string;
  binDir: string;
  venvDir: string;
  venvBinDir: string;
  npmPrefix: string;
  npmBinDir: string;
}

/**
 * Configure a writable per-container tool directory on PATH so packages installed
 * at runtime (via `install_packages` or shell commands) remain immediately runnable
 * for the lifetime of this ephemeral worker.
 */
export async function prepareWorkerPackageEnv(
  toolsRoot = process.env.DISPATCH_TOOLS_ROOT?.trim() || "/tmp/dispatch-tools",
): Promise<WorkerPackageEnv> {
  const binDir = join(toolsRoot, "bin");
  const venvDir = join(toolsRoot, "venv");
  const venvBinDir = join(venvDir, "bin");
  const npmPrefix = join(toolsRoot, "npm");
  const npmBinDir = join(npmPrefix, "bin");

  await Promise.all([
    mkdir(binDir, { recursive: true }),
    mkdir(npmBinDir, { recursive: true }),
  ]);

  const dirs = [binDir, venvBinDir, npmBinDir];
  const current = (process.env.PATH ?? "").split(":").filter(Boolean);
  const next = [...dirs.filter(dir => !current.includes(dir)), ...current];
  process.env.PATH = next.join(":");
  if (!process.env.UV_TOOL_BIN_DIR) process.env.UV_TOOL_BIN_DIR = binDir;
  if (!process.env.NPM_CONFIG_PREFIX) process.env.NPM_CONFIG_PREFIX = npmPrefix;
  if (!process.env.PIP_DISABLE_PIP_VERSION_CHECK) process.env.PIP_DISABLE_PIP_VERSION_CHECK = "1";

  return { toolsRoot, binDir, venvDir, venvBinDir, npmPrefix, npmBinDir };
}

function validatePackages(kind: string, names: readonly string[] | undefined): string[] {
  if (!names?.length) return [];
  if (names.length > MAX_PACKAGES_PER_CALL) {
    throw new Error(`Too many ${kind} packages requested (max ${MAX_PACKAGES_PER_CALL} per call).`);
  }
  const clean: string[] = [];
  for (const raw of names) {
    const spec = raw.trim();
    if (!spec || spec.length > 200 || spec.startsWith("-") || !PACKAGE_SPEC_RE.test(spec)) {
      throw new Error(`Invalid ${kind} package specifier: ${JSON.stringify(raw)}`);
    }
    if (!clean.includes(spec)) clean.push(spec);
  }
  return clean;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync("sh", ["-c", `command -v "$1" >/dev/null 2>&1`, "_", command], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

function truncateTail(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text.trim();
  return `[...truncated]\n${buf.subarray(buf.byteLength - maxBytes).toString("utf8").trim()}`;
}

async function runInstaller(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      env: { ...process.env, ...options.env },
      signal: options.signal,
      timeout: options.timeoutMs ?? 300_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    const err = error as { message?: string; stdout?: string; stderr?: string };
    const detail = [err.stderr, err.stdout].filter(Boolean).join("\n").trim();
    const message = detail ? `${err.message ?? "Command failed"}\n${truncateTail(detail, 4_000)}` : (err.message ?? String(error));
    throw new Error(message);
  }
}

async function installSystemPackages(
  packages: string[],
  env: WorkerPackageEnv,
  signal?: AbortSignal,
): Promise<{ manager: "apt-get" | "apk"; packages: string[] }> {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const hasApt = await commandExists("apt-get");
  const hasApk = !hasApt && (await commandExists("apk"));
  if (!hasApt && !hasApk) {
    throw new Error("No supported system package manager (apt-get or apk) is available in this container.");
  }

  const manager = hasApt ? "apt-get" : "apk";
  const prefix: string[] = [];
  if (!isRoot) {
    const hasSudo = await commandExists("sudo");
    if (!hasSudo) {
      throw new Error(
        `System package install (${manager}) requires root or passwordless sudo. ` +
        `This container runs unprivileged without sudo; Python and npm packages still work without root.`,
      );
    }
    try {
      await runInstaller("sudo", ["-n", manager, "--version"], { signal, timeoutMs: 10_000 });
    } catch {
      throw new Error(
        `Passwordless sudo is not enabled for ${manager} in this container image. ` +
        `Python and npm packages can still be installed without root.`,
      );
    }
    prefix.push("sudo", "-n");
  }

  const runSys = (cmdArgs: string[]) =>
    runInstaller(prefix[0] ?? manager, [...prefix.slice(1), ...(prefix.length ? [manager] : []), ...cmdArgs], {
      env: { DEBIAN_FRONTEND: "noninteractive" },
      signal,
    });

  if (manager === "apt-get") {
    const stamp = join(env.toolsRoot, ".apt-updated");
    const updated = await fileExists(stamp);
    if (!updated) {
      await runSys(["update", "-qq"]);
      await writeFile(stamp, `${new Date().toISOString()}\n`).catch(() => {});
    }
    const installArgs = [
      "install", "-y", "--no-install-recommends", "-qq",
      "-o", "Dpkg::Options::=--force-confdef",
      "-o", "Dpkg::Options::=--force-confold",
      "--", ...packages,
    ];
    try {
      await runSys(installArgs);
    } catch (error) {
      if (!updated) throw error;
      await runSys(["update", "-qq"]);
      await runSys(installArgs);
    }
  } else {
    await runSys(["add", "--no-cache", "--", ...packages]);
  }
  return { manager, packages };
}

async function installPythonPackages(
  packages: string[],
  env: WorkerPackageEnv,
  signal?: AbortSignal,
): Promise<{ installer: "uv" | "pip"; venvPython: string; packages: string[] }> {
  const venvPython = join(env.venvBinDir, "python");
  const hasUv = await commandExists("uv");
  const venvExists = await fileExists(venvPython);

  if (!venvExists) {
    if (hasUv) {
      await runInstaller("uv", ["venv", env.venvDir], { signal });
    } else if (await commandExists("python3")) {
      await runInstaller("python3", ["-m", "venv", env.venvDir], { signal });
    } else {
      throw new Error("Neither uv nor python3 is installed in this container.");
    }
  }

  if (hasUv) {
    await runInstaller("uv", ["pip", "install", "--python", venvPython, "--", ...packages], { signal });
    return { installer: "uv", venvPython, packages };
  }

  const venvPip = join(env.venvBinDir, "pip");
  await runInstaller(venvPip, ["install", "--no-input", "--", ...packages], { signal });
  return { installer: "pip", venvPython, packages };
}

async function installNpmPackages(
  packages: string[],
  env: WorkerPackageEnv,
  signal?: AbortSignal,
): Promise<{ npmPrefix: string; packages: string[] }> {
  if (!(await commandExists("npm"))) {
    throw new Error("npm is not installed in this container.");
  }
  await runInstaller(
    "npm",
    ["install", "-g", "--prefix", env.npmPrefix, "--no-audit", "--no-fund", "--", ...packages],
    { signal },
  );
  return { npmPrefix: env.npmPrefix, packages };
}

async function listInstalledBins(env: WorkerPackageEnv): Promise<string[]> {
  const found = new Set<string>();
  for (const dir of [env.binDir, env.venvBinDir, env.npmBinDir]) {
    try {
      for (const name of await readdir(dir)) {
        if (!name.startsWith("activate") && !name.startsWith(".")) found.add(name);
      }
    } catch { /* directory may not exist yet */ }
  }
  return [...found].sort().slice(0, 80);
}

/**
 * Pi Durable extension allowing an ephemeral cloud worker agent to install missing
 * system (`apt`/`apk`), Python (`uv`/`pip`), and Node (`npm`) packages on the fly.
 */
export function createPackageInstallExtension(env: WorkerPackageEnv): Extension {
  const installPackagesTool = defineTool({
    name: "install_packages",
    description:
      "Install missing CLI tools, libraries, or system packages in this ephemeral worker container. " +
      "Supports system packages (`apt` on Debian/Ubuntu or `apk` on Alpine), Python packages (`python`, installed into a session venv on PATH), " +
      "and Node/npm CLI packages (`npm`, installed into a writable prefix on PATH). Installed binaries remain available for the rest of this session.",
    parameters: Type.Object({
      apt: Type.Optional(
        Type.Array(Type.String(), {
          description: "System packages to install via apt-get (or apk on Alpine), e.g. [\"ffmpeg\", \"tesseract-ocr\", \"poppler-utils\"].",
        }),
      ),
      python: Type.Optional(
        Type.Array(Type.String(), {
          description: "Python packages/CLIs to install into the session venv on PATH (via uv or pip), e.g. [\"faster-whisper\", \"pdfplumber\"].",
        }),
      ),
      npm: Type.Optional(
        Type.Array(Type.String(), {
          description: "Node/npm packages/CLIs to install globally into the session prefix on PATH.",
        }),
      ),
    }),
    async execute(rawArgs, _api, ctx) {
      const args = (rawArgs ?? {}) as { apt?: string[]; python?: string[]; npm?: string[] };
      const aptPkgs = validatePackages("apt", args.apt);
      const pyPkgs = validatePackages("python", args.python);
      const npmPkgs = validatePackages("npm", args.npm);
      if (!aptPkgs.length && !pyPkgs.length && !npmPkgs.length) {
        throw new Error("Provide at least one package under `apt`, `python`, or `npm`.");
      }

      const result: Record<string, unknown> = {
        toolsRoot: env.toolsRoot,
        venvPython: join(env.venvBinDir, "python"),
      };
      if (aptPkgs.length) {
        result.system = await installSystemPackages(aptPkgs, env, ctx.abortSignal);
      }
      if (pyPkgs.length) {
        result.python = await installPythonPackages(pyPkgs, env, ctx.abortSignal);
      }
      if (npmPkgs.length) {
        result.npm = await installNpmPackages(npmPkgs, env, ctx.abortSignal);
      }
      result.sessionBins = await listInstalledBins(env);
      return {
        output: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result as any,
      };
    },
  });

  return defineExtension({
    name: "dispatch.runtime-packages",
    tools: [installPackagesTool],
    sections: [
      section(
        "runtime_packages",
        () =>
          `This worker runs in an ephemeral container. If a task requires a CLI tool, media/document utility, or library that is not pre-installed, call \`install_packages\` (\`apt\`, \`python\`, \`npm\`) to install it for this session. Installed CLIs and the Python venv (${env.venvBinDir}) are automatically on PATH.`,
      ),
    ],
  });
}
