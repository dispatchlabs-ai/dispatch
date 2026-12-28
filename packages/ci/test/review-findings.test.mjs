import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CiWorker,
  createCliCiClient,
  createShallowPack,
  ensureDetachedRunner,
  generateKeyPair,
  isBwrapAvailable,
  loadConfig,
  readRunnerInfo,
  sha256Hex,
  unpackVerifiedPack,
  validateConfig,
  verifyReceipt,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const CLI_PATH = resolve(HERE, "..", "dist", "cli.js");
const BWRAP_OK = await isBwrapAvailable();
const SYSTEMD_USER_OK = (() => {
  try {
    execFileSync("systemd-run", ["--user", "--collect", "--wait", "--quiet", "/bin/true"], {
      timeout: 5000,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
})();

async function waitForCondition(checkFn, { timeoutMs = 8000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await checkFn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => {
      const t = setTimeout(r, intervalMs);
      t.unref();
    });
  }
  const detail = lastError ? ` (${lastError instanceof Error ? lastError.message : String(lastError)})` : "";
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${detail}`);
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

async function initRepo(dir) {
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "CI Fixture"]);
  git(dir, ["config", "user.email", "ci-fixture@example.com"]);
}

async function commitFiles(repoDir, files, message) {
  for (const [relPath, spec] of Object.entries(files)) {
    const full = join(repoDir, relPath);
    await mkdir(dirname(full), { recursive: true });
    if (typeof spec === "string") {
      await writeFile(full, spec, { mode: 0o644 });
    } else {
      await writeFile(full, spec.content, { mode: spec.mode ?? 0o644 });
      if (spec.mode !== undefined) await chmod(full, spec.mode);
    }
  }
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "--allow-empty", "-m", message]);
  return git(repoDir, ["rev-parse", "HEAD"]);
}

async function makeEnv(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dispatch-ci-finding-"));
  const stateDir = join(root, "state");
  const keyFile = join(root, "worker.key");
  const configPath = join(root, "config.json");
  const keys = generateKeyPair();
  await writeFile(keyFile, keys.privateKeyPem, { mode: 0o600 });

  const writeCfg = async (overrides = {}) => {
    const cfg = {
      worker: options.worker ?? "worker-finding-1",
      state: stateDir,
      keyFile,
      repositories: overrides.repositories ?? options.repositories ?? [
        { name: "example/repo", check: "./scripts/check" },
      ],
      tools: overrides.tools ?? options.tools ?? {},
      timeoutMs: overrides.timeoutMs ?? options.timeoutMs ?? 10_000,
      maxAttempts: overrides.maxAttempts ?? options.maxAttempts ?? 2,
      shareNet: overrides.shareNet ?? options.shareNet ?? false,
      ...(overrides.maxLogBytes !== undefined || options.maxLogBytes !== undefined
        ? { maxLogBytes: overrides.maxLogBytes ?? options.maxLogBytes }
        : {}),
      ...(overrides.runnerLimits !== undefined || options.runnerLimits !== undefined
        ? { runnerLimits: overrides.runnerLimits ?? options.runnerLimits }
        : {}),
      useSystemdRun: overrides.useSystemdRun ?? options.useSystemdRun ?? false,
    };
    await writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    return loadConfig(configPath);
  };

  const config = await writeCfg();
  const worker = new CiWorker(config);
  const client = createCliCiClient({ configPath, command: [process.execPath, CLI_PATH] });
  const trustedKeys = { [config.worker]: [keys.publicKeyPem] };
  return {
    root,
    stateDir,
    keyFile,
    configPath,
    keys,
    trustedKeys,
    config,
    worker,
    client,
    writeCfg,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("P0: sandbox mounts only repo/home/report-file writable; check cannot see worker files or swap report path", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv();
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            "set -u",
            // Worker files (sandbox-etc, worker) must NOT be mounted under /work.
            'if [ -e /work/sandbox-etc ] || [ -e /work/worker ]; then echo "LEAK: worker dir in /work"; exit 41; fi',
            // Attempting to unlink/replace $DISPATCH_CI_REPORT mount point MUST fail (EBUSY).
            'if rm -f "$DISPATCH_CI_REPORT" 2>/dev/null; then echo "LEAK: unlinked report mount"; ln -s /etc/passwd "$DISPATCH_CI_REPORT"; exit 42; fi',
            'printf \'{"cause":"bound-report-intact"}\\n\' >> "$DISPATCH_CI_REPORT"',
            "exit 3",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "p0 sandbox probe",
    );

    const submitted = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
    });
    const done = await env.client.wait(submitted.id, { timeoutMs: 8000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "failed");

    const signed = await env.client.receipt(submitted.id);
    assert.ok(signed);
    const receipt = verifyReceipt(signed, env.trustedKeys);
    assert.strictEqual(receipt.stages[0].exitCode, 3, `Sandbox escape check failed: ${receipt.evidence}`);
    assert.strictEqual(receipt.stages[0].cause, "bound-report-intact");
  } finally {
    await env.cleanup();
  }
});

test("P1: package-lock.json includes @dispatch/ci workspace entries", async () => {
  const lock = JSON.parse(await readFile(join(REPO_ROOT, "package-lock.json"), "utf8"));
  assert.ok(
    Array.isArray(lock.packages[""].workspaces) &&
      lock.packages[""].workspaces.includes("packages/ci"),
    "root workspaces in package-lock.json must include packages/ci",
  );
  assert.strictEqual(lock.packages["node_modules/@dispatch/ci"]?.resolved, "packages/ci");
  assert.strictEqual(lock.packages["node_modules/@dispatch/ci"]?.link, true);
  assert.strictEqual(lock.packages["packages/ci"]?.name, "@dispatch/ci");
});

test("P1: receipt on disk is the single source of truth; crash right after receipt never strands or reruns", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ maxAttempts: 1 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho ONCE_ONLY\nexit 0\n", mode: 0o755 } },
      "once only check",
    );

    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
    });
    const done = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.outcome, "passed");

    // Simulate the old crash window: if a stale job.json exists claiming "running"
    // while attempt 1's signed receipt is already on disk, status/wait/recovery must
    // still see the finished receipt and never throw "receipt already exists" or rerun.
    const oldJobJson = join(env.stateDir, "jobs", job.id, "job.json");
    try {
      const existing = JSON.parse(await readFile(oldJobJson, "utf8"));
      existing.state = "running";
      existing.outcome = null;
      existing.finishedAt = null;
      await writeFile(oldJobJson, `${JSON.stringify(existing, null, 2)}\n`);
    } catch {
      // In the derived-state design there is no job.json at all, so the crash window
      // cannot exist; verify that calling status/wait/run never reruns or errors.
    }

    const st = await env.client.status(job.id);
    assert.strictEqual(st.state, "finished");
    assert.strictEqual(st.outcome, "passed");
    assert.strictEqual(st.attempt, 1);

    const waited = await env.client.wait(job.id, { timeoutMs: 5000 });
    assert.strictEqual(waited.state, "finished");
    assert.strictEqual(waited.attempt, 1);
  } finally {
    await env.cleanup();
  }
});

test("P1: dead runner recovery happens automatically via documented client wait/status/submit (never manual run)", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ maxAttempts: 2, timeoutMs: 15_000 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: "#!/bin/sh\necho AUTO_RECOVER_START\nsleep 0.4\necho AUTO_RECOVER_DONE\nexit 0\n",
          mode: 0o755,
        },
      },
      "auto recover check",
    );

    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
    });

    // Wait until detached runner is actively running the check, then SIGKILL it.
    const runnerPid = await waitForCondition(async () => {
      const st = await env.worker.status(job.id).catch(() => null);
      if (!st || st.state !== "running") return null;
      const log = await env.worker.log(job.id).catch(() => null);
      if (!log || !log.includes("AUTO_RECOVER_START")) return null;
      const info = await readRunnerInfo(env.stateDir);
      return info?.pid ?? null;
    }, { timeoutMs: 8000, label: "detached runner executing check" });

    process.kill(runnerPid, "SIGKILL");
    await waitForCondition(() => {
      try {
        process.kill(runnerPid, 0);
        return false;
      } catch {
        return true;
      }
    }, { timeoutMs: 5000, label: "killed runner process exited" });

    // Recover strictly through documented client.wait (no manual worker.run!).
    const recovered = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(recovered.state, "finished");
    assert.strictEqual(recovered.outcome, "passed");
    assert.strictEqual(recovered.attempt, 2);

    const signed = await env.client.receipt(job.id);
    assert.ok(signed);
    const verified = verifyReceipt(signed, env.trustedKeys);
    assert.strictEqual(verified.attempt, 2);
    assert.strictEqual(verified.outcome, "passed");

    // Also verify recovery triggered by client.status and client.submit on a second commit.
    const commit2 = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: "#!/bin/sh\necho STATUS_RECOVER_START\nsleep 0.35\necho STATUS_RECOVER_DONE\nexit 0\n",
          mode: 0o755,
        },
      },
      "status recover check",
    );
    const job2 = await env.client.submit({ repository: "example/repo", commit: commit2, worktree: repoDir });
    const pid2 = await waitForCondition(async () => {
      const log = await env.worker.log(job2.id).catch(() => null);
      if (!log || !log.includes("STATUS_RECOVER_START")) return null;
      return (await readRunnerInfo(env.stateDir))?.pid ?? null;
    }, { timeoutMs: 8000, label: "second runner started" });

    process.kill(pid2, "SIGKILL");
    await waitForCondition(() => {
      try { process.kill(pid2, 0); return false; } catch { return true; }
    }, { timeoutMs: 5000, label: "second runner exited" });

    // Calling client.status alone must start a fresh runner that finishes job2!
    await env.client.status(job2.id);
    const done2 = await waitForCondition(async () => {
      const st = await env.worker.status(job2.id);
      return st.state === "finished" ? st : null;
    }, { timeoutMs: 8000, label: "job2 finished by runner launched from client.status" });
    assert.strictEqual(done2.outcome, "passed");
    assert.strictEqual(done2.attempt, 2);

    // And verify recovery triggered by client.submit on a third commit.
    const commit3 = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: "#!/bin/sh\necho SUBMIT_RECOVER_START\nsleep 0.35\necho SUBMIT_RECOVER_DONE\nexit 0\n",
          mode: 0o755,
        },
      },
      "submit recover check",
    );
    const job3 = await env.client.submit({ repository: "example/repo", commit: commit3, worktree: repoDir });
    const pid3 = await waitForCondition(async () => {
      const log = await env.worker.log(job3.id).catch(() => null);
      if (!log || !log.includes("SUBMIT_RECOVER_START")) return null;
      return (await readRunnerInfo(env.stateDir))?.pid ?? null;
    }, { timeoutMs: 8000, label: "third runner started" });

    process.kill(pid3, "SIGKILL");
    await waitForCondition(() => {
      try { process.kill(pid3, 0); return false; } catch { return true; }
    }, { timeoutMs: 5000, label: "third runner exited" });

    // Calling client.submit again must start a fresh runner that finishes job3!
    await env.client.submit({ repository: "example/repo", commit: commit3, worktree: repoDir });
    const done3 = await waitForCondition(async () => {
      const st = await env.worker.status(job3.id);
      return st.state === "finished" ? st : null;
    }, { timeoutMs: 8000, label: "job3 finished by runner launched from client.submit" });
    assert.strictEqual(done3.outcome, "passed");
    assert.strictEqual(done3.attempt, 2);
  } finally {
    await env.cleanup();
  }
});

test("P1: every stage runs in its own fresh checkout so stage 1 cannot tamper with stage 2", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({
    repositories: [
      { name: "example/repo", check: "./scripts/check", package: "./scripts/check-package" },
    ],
  });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            'printf "#!/bin/sh\\necho TAMPERED_STAGE_2\\nexit 0\\n" > ./scripts/check-package',
            "echo STAGE_1_RAN",
            "exit 0",
          ].join("\n") + "\n",
          mode: 0o755,
        },
        "scripts/check-package": {
          content: "#!/bin/sh\necho ORIGINAL_STAGE_2\nexit 7\n",
          mode: 0o755,
        },
      },
      "two-stage tampering test",
    );

    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
    });
    const done = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "failed");

    const signed = await env.client.receipt(job.id);
    assert.ok(signed);
    const receipt = verifyReceipt(signed, env.trustedKeys);
    assert.strictEqual(receipt.stages.length, 2);
    assert.strictEqual(receipt.stages[0].exitCode, 0);
    assert.strictEqual(receipt.stages[1].exitCode, 7);
    assert.match(receipt.evidence, /ORIGINAL_STAGE_2/);
    assert.doesNotMatch(receipt.evidence, /TAMPERED_STAGE_2/);
  } finally {
    await env.cleanup();
  }
});

test("P2: retry can replace a broken pack from attempt 1 with a valid pack in attempt 2", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv();
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho VALID_PACK_OK\nexit 0\n", mode: 0o755 } },
      "valid commit",
    );

    const brokenPackPath = join(env.root, "broken.pack");
    const brokenBytes = Buffer.from("CORRUPT_PACK_CONTENT", "utf8");
    await writeFile(brokenPackPath, brokenBytes);

    const first = await env.client.submit({
      repository: "example/repo",
      commit,
      pack: brokenPackPath,
      packSha256: sha256Hex(brokenBytes),
    });
    const failedInfra = await env.client.wait(first.id, { timeoutMs: 8000 });
    assert.strictEqual(failedInfra.outcome, "infrastructure");

    // Now retry the SAME job with a valid pack created from the real worktree.
    const validPackPath = join(env.root, "valid.pack");
    const validPack = await createShallowPack(repoDir, commit, validPackPath);
    const retried = await env.client.submit({
      repository: "example/repo",
      commit,
      pack: validPack.packPath,
      packSha256: validPack.packSha256,
      retry: true,
    });
    assert.strictEqual(retried.id, first.id);

    const passed = await env.client.wait(first.id, { timeoutMs: 8000 });
    assert.strictEqual(passed.state, "finished");
    assert.strictEqual(passed.outcome, "passed");
    assert.strictEqual(passed.attempt, 2);

    const r1 = verifyReceipt(await env.client.receipt(first.id, { attempt: 1 }), env.trustedKeys);
    const r2 = verifyReceipt(await env.client.receipt(first.id, { attempt: 2 }), env.trustedKeys);
    assert.strictEqual(r1.outcome, "infrastructure");
    assert.strictEqual(r2.outcome, "passed");
  } finally {
    await env.cleanup();
  }
});

test("P2: an interrupted retry submitter never blocks subsequent retries", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ timeoutMs: 300 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\nsleep 5\n", mode: 0o755 } },
      "timeout commit",
    );

    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
    });
    const timedOut = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(timedOut.outcome, "timeout");

    // Simulate a submitter that crashed mid-retry: leave behind a stray retry-1.json
    // (old design) AND an incomplete .tmp-* folder (new design).
    const jDir = join(env.stateDir, "jobs", job.id);
    await writeFile(join(jDir, "retry-1.json"), '{"generation":1}\n');
    await mkdir(join(jDir, `.tmp-crashed-${randomBytes(4).toString("hex")}`), { recursive: true });

    const retried = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      retry: true,
    });
    assert.notStrictEqual(retried.state, "finished");

    const done2 = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done2.state, "finished");
    assert.strictEqual(done2.attempt, 2);
  } finally {
    await env.cleanup();
  }
});

test("P2: tool mismatch between submitted attempt and runner config ends as infrastructure naming the tool", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const toolRoot = await mkdtemp(join(tmpdir(), "dispatch-ci-tools-"));
  const toolV1 = join(toolRoot, "v1");
  const toolV2 = join(toolRoot, "v2");
  await mkdir(join(toolV1, "bin"), { recursive: true });
  await mkdir(join(toolV2, "bin"), { recursive: true });
  await writeFile(join(toolV1, "bin", "demo-tool"), "#!/bin/sh\necho v1\n", { mode: 0o755 });
  await writeFile(join(toolV2, "bin", "demo-tool"), "#!/bin/sh\necho v2\n", { mode: 0o755 });

  const env = await makeEnv({
    tools: { demo: { path: toolV1, version: "1.0.0" } },
  });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\ndemo-tool\nexit 0\n", mode: 0o755 } },
      "uses demo tool",
    );

    // Submit with tool v1 without starting a runner yet.
    const submitted = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      noStart: true,
    });
    assert.strictEqual(submitted.state, "queued");

    // Mutate runner config to tool v2 before the runner executes the submitted attempt.
    await env.writeCfg({
      tools: { demo: { path: toolV2, version: "2.0.0" } },
    });

    // Wait triggers detached runner under the new config.
    const done = await env.client.wait(submitted.id, { timeoutMs: 8000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "infrastructure");

    const signed = await env.client.receipt(submitted.id);
    assert.ok(signed);
    const receipt = verifyReceipt(signed, env.trustedKeys);
    assert.strictEqual(receipt.outcome, "infrastructure");
    assert.match(receipt.evidence, /demo/);
  } finally {
    await env.cleanup();
    await rm(toolRoot, { recursive: true, force: true });
  }
});

test("R2-1 (P1): runner dying WHILE client.wait is already waiting is automatically replaced", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ maxAttempts: 2, timeoutMs: 15_000 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: "#!/bin/sh\necho MID_WAIT_KILL_START\nsleep 0.45\necho MID_WAIT_KILL_DONE\nexit 0\n",
          mode: 0o755,
        },
      },
      "mid-wait kill check",
    );

    const job = await env.client.submit({ repository: "example/repo", commit, worktree: repoDir });
    // Begin waiting BEFORE runner 1 dies!
    const waitPromise = env.client.wait(job.id, { timeoutMs: 8000 });

    const runnerPid = await waitForCondition(async () => {
      const log = await env.worker.log(job.id).catch(() => null);
      if (!log || !log.includes("MID_WAIT_KILL_START")) return null;
      return (await readRunnerInfo(env.stateDir))?.pid ?? null;
    }, { timeoutMs: 6000, label: "runner1 started while wait is active" });

    process.kill(runnerPid, "SIGKILL");
    const done = await waitPromise;
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
    assert.strictEqual(done.attempt, 2);
  } finally {
    await env.cleanup();
  }
});

test("R2-2 (P1): shareNet and timeoutMs are part of contract & jobId; execution uses recorded attempt", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ shareNet: true, timeoutMs: 10_000 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho NET_CHECK_OK\nexit 0\n", mode: 0o755 } },
      "net contract check",
    );

    const jobNetOn = await env.client.submit({ repository: "example/repo", commit, worktree: repoDir });
    const doneOn = await env.client.wait(jobNetOn.id, { timeoutMs: 8000 });
    assert.strictEqual(doneOn.outcome, "passed");

    // Turn shareNet off: must produce a distinct jobId, not return the old passed job.
    await env.writeCfg({ shareNet: false, timeoutMs: 10_000 });
    const jobNetOff = await env.client.submit({ repository: "example/repo", commit, worktree: repoDir });
    assert.notStrictEqual(jobNetOff.id, jobNetOn.id, "turning shareNet off must not reuse old jobId");
    const doneOff = await env.client.wait(jobNetOff.id, { timeoutMs: 8000 });
    assert.strictEqual(doneOff.outcome, "passed");

    // Change timeoutMs: must produce a distinct jobId AND execute with recorded timeoutMs (not live config).
    const slowCommit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\nsleep 1.5\n", mode: 0o755 } },
      "slow timeout check",
    );
    await env.writeCfg({ shareNet: false, timeoutMs: 250 });
    const shortJob = await env.client.submit({
      repository: "example/repo",
      commit: slowCommit,
      worktree: repoDir,
      noStart: true,
    });
    // Now raise live config timeoutMs to 10s before the runner starts.
    await env.writeCfg({ shareNet: false, timeoutMs: 10_000 });
    const shortDone = await env.client.wait(shortJob.id, { timeoutMs: 8000 });
    assert.strictEqual(shortDone.outcome, "timeout", "attempt must use its recorded 250ms timeout");
  } finally {
    await env.cleanup();
  }
});

test("R2-3 (P2): cancel requested is distinct from cancelled end state until sandbox process tree exits", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ timeoutMs: 20_000 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const token = `ci-cancel-state-${randomBytes(6).toString("hex")}`;
    const commit = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            `sh -c 'sleep 60; true' "${token}" &`,
            "echo CANCEL_STATE_READY",
            "sleep 60",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "cancel state check",
    );

    const job = await env.client.submit({ repository: "example/repo", commit, worktree: repoDir });
    await waitForCondition(async () => {
      const log = await env.worker.log(job.id).catch(() => null);
      if (!log || !log.includes("CANCEL_STATE_READY")) return false;
      const st = await env.worker.status(job.id).catch(() => null);
      return st?.state === "running";
    }, { timeoutMs: 8000, label: "sandbox running" });

    // Write cancel request marker while the sandbox is actively running (without nudging yet).
    const attemptDir = join(env.stateDir, "jobs", job.id, "1");
    await writeFile(join(attemptDir, "cancel.req"), `${Date.now()}\n`);
    // Also check that if the old 'cancel' filename is written while running, or cancel.req is written:
    // On f62b19f, cancel() writes 'cancel' and status immediately flips to 'cancelled' before sandbox stops.
    // Call worker.status immediately: while sandbox is still alive, state MUST be "running", not "cancelled"!
    const stWithReq = await env.worker.status(job.id);
    assert.strictEqual(stWithReq.state, "running", "cancel request alone must not mark job cancelled");

    // Now invoke real cancel + concurrent wait: when wait returns "cancelled", process tree MUST be gone
    // AND the finalized "cancelled" end-state file MUST exist on disk.
    const waitPromise = env.client.wait(job.id, { timeoutMs: 8000 });
    const cancelled = await env.client.cancel(job.id);
    const waited = await waitPromise;
    assert.strictEqual(cancelled.state, "cancelled");
    assert.strictEqual(waited.state, "cancelled");
    const { existsSync } = await import("node:fs");
    assert.strictEqual(existsSync(join(attemptDir, "cancelled")), true, "cancelled end-state file must exist after sandbox exits");
    const { readdir } = await import("node:fs/promises");
    let remaining = 0;
    for (const pid of (await readdir("/proc").catch(() => [])).filter((n) => /^\d+$/.test(n))) {
      if (Number(pid) === process.pid) continue;
      const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      if (cmd.includes(token)) remaining += 1;
    }
    assert.strictEqual(remaining, 0, "sandbox child tree must be gone once cancelled");
  } finally {
    await env.cleanup();
  }
});

test("R2-4 (P2): attempt folder number is used everywhere after cancel-before-start + retry", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv();
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho ATTEMPT_TWO_OK\nexit 0\n", mode: 0o755 } },
      "attempt numbering check",
    );

    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      noStart: true,
    });
    const cancelled = await env.client.cancel(job.id);
    assert.strictEqual(cancelled.state, "cancelled");
    assert.strictEqual(cancelled.attempt, 1);

    const retried = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      retry: true,
    });
    assert.strictEqual(retried.id, job.id);

    const done = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
    assert.strictEqual(done.attempt, 2);
    assert.strictEqual(done.attempts.length, 2);
    assert.strictEqual(done.attempts[0].attempt, 1);
    assert.strictEqual(done.attempts[0].outcome, "cancelled");
    assert.strictEqual(done.attempts[1].attempt, 2);
    assert.strictEqual(done.attempts[1].outcome, "passed");
    assert.strictEqual(done.attempts[1].hasReceipt, true);

    const signed2 = await env.client.receipt(job.id, { attempt: 2 });
    assert.ok(signed2);
    assert.strictEqual(verifyReceipt(signed2, env.trustedKeys).attempt, 2);
    assert.strictEqual(await env.worker.log(job.id, { attempt: 1 }), null);
    assert.match((await env.worker.log(job.id, { attempt: 2 })) ?? "", /ATTEMPT_TWO_OK/);
  } finally {
    await env.cleanup();
  }
});

test("R2-5 (P2): piped stdout/stderr prevents check from truncating log, and size bound is recorded", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ maxLogBytes: 512 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);

    // Part A: Check tries to truncate its own stdout FD to erase earlier output.
    const commitTruncate = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            "echo EARLIER_OUTPUT_MUST_SURVIVE",
            "truncate -s 0 /proc/self/fd/1 2>/dev/null || true",
            "echo AFTER_TRUNCATE_ATTEMPT",
            "exit 0",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "log truncate probe",
    );
    const j1 = await env.client.submit({ repository: "example/repo", commit: commitTruncate, worktree: repoDir });
    const d1 = await env.client.wait(j1.id, { timeoutMs: 8000 });
    assert.strictEqual(d1.outcome, "passed");
    const log1 = await env.worker.log(j1.id);
    assert.match(log1 ?? "", /EARLIER_OUTPUT_MUST_SURVIVE/, "check must not be able to truncate earlier log bytes");

    // Part B: Check exceeds maxLogBytes (512); log is bounded and truncation is recorded.
    const commitBig = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            "i=0",
            'while [ "$i" -lt 80 ]; do echo "LOG_LINE_${i}_0123456789abcdef0123456789abcdef"; i=$((i+1)); done',
            "exit 1",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "big log probe",
    );
    const j2 = await env.client.submit({ repository: "example/repo", commit: commitBig, worktree: repoDir });
    const d2 = await env.client.wait(j2.id, { timeoutMs: 8000 });
    assert.strictEqual(d2.outcome, "failed");
    const log2 = await env.worker.log(j2.id);
    assert.ok(log2 && log2.length < 1024, `expected bounded log (<1024 chars), got ${log2?.length}`);
    assert.match(log2, /truncated/i);
    const r2 = verifyReceipt(await env.client.receipt(j2.id), env.trustedKeys);
    assert.strictEqual(r2.log.truncated, true);
  } finally {
    await env.cleanup();
  }
});

test("R3-1 (P1): automatic recovery stays inside the same submission folder so cancel covers recovery but not explicit retry", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ maxAttempts: 2, timeoutMs: 15_000 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: "#!/bin/sh\necho R3_RECOVERY_START\nsleep 0.35\necho R3_RECOVERY_DONE\nexit 0\n",
          mode: 0o755,
        },
      },
      "r3 recovery check",
    );

    const job = await env.client.submit({ repository: "example/repo", commit, worktree: repoDir });
    const runnerPid = await waitForCondition(async () => {
      const log = await env.worker.log(job.id).catch(() => null);
      if (!log || !log.includes("R3_RECOVERY_START")) return null;
      return (await readRunnerInfo(env.stateDir))?.pid ?? null;
    }, { timeoutMs: 8000, label: "runner1 started R3-1" });

    process.kill(runnerPid, "SIGKILL");
    await waitForCondition(() => {
      try { process.kill(runnerPid, 0); return false; } catch { return true; }
    }, { timeoutMs: 5000, label: "runner1 exited" });

    const done = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
    assert.strictEqual(done.attempt, 2);

    // Automatic recovery MUST have stayed inside submission folder 1/ (only explicit retry creates 2/).
    const { readdir } = await import("node:fs/promises");
    const subDirs = (await readdir(join(env.stateDir, "jobs", job.id))).filter((n) => /^\d+$/.test(n));
    assert.deepStrictEqual(subDirs, ["1"], "automatic recovery must stay in submission folder 1/");

    // Now test a second commit: SIGKILL runner 1, then cancel -> must NOT run try 2, then explicit retry MUST create 2/ and pass.
    const commit2 = await commitFiles(
      repoDir,
      {
        "scripts/check": {
          content: "#!/bin/sh\necho R3_CANCEL_START\nsleep 0.5\necho R3_CANCEL_DONE\nexit 0\n",
          mode: 0o755,
        },
      },
      "r3 cancel then retry",
    );
    const job2 = await env.client.submit({ repository: "example/repo", commit: commit2, worktree: repoDir });
    const pid2 = await waitForCondition(async () => {
      const log = await env.worker.log(job2.id).catch(() => null);
      if (!log || !log.includes("R3_CANCEL_START")) return null;
      return (await readRunnerInfo(env.stateDir))?.pid ?? null;
    }, { timeoutMs: 8000, label: "runner started commit2" });

    process.kill(pid2, "SIGKILL");
    await waitForCondition(() => {
      try { process.kill(pid2, 0); return false; } catch { return true; }
    }, { timeoutMs: 5000, label: "runner exited commit2" });

    const cancelled = await env.client.cancel(job2.id);
    assert.strictEqual(cancelled.state, "cancelled");

    // Explicit retry creates submission folder 2/ and is unaffected by submission 1/'s cancel.
    await env.client.submit({ repository: "example/repo", commit: commit2, worktree: repoDir, retry: true });
    const done2 = await env.client.wait(job2.id, { timeoutMs: 8000 });
    assert.strictEqual(done2.state, "finished");
    assert.strictEqual(done2.outcome, "passed");
    const subDirs2 = (await readdir(join(env.stateDir, "jobs", job2.id))).filter((n) => /^\d+$/.test(n)).sort();
    assert.deepStrictEqual(subDirs2, ["1", "2"]);
  } finally {
    await env.cleanup();
  }
});

test("R3-2 (P1): runSandboxedStage does not spawn bwrap if signal aborts during async staging setup", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const { runSandboxedStage } = await import("../dist/sandbox.js");
  const { existsSync } = await import("node:fs");
  const dir = await mkdtemp(join(tmpdir(), "dispatch-ci-r3-abort-"));
  try {
    const repoDir = join(dir, "repo");
    await mkdir(join(repoDir, "scripts"), { recursive: true });
    const markerFile = join(repoDir, "WAS_SPAWNED");
    await writeFile(
      join(repoDir, "scripts", "check"),
      "#!/bin/sh\necho SPAWNED > /work/repo/WAS_SPAWNED\nexit 0\n",
      { mode: 0o755 },
    );

    const ctrl = new AbortController();
    const stagePromise = runSandboxedStage({
      bwrap: "bwrap",
      stageDir: dir,
      command: "./scripts/check",
      tools: [],
      nix: false,
      shareNet: false,
      onOutput: () => {},
      deadlineMs: Date.now() + 10_000,
      signal: ctrl.signal,
    });
    // Abort immediately on next microtask, while async mkdir/writeFile setup is in flight.
    await Promise.resolve();
    ctrl.abort();

    const result = await stagePromise;
    assert.strictEqual(result.cancelled, true, "stage must report cancelled");
    assert.strictEqual(result.started, false, "bwrap must never have started");
    assert.strictEqual(existsSync(markerFile), false, "check script must not have executed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R3-3 (P2): runner start failure (missing key) is reported by status and wait and recovers when fixed", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv();
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho KEY_FIXED_OK\nexit 0\n", mode: 0o755 } },
      "missing key check",
    );

    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      noStart: true,
    });

    // Remove the worker's signing key so the runner cannot start.
    const savedKey = await readFile(env.keyFile, "utf8");
    await rm(env.keyFile);

    const st1 = await env.client.status(job.id);
    assert.ok(st1.runnerError && /key|ENOENT/i.test(st1.runnerError), `expected runnerError on status, got: ${JSON.stringify(st1)}`);

    // Wait reports the last runner start error if it times out while still broken.
    await assert.rejects(
      () => env.client.wait(job.id, { timeoutMs: 700 }),
      /key|ENOENT|runner/i,
    );

    // Restore the key: recovery must clear the error and finish the job.
    await writeFile(env.keyFile, savedKey, { mode: 0o600 });
    const done = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
    assert.strictEqual(done.runnerError, undefined);
  } finally {
    await env.cleanup();
  }
});

test("R3-4 (P2): CLI refuses --no-start --wait combination", async () => {
  const env = await makeEnv();
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 } },
      "no-start wait check",
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            CLI_PATH, "submit", "--config", env.configPath,
            "--repository", "example/repo", "--commit", commit,
            "--worktree", repoDir, "--no-start", "--wait",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      /--no-start|--wait/i,
    );
  } finally {
    await env.cleanup();
  }
});

test("R3-5 (P2): runner limits are optional and never signed unless enforced", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  // Part A: Config without runnerLimits omits limits from contract and runs cleanly via plain spawn.
  const envNoLimits = await makeEnv({ useSystemdRun: false });
  try {
    const repoDir = join(envNoLimits.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho NO_LIMITS_OK\nexit 0\n", mode: 0o755 } },
      "no limits check",
    );
    const job = await envNoLimits.client.submit({ repository: "example/repo", commit, worktree: repoDir });
    assert.strictEqual(job.contract.limits, undefined, "limits must be omitted when config leaves them out");
    const done = await envNoLimits.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.outcome, "passed");
  } finally {
    await envNoLimits.cleanup();
  }

  // Part B: Config WITH runnerLimits and useSystemdRun: false (cannot apply limits) MUST refuse to run.
  const envWithLimits = await makeEnv({
    useSystemdRun: false,
    runnerLimits: { cpuQuota: "200%", memoryMax: "2G" },
  });
  try {
    const repoDir = join(envWithLimits.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho SHOULD_NOT_PASS_UNENFORCED\nexit 0\n", mode: 0o755 } },
      "unenforced limits check",
    );
    const job = await envWithLimits.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      noStart: true,
    });
    // Client wait refuses to launch plain spawn when limits are required and reports why.
    await assert.rejects(() => envWithLimits.client.wait(job.id, { timeoutMs: 700 }), /limit|systemd-run/i);
    // Running directly outside systemd cgroup limits also ends as infrastructure (never pass!).
    await envWithLimits.worker.run({ once: true });
    const done = await envWithLimits.worker.status(job.id);
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "infrastructure");
    const receipt = verifyReceipt(await envWithLimits.worker.receipt(job.id), envWithLimits.trustedKeys);
    assert.match(receipt.evidence, /limit|CPU|memory|cgroup/i);
  } finally {
    await envWithLimits.cleanup();
  }
});

test("R3-5c (P2): systemd-run enforces configured runnerLimits", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  if (!SYSTEMD_USER_OK) {
    t.skip("systemd-run --user is not available in this environment");
    return;
  }
  const envEnforced = await makeEnv({
    useSystemdRun: true,
    runnerLimits: { cpuQuota: "200%", memoryMax: "2G" },
  });
  try {
    const repoDir = join(envEnforced.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho ENFORCED_LIMITS_OK\nexit 0\n", mode: 0o755 } },
      "enforced limits check",
    );
    const job = await envEnforced.client.submit({ repository: "example/repo", commit, worktree: repoDir });
    assert.deepStrictEqual(job.contract.limits, { cpuQuota: "200%", memoryMax: "2G" });
    const done = await envEnforced.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.outcome, "passed");
  } finally {
    await envEnforced.cleanup();
  }
});

test("R3-6 (P3): CiClient interface declares receipt()", async () => {
  const dts = await readFile(resolve(HERE, "..", "dist", "client.d.ts"), "utf8");
  const ifaceMatch = dts.match(/export interface CiClient \{[\s\S]*?\}/);
  assert.ok(ifaceMatch, "CiClient interface not found in dist/client.d.ts");
  assert.match(ifaceMatch[0], /receipt\(/, "CiClient interface must declare receipt()");
});

test("R4-0: built library files contain no import.meta and missing command gives clear error", async () => {
  const { readdir } = await import("node:fs/promises");
  const distDir = resolve(HERE, "..", "dist");
  const files = (await readdir(distDir)).filter((f) => f.endsWith(".js") && f !== "cli.js" && f !== "command.js");
  assert.ok(files.length > 0, "expected built library .js files");
  for (const file of files) {
    const content = await readFile(join(distDir, file), "utf8");
    assert.ok(!content.includes("import.meta"), `dist/${file} must not contain import.meta`);
  }

  const env = await makeEnv();
  try {
    const missingCmd = ["dispatch-ci-does-not-exist-test-bin"];
    const badClient = createCliCiClient({ configPath: env.configPath, command: missingCmd });
    await assert.rejects(
      () => badClient.status("nonexistent-job"),
      /dispatch-ci-does-not-exist-test-bin.*not found|not found.*dispatch-ci-does-not-exist-test-bin/i,
    );
    const res = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: missingCmd,
    });
    assert.strictEqual(res.ready, false);
    assert.match(res.error ?? "", /dispatch-ci-does-not-exist-test-bin/i);
  } finally {
    await env.cleanup();
  }
});

test("R4-1 (P1): repaired key with same size and mtime (chmod 0000 -> 0600) recovers while waiting with growing pause", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv();
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho REPAIRED_PERMS_OK\nexit 0\n", mode: 0o755 } },
      "repaired key perms check",
    );

    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      noStart: true,
    });

    // Make key unreadable without changing its size or mtime.
    await chmod(env.keyFile, 0o000);

    const launchTimes = [];
    const seenErrors = [];
    const waitPromise = env.worker.wait(job.id, {
      timeoutMs: 8000,
      ensureRunner: async () => {
        launchTimes.push(Date.now());
        return ensureDetachedRunner(env.config, {
          configPath: env.configPath,
          command: [process.execPath, CLI_PATH],
        });
      },
      onRunnerError: (err) => {
        seenErrors.push(err);
      },
    });

    // Wait until at least 3 retry attempts occurred so we verify growing backoff pause.
    await waitForCondition(async () => {
      const st = await env.worker.status(job.id);
      return launchTimes.length >= 3 && Boolean(st.runnerError);
    }, { timeoutMs: 5000, label: "runnerError reported and retried with growing pause" });

    assert.ok(seenErrors.length >= 1, "wait must report runner start errors");
    const gap1 = launchTimes[1] - launchTimes[0];
    const gap2 = launchTimes[2] - launchTimes[1];
    assert.ok(gap2 > gap1, `expected growing retry pause (gap2=${gap2}ms > gap1=${gap1}ms)`);

    // Repair key permissions (same size and same mtime!).
    await chmod(env.keyFile, 0o600);

    const done = await waitPromise;
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
    assert.strictEqual(done.runnerError, undefined);
  } finally {
    await chmod(env.keyFile, 0o600).catch(() => {});
    await env.cleanup();
  }
});

test("R4-3 (P2): unpackVerifiedPack enforces deadline and cancel signal and reports what interrupted it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-ci-r4-unpack-"));
  try {
    const repoDir = join(dir, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 } },
      "unpack interrupt check",
    );
    const packed = await createShallowPack(repoDir, commit, join(dir, "test.pack"));

    // Expired deadline must reject with timeout.
    const stage1 = join(dir, "stage-timeout");
    await mkdir(stage1, { recursive: true });
    await assert.rejects(
      () => unpackVerifiedPack(packed.packPath, packed.packSha256, commit, stage1, {
        deadlineMs: Date.now() - 10,
      }),
      /timed out/i,
    );

    // Aborted signal must reject with cancel.
    const stage2 = join(dir, "stage-cancel");
    await mkdir(stage2, { recursive: true });
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(
      () => unpackVerifiedPack(packed.packPath, packed.packSha256, commit, stage2, {
        signal: ctrl.signal,
      }),
      /cancel/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R4-4 (P2): validateConfig rejects uncomparable runnerLimits forms and accepts comparable ones", () => {
  const base = {
    worker: "w1",
    state: "/tmp/s",
    keyFile: "/tmp/k",
    repositories: [{ name: "example/repo", check: "./scripts/check" }],
    timeoutMs: 1000,
    maxAttempts: 1,
  };

  for (const badLimits of [
    { cpuQuota: "infinity" },
    { cpuQuota: "200" },
    { cpuQuota: "0%" },
    { cpuQuota: "-50%" },
    { memoryMax: "50%" },
    { memoryMax: "infinity" },
    { memoryMax: "2GB" },
    { memoryMax: "2GiB" },
    { memoryMax: "0" },
  ]) {
    assert.throws(
      () => validateConfig({ ...base, runnerLimits: badLimits }),
      /cpuQuota|memoryMax/i,
      `expected validateConfig to reject ${JSON.stringify(badLimits)}`,
    );
  }

  for (const goodLimits of [
    { cpuQuota: "200%", memoryMax: "2G" },
    { cpuQuota: "50.5%", memoryMax: "512M" },
    { memoryMax: "1048576" },
    { cpuQuota: "100%", memoryMax: "1T" },
    { memoryMax: "4096K" },
  ]) {
    const cfg = validateConfig({ ...base, runnerLimits: goodLimits });
    assert.deepStrictEqual(cfg.runnerLimits, goodLimits);
  }
});

test("R5-1 (P1): timeout during first unpack writes a valid signed timeout receipt with empty tree", async () => {
  const { validateReceipt } = await import("../dist/receipt.js");
  const env = await makeEnv({ timeoutMs: 1, maxAttempts: 1 });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 } },
      "unpack timeout check",
    );
    const packed = await createShallowPack(repoDir, commit, join(env.root, "u.pack"));
    const job = await env.worker.submit({
      repository: "example/repo",
      commit,
      pack: packed.packPath,
      packSha256: packed.packSha256,
    });
    await env.worker.run({ once: true });
    const done = await env.worker.status(job.id);
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "timeout");
    const signed = await env.worker.receipt(job.id);
    assert.ok(signed);
    const receipt = verifyReceipt(signed, env.trustedKeys);
    assert.strictEqual(receipt.outcome, "timeout");
    assert.strictEqual(receipt.stages.length, 0);
    assert.strictEqual(receipt.tree, "");
    assert.match(receipt.evidence, /unpack/i);
    assert.match(receipt.evidence, /timed out/i);

    // Empty tree must remain rejected for passed, failed, setup, and timeout-with-stages.
    const baseReceipt = {
      ...receipt,
      tree: "",
      evidence: "",
    };
    for (const bad of [
      { ...baseReceipt, outcome: "passed" },
      { ...baseReceipt, outcome: "failed", evidence: "failed" },
      { ...baseReceipt, outcome: "setup", evidence: "setup" },
      { ...baseReceipt, outcome: "timeout", evidence: "timed out", stages: [{ command: "./scripts/check", exitCode: null, ms: 5 }] },
    ]) {
      assert.throws(() => validateReceipt(bad), /tree/i);
    }
  } finally {
    await env.cleanup();
  }
});

test("R5-2 (P1): @dispatch/ci/command localCommand() works in an offline packed npm install", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const pkgDir = resolve(HERE, "..");
  const dir = await mkdtemp(join(tmpdir(), "dispatch-ci-packed-"));
  try {
    const tgzName = execFileSync("npm", ["pack", "--quiet", "--pack-destination", dir], {
      cwd: pkgDir,
      encoding: "utf8",
      timeout: 30_000,
    }).trim().split(/\r?\n/).pop();
    assert.ok(tgzName && tgzName.endsWith(".tgz"), `unexpected npm pack output: ${tgzName}`);
    const tgzPath = join(dir, tgzName);

    const consumer = join(dir, "consumer");
    await mkdir(consumer, { recursive: true });
    await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "ci-consumer-test", version: "1.0.0", type: "module" }));
    execFileSync("npm", ["install", "--offline", "--no-audit", "--no-fund", tgzPath], {
      cwd: consumer,
      stdio: "pipe",
      timeout: 30_000,
    });

    const repoDir = join(dir, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho PACKED_INSTALL_OK\nexit 0\n", mode: 0o755 } },
      "packed consumer check",
    );
    const keys = generateKeyPair();
    const keyFile = join(dir, "worker.key");
    const configPath = join(dir, "config.json");
    await writeFile(keyFile, keys.privateKeyPem, { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({
      worker: "packed-worker",
      state: join(dir, "state"),
      keyFile,
      repositories: [{ name: "example/repo", check: "./scripts/check" }],
      timeoutMs: 10_000,
      maxAttempts: 1,
      shareNet: false,
      useSystemdRun: false,
    }));

    const script = [
      'import { createCliCiClient } from "@dispatch/ci/client";',
      'import { localCommand } from "@dispatch/ci/command";',
      'import { verifyReceipt } from "@dispatch/ci/receipt";',
      `const client = createCliCiClient({ configPath: ${JSON.stringify(configPath)}, command: localCommand() });`,
      `const job = await client.submit({ repository: "example/repo", commit: ${JSON.stringify(commit)}, worktree: ${JSON.stringify(repoDir)} });`,
      "const done = await client.wait(job.id, { timeoutMs: 8000 });",
      "const signed = await client.receipt(job.id);",
      `const verified = verifyReceipt(signed, { "packed-worker": [${JSON.stringify(keys.publicKeyPem)}] });`,
      'console.log(JSON.stringify({ state: done.state, outcome: verified.outcome, commit: verified.commit }));',
    ].join("\n");
    await writeFile(join(consumer, "run.mjs"), script);

    // Run with a clean PATH that does NOT include consumer/node_modules/.bin.
    const out = execFileSync(process.execPath, [join(consumer, "run.mjs")], {
      cwd: consumer,
      encoding: "utf8",
      timeout: 15_000,
      env: { PATH: "/usr/bin:/bin", HOME: dir },
    });
    const parsed = JSON.parse(out);
    assert.strictEqual(parsed.state, "finished");
    assert.strictEqual(parsed.outcome, "passed");
    assert.strictEqual(parsed.commit, commit);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R5-3 (P2): ensureDetachedRunner reports not-ready with launch log and handles late spawn errors", async () => {
  const env = await makeEnv({ useSystemdRun: false });
  const sleeperToken = `ci-r5-sleeper-${randomBytes(6).toString("hex")}`;
  try {
    // 1. Crashed before recording readiness -> not ready, shows last output, says "did not start".
    const exited = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: ["/bin/sh", "-c", "echo RUNNER_CRASH_DETAIL >&2; exit 42", "--"],
      readyTimeoutMs: 200,
    });
    assert.strictEqual(exited.ready, false);
    assert.match(exited.error ?? "", /did not start/i);
    assert.match(exited.error ?? "", /RUNNER_CRASH_DETAIL/);

    // 2. Stays alive without ever becoming ready -> not ready.
    const notReady = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: ["/bin/sh", "-c", `sleep 2 # ${sleeperToken}`, "--"],
      readyTimeoutMs: 120,
    });
    assert.strictEqual(notReady.ready, false);
    assert.match(notReady.error ?? "", /did not start/i);

    // 3. Executable script with nonexistent shebang triggers asynchronous spawn ENOENT error.
    const badShebang = join(env.root, "bad-shebang.sh");
    await writeFile(badShebang, "#!/nonexistent/dispatch-ci-interp\n", { mode: 0o755 });
    const badSpawn = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: [badShebang],
      readyTimeoutMs: 500,
    });
    assert.strictEqual(badSpawn.ready, false);
    assert.match(badSpawn.error ?? "", /did not start|ENOENT/i);
  } finally {
    // Clean up any test sleeper still running.
    const { readdir } = await import("node:fs/promises");
    for (const pid of (await readdir("/proc").catch(() => [])).filter((n) => /^\d+$/.test(n))) {
      if (Number(pid) === process.pid) continue;
      const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      if (cmd.includes(sleeperToken)) { try { process.kill(Number(pid), "SIGKILL"); } catch {} }
    }
    await env.cleanup();
  }
});

test("R5-4 (P2): sha256File streams with deadline and cancel signal", async () => {
  const { sha256File } = await import("../dist/storage.js");
  const dir = await mkdtemp(join(tmpdir(), "dispatch-ci-r5-hash-"));
  try {
    const file = join(dir, "blob.bin");
    await writeFile(file, Buffer.alloc(256 * 1024, 0x61));

    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(() => sha256File(file, { signal: ctrl.signal }), /cancel/i);

    await assert.rejects(() => sha256File(file, { deadlineMs: Date.now() - 1 }), /timed out/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R6-1 (P1): five concurrent runners race safely: one runs, four exit, no job runs twice, launchId recorded on error", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ useSystemdRun: false });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho FIVE_RUNNERS_ONCE\nsleep 0.15\nexit 0\n", mode: 0o755 } },
      "five concurrent runners check",
    );
    const job = await env.client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
      noStart: true,
    });

    // Spawn 5 real OS runner processes at the exact same moment.
    const { spawn } = await import("node:child_process");
    const runOne = () => new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, "run", "--config", env.configPath], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`runner exited ${code}: ${stderr}`));
        else resolvePromise(JSON.parse(stdout));
      });
    });

    const results = await Promise.all([runOne(), runOne(), runOne(), runOne(), runOne()]);
    const acquired = results.filter((r) => r.acquired);
    const skipped = results.filter((r) => !r.acquired);
    assert.strictEqual(acquired.length, 1, `expected exactly 1 acquired runner, got ${JSON.stringify(results)}`);
    assert.strictEqual(skipped.length, 4);
    assert.strictEqual(acquired[0].ran, 1);
    assert.strictEqual(skipped.every((r) => r.ran === 0), true);

    const done = await env.worker.status(job.id);
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
    assert.strictEqual(done.attempt, 1);
    assert.strictEqual(done.attempts.length, 1);
  } finally {
    await env.cleanup();
  }

  // Also verify start error records launchId when launched via ensureDetachedRunner with missing key.
  const envErr = await makeEnv({ useSystemdRun: false });
  try {
    await rm(envErr.keyFile);
    const res = await ensureDetachedRunner(envErr.config, {
      configPath: envErr.configPath,
      command: [process.execPath, CLI_PATH],
      readyTimeoutMs: 1500,
    });
    assert.strictEqual(res.ready, false);
    const errRec = JSON.parse(await readFile(join(envErr.stateDir, "runner-error.json"), "utf8"));
    assert.ok(typeof errRec.launchId === "string" && errRec.launchId.length > 0, "runner-error.json must record launchId");
  } finally {
    await envErr.cleanup();
  }
});

test("R6-2 (P2): simplified launcher returns ready or not-ready with launch log lines and no claimed exit code", async () => {
  const env = await makeEnv({ useSystemdRun: false });
  const sleeperToken = `ci-r6-sleeper-${randomBytes(6).toString("hex")}`;
  try {
    const crashed = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: ["/bin/sh", "-c", "echo LAUNCH_LOG_TAIL >&2; exit 42", "--"],
      readyTimeoutMs: 200,
    });
    assert.strictEqual(crashed.ready, false);
    assert.strictEqual("exitCode" in crashed, false, "launcher must not claim an exitCode");
    assert.match(crashed.error ?? "", /did not start/i);
    assert.match(crashed.error ?? "", /LAUNCH_LOG_TAIL/);

    const stuck = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: ["/bin/sh", "-c", `sleep 2 # ${sleeperToken}`, "--"],
      readyTimeoutMs: 120,
    });
    assert.strictEqual(stuck.ready, false);
    assert.match(stuck.error ?? "", /did not start/i);

    const healthy = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: [process.execPath, CLI_PATH],
      readyTimeoutMs: 2000,
    });
    assert.strictEqual(healthy.ready, true);
  } finally {
    const { readdir } = await import("node:fs/promises");
    for (const pid of (await readdir("/proc").catch(() => [])).filter((n) => /^\d+$/.test(n))) {
      if (Number(pid) === process.pid) continue;
      const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      if (cmd.includes(sleeperToken)) { try { process.kill(Number(pid), "SIGKILL"); } catch {} }
    }
    await env.cleanup();
  }
});

test("R6-3 (P2): check script over 1 MiB ends as setup outcome", async () => {
  const env = await makeEnv({ useSystemdRun: false });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const oversized = `#!/bin/sh\n#${"a".repeat(1024 * 1024)}\nexit 0\n`;
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: oversized, mode: 0o755 } },
      "oversized check script",
    );
    const packed = await createShallowPack(repoDir, commit, join(env.root, "big.pack"));
    const job = await env.worker.submit({
      repository: "example/repo",
      commit,
      pack: packed.packPath,
      packSha256: packed.packSha256,
    });
    await env.worker.run({ once: true });
    const done = await env.worker.status(job.id);
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "setup");
    const receipt = verifyReceipt(await env.worker.receipt(job.id), env.trustedKeys);
    assert.strictEqual(receipt.outcome, "setup");
    assert.strictEqual(receipt.stages.length, 0);
    assert.match(receipt.evidence, /1048576|1 MiB|size/i);
  } finally {
    await env.cleanup();
  }
});

test("R7-2 (P1): job submitted after last scan but before lock release is picked up after release, never stranded", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const env = await makeEnv({ useSystemdRun: false });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho LATE_SUBMIT_OK\nexit 0\n", mode: 0o755 } },
      "late submit race check",
    );
    const packed = await createShallowPack(repoDir, commit, join(env.root, "late.pack"));

    let jobId = null;
    let replacementRes = null;
    let injected = false;
    const runRes = await env.worker.run({
      once: true,
      onBeforeRelease: async () => {
        if (injected) return;
        injected = true;
        // Exact race point: Runner A already finished its last scan and is about to release the lock.
        const submitted = await env.worker.submit({
          repository: "example/repo",
          commit,
          pack: packed.packPath,
          packSha256: packed.packSha256,
        });
        jobId = submitted.id;
        // A replacement runner launched right now sees the lock held and exits immediately.
        replacementRes = await env.worker.run({ once: true });
      },
    });

    assert.strictEqual(injected, true, "onBeforeRelease must have been invoked");
    assert.deepStrictEqual(replacementRes, { acquired: false, ran: 0 });
    assert.strictEqual(runRes.acquired, true);
    assert.strictEqual(runRes.ran, 1);

    const done = await env.worker.status(jobId);
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
  } finally {
    await env.cleanup();
  }
});

test("R7-3: runner sweeps stale .tmp, work staging, and old launch debris on startup while leaving receipts, logs, and packs untouched", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const { existsSync } = await import("node:fs");
  const { utimes } = await import("node:fs/promises");
  const env = await makeEnv({ useSystemdRun: false });
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho KEEP_EVIDENCE\nexit 0\n", mode: 0o755 } },
      "sweep check",
    );
    const packed = await createShallowPack(repoDir, commit, join(env.root, "keep.pack"));
    const job = await env.worker.submit({
      repository: "example/repo",
      commit,
      pack: packed.packPath,
      packSha256: packed.packSha256,
    });
    await env.worker.run({ once: true });

    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const oldTmpDir = join(env.stateDir, "jobs", job.id, ".tmp-1234-aabbccddeeff");
    const freshTmpDir = join(env.stateDir, "jobs", job.id, ".tmp-5678-112233445566");
    const staleWorkDir = join(env.stateDir, "work", "stage-0123456789ab-s1-t1-i0-aabbccdd");
    const unrelatedWorkDir = join(env.stateDir, "work", "not-a-runner-dir");
    const oldLaunch = join(env.stateDir, "launches", "launch-aabbccddeeff.log");
    const freshLaunch = join(env.stateDir, "launches", "launch-112233445566.log");
    const unrelatedLaunch = join(env.stateDir, "launches", "keep.txt");

    await mkdir(oldTmpDir, { recursive: true });
    await mkdir(freshTmpDir, { recursive: true });
    await mkdir(staleWorkDir, { recursive: true });
    await mkdir(unrelatedWorkDir, { recursive: true });
    await mkdir(join(env.stateDir, "launches"), { recursive: true });
    await writeFile(join(oldTmpDir, "partial"), "x");
    await writeFile(join(staleWorkDir, "junk"), "x");
    await writeFile(join(unrelatedWorkDir, "keep"), "keep");
    await writeFile(oldLaunch, "old");
    await writeFile(freshLaunch, "fresh");
    await writeFile(unrelatedLaunch, "keep");
    await utimes(oldTmpDir, twoDaysAgo, twoDaysAgo);
    await utimes(oldLaunch, twoDaysAgo, twoDaysAgo);
    await utimes(unrelatedLaunch, twoDaysAgo, twoDaysAgo);

    // Next runner startup must sweep only runner-named debris while holding the lock.
    await env.worker.run({ once: true });

    assert.strictEqual(existsSync(oldTmpDir), false, "old .tmp folder must be swept");
    assert.strictEqual(existsSync(staleWorkDir), false, "leftover runner stage-* folder in work/ must be swept");
    assert.strictEqual(existsSync(oldLaunch), false, "old runner launch-* file must be swept");
    assert.strictEqual(existsSync(unrelatedWorkDir), true, "unrelated folder under work/ must NOT be deleted");
    assert.strictEqual(existsSync(unrelatedLaunch), true, "unrelated file under launches/ must NOT be deleted");
    assert.strictEqual(existsSync(freshTmpDir), true, "fresh .tmp folder must not be swept");
    assert.strictEqual(existsSync(freshLaunch), true, "fresh launch file must not be swept");

    // Receipts, logs, and packs must remain completely intact.
    const attemptDir = join(env.stateDir, "jobs", job.id, "1");
    assert.strictEqual(existsSync(join(attemptDir, "receipt.json")), true);
    assert.strictEqual(existsSync(join(attemptDir, "try-1.log")), true);
    assert.strictEqual(existsSync(join(attemptDir, "pack.pack")), true);
  } finally {
    await env.cleanup();
  }
});

test("R8-2 (P1): debris sweep refuses symlinked work/launches dirs and never follows symlinks inside", async () => {
  const { existsSync } = await import("node:fs");
  const { symlink, utimes } = await import("node:fs/promises");
  const env = await makeEnv({ useSystemdRun: false });
  try {
    const outside = join(env.root, "outside-target");
    await mkdir(join(outside, "stage-0123456789ab-s1-t1-i0-aabbccdd"), { recursive: true });
    await writeFile(join(outside, "launch-aabbccddeeff.log"), "do-not-delete");
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(join(outside, "launch-aabbccddeeff.log"), twoDaysAgo, twoDaysAgo);

    await mkdir(env.stateDir, { recursive: true });
    await symlink(outside, join(env.stateDir, "work"));
    await symlink(outside, join(env.stateDir, "launches"));

    await env.worker.run({ once: true });

    assert.strictEqual(existsSync(join(outside, "stage-0123456789ab-s1-t1-i0-aabbccdd")), true, "sweep must not follow symlinked state/work");
    assert.strictEqual(existsSync(join(outside, "launch-aabbccddeeff.log")), true, "sweep must not follow symlinked state/launches");
  } finally {
    await env.cleanup();
  }
});

async function blockKeyFile(env) {
  const key = await readFile(env.keyFile);
  await rm(env.keyFile);
  execFileSync("mkfifo", ["-m", "600", env.keyFile]);
  return { key, async restore() { await rm(env.keyFile); await writeFile(env.keyFile, key, { mode: 0o600 }); } };
}

test("R9-1 (P1): a runner past its setup deadline dies before its setup can sweep or start a check, even when both are due at once", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available");
    return;
  }
  const { spawn } = await import("node:child_process");
  const { closeSync, constants, existsSync, openSync, readdirSync, readlinkSync, writeSync } = await import("node:fs");
  const env = await makeEnv({ useSystemdRun: false });
  let runner = null;
  let fifo = null;
  try {
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(repoDir, { "scripts/check": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 } }, "deadline race");
    const job = await env.client.submit({ repository: "example/repo", commit, worktree: repoDir, noStart: true });
    // Stands for a successor's live staging folder: only a sweep would remove it.
    const stage = join(env.stateDir, "work", "stage-0123456789ab-s1-t1-i0-aabbccdd");
    await mkdir(stage, { recursive: true });

    const blocked = await blockKeyFile(env);
    fifo = openSync(env.keyFile, constants.O_RDWR | constants.O_NONBLOCK);
    const timeoutMs = 600;
    runner = spawn(process.execPath, [CLI_PATH, "run", "--config", env.configPath], {
      stdio: "ignore",
      env: { ...process.env, DISPATCH_CI_SETUP_TIMEOUT_MS: String(timeoutMs) },
    });
    const exited = new Promise((res) => runner.once("exit", (code, signal) => res({ code, signal })));
    await waitForCondition(() => readdirSync(`/proc/${runner.pid}/fd`).some((fd) => {
      try { return readlinkSync(`/proc/${runner.pid}/fd/${fd}`) === env.keyFile; } catch { return false; }
    }), { label: "runner reading its key" });

    // Freeze it, supply the key, let the deadline pass, resume: timer and setup are now both due.
    runner.kill("SIGSTOP");
    writeSync(fifo, blocked.key);
    closeSync(fifo);
    fifo = null;
    const due = Date.now() + timeoutMs + 50;
    await waitForCondition(() => Date.now() >= due, { label: "setup deadline passed" });
    runner.kill("SIGCONT");

    assert.deepStrictEqual(await exited, { code: null, signal: "SIGKILL" });
    assert.strictEqual(existsSync(stage), true, "a timed-out runner must not sweep");
    assert.strictEqual(existsSync(join(env.stateDir, "jobs", job.id, "1", "try-1")), false, "a timed-out runner must not start a check");

    await blocked.restore();
    const done = await env.client.wait(job.id, { timeoutMs: 8000 });
    assert.strictEqual(done.outcome, "passed");
    assert.strictEqual(done.attempt, 1);
  } finally {
    if (fifo !== null) closeSync(fifo);
    runner?.kill("SIGKILL");
    await env.cleanup();
  }
});

test("R9-2 (P1): the launcher names the setup step a stalled runner stopped at, and its death frees the lock", async () => {
  const env = await makeEnv({ useSystemdRun: false });
  try {
    const blocked = await blockKeyFile(env);
    const stalled = await ensureDetachedRunner(env.config, {
      configPath: env.configPath,
      command: ["/usr/bin/env", "DISPATCH_CI_SETUP_TIMEOUT_MS=1500", process.execPath, CLI_PATH],
      readyTimeoutMs: 1000,
    });
    assert.strictEqual(stalled.ready, false);
    assert.match(stalled.error ?? "", /did not finish starting: reading keyFile/);

    await blocked.restore();
    await waitForCondition(async () => (await env.worker.run({ once: true })).acquired, { label: "lock freed by the runner's death" });
  } finally {
    await env.cleanup();
  }
});

test("R9-3: run() reports every setup step and then ready through one callback", async () => {
  const env = await makeEnv({ useSystemdRun: false });
  try {
    const steps = [];
    await env.worker.run({ once: true, onStep: (step) => steps.push(step) });
    assert.deepStrictEqual(steps, ["reading keyFile", "preparing work directory", "sweeping debris", "clearing startup error", "ready"]);
  } finally {
    await env.cleanup();
  }
});

test("R10-1 (P2): a launch that finds the lock taken never replaces the recorded reason and names the holder's step", async () => {
  const env = await makeEnv({ useSystemdRun: false });
  const command = ["/usr/bin/env", "DISPATCH_CI_SETUP_TIMEOUT_MS=4000", process.execPath, CLI_PATH];
  try {
    const blocked = await blockKeyFile(env);
    const launch = (readyTimeoutMs) => ensureDetachedRunner(env.config, { configPath: env.configPath, command, readyTimeoutMs });
    assert.match((await launch(700)).error ?? "", /did not finish starting: reading keyFile/);
    const errorFile = join(env.stateDir, "runner-error.json");
    const recorded = await readFile(errorFile, "utf8");

    assert.deepStrictEqual(await launch(2000), { ready: false, error: "Runner is still starting: reading keyFile" });
    assert.strictEqual(await readFile(errorFile, "utf8"), recorded);

    // With no recorded reason, someone waiting is still told what the holder is doing.
    await rm(errorFile);
    const repoDir = join(env.root, "repo");
    await initRepo(repoDir);
    const commit = await commitFiles(repoDir, { "scripts/check": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 } }, "waiting");
    const job = await env.client.submit({ repository: "example/repo", commit, worktree: repoDir, noStart: true });
    const told = [];
    await assert.rejects(env.worker.wait(job.id, { timeoutMs: 600, ensureRunner: () => launch(2000), onRunnerError: (e) => told.push(e) }), /still starting: reading keyFile/);
    assert.deepStrictEqual(told, ["Runner is still starting: reading keyFile"]);
    await blocked.restore();
    await waitForCondition(async () => (await env.worker.run({ once: true })).acquired, { label: "holder gone" });
  } finally {
    await env.cleanup();
  }
});

test("R10-2 (P2): a launch that finds the lock taken by a holder with no step reports nothing and records nothing", async () => {
  const { acquireRunnerLock } = await import("../dist/lock.js");
  const { existsSync } = await import("node:fs");
  const env = await makeEnv({ useSystemdRun: false });
  const lock = await acquireRunnerLock(env.stateDir, () => {}, () => ({ ready: false, activeJob: null }));
  try {
    const res = await ensureDetachedRunner(env.config, { configPath: env.configPath, command: [process.execPath, CLI_PATH] });
    assert.deepStrictEqual(res, { ready: false });
    assert.strictEqual(existsSync(join(env.stateDir, "runner-error.json")), false);
  } finally {
    await lock.release();
    await env.cleanup();
  }
});
