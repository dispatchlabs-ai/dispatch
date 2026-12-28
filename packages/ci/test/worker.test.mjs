import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CiWorker,
  createCliCiClient,
  createShallowPack,
  generateKeyPair,
  isBwrapAvailable,
  loadConfig,
  readRunnerInfo,
  sha256Hex,
  verifyReceipt,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(HERE, "..", "dist", "cli.js");
const BWRAP_OK = await isBwrapAvailable();

async function waitForCondition(checkFn, { timeoutMs = 10_000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await checkFn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => {
      const t = setTimeout(resolvePromise, intervalMs);
      t.unref();
    });
  }
  const detail = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : "";
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${detail}`);
}

async function findProcessesByToken(token) {
  const matches = [];
  let entries;
  try {
    entries = await readdir("/proc");
  } catch {
    return matches;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cmdline = await readFile(`/proc/${name}/cmdline`, "utf8");
      if (cmdline.includes(token)) {
        matches.push({ pid, cmdline: cmdline.replace(/\0/g, " ").trim() });
      }
    } catch {
      // Process exited while scanning.
    }
  }
  return matches;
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

async function initFixtureRepo(dir) {
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "CI Fixture"]);
  git(dir, ["config", "user.email", "ci-fixture@example.com"]);
}

async function commitFixtureFiles(repoDir, files, message) {
  for (const [relPath, spec] of Object.entries(files)) {
    const full = join(repoDir, relPath);
    await mkdir(dirname(full), { recursive: true });
    if (typeof spec === "string") {
      await writeFile(full, spec, { mode: 0o644 });
    } else if (spec.symlinkTarget !== undefined) {
      await rm(full, { force: true });
      await symlink(spec.symlinkTarget, full);
    } else {
      await writeFile(full, spec.content, { mode: spec.mode ?? 0o644 });
      if (spec.mode !== undefined) {
        await chmod(full, spec.mode);
      }
    }
  }
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-q", "--allow-empty", "-m", message]);
  return git(repoDir, ["rev-parse", "HEAD"]);
}

async function makeTestEnv(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "dispatch-ci-test-"));
  const stateDir = join(root, "state");
  const keyFile = join(root, "worker.key");
  const configPath = join(root, "config.json");
  const keys = generateKeyPair();
  await writeFile(keyFile, keys.privateKeyPem, { mode: 0o600 });

  const config = {
    worker: options.worker ?? "worker-test-1",
    state: stateDir,
    keyFile,
    repositories: options.repositories ?? [
      { name: "example/repo", check: "./scripts/check" },
    ],
    tools: options.tools ?? {},
    timeoutMs: options.timeoutMs ?? 10_000,
    maxAttempts: options.maxAttempts ?? 2,
    shareNet: false,
    useSystemdRun: options.useSystemdRun ?? false,
    ...(options.bwrap !== undefined ? { bwrap: options.bwrap } : {}),
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  const resolved = await loadConfig(configPath);
  const worker = new CiWorker(resolved);
  const trustedKeys = { [resolved.worker]: [keys.publicKeyPem] };
  return {
    root,
    stateDir,
    keyFile,
    configPath,
    keys,
    trustedKeys,
    config: resolved,
    worker,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function packCommit(repoDir, commit, destDir) {
  const packPath = join(destDir, `${commit}-${randomBytes(4).toString("hex")}.pack`);
  return createShallowPack(repoDir, commit, packPath);
}

test("two commits of one repository keep separate receipts; concurrent duplicate submits create one job", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available in this environment");
    return;
  }
  const env = await makeTestEnv();
  try {
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);
    const commitA = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": { content: "#!/bin/sh\necho commit-A-ok\nexit 0\n", mode: 0o755 },
      },
      "commit A",
    );
    const commitB = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": { content: "#!/bin/sh\necho commit-B-boom\nexit 2\n", mode: 0o755 },
      },
      "commit B",
    );

    const packA = await packCommit(repoDir, commitA, env.root);
    const packB = await packCommit(repoDir, commitB, env.root);

    // Submit commit A twice concurrently.
    const [subA1, subA2] = await Promise.all([
      env.worker.submit({
        repository: "example/repo",
        commit: commitA,
        pack: packA.packPath,
        packSha256: packA.packSha256,
      }),
      env.worker.submit({
        repository: "example/repo",
        commit: commitA,
        pack: packA.packPath,
        packSha256: packA.packSha256,
      }),
    ]);
    assert.strictEqual(subA1.id, subA2.id);

    const subB = await env.worker.submit({
      repository: "example/repo",
      commit: commitB,
      pack: packB.packPath,
      packSha256: packB.packSha256,
    });
    assert.notStrictEqual(subA1.id, subB.id);

    const jobDirs = await readdir(join(env.stateDir, "jobs"));
    assert.strictEqual(jobDirs.length, 2);

    const runResult = await env.worker.run({ once: true });
    assert.strictEqual(runResult.acquired, true);
    assert.strictEqual(runResult.ran, 2);

    const signedA = await env.worker.receipt(subA1.id);
    const signedB = await env.worker.receipt(subB.id);
    assert.ok(signedA);
    assert.ok(signedB);

    const receiptA = verifyReceipt(signedA, env.trustedKeys);
    const receiptB = verifyReceipt(signedB, env.trustedKeys);
    assert.strictEqual(receiptA.commit, commitA);
    assert.strictEqual(receiptA.outcome, "passed");
    assert.strictEqual(receiptA.evidence, "");
    assert.strictEqual(receiptA.attempt, 1);

    assert.strictEqual(receiptB.commit, commitB);
    assert.strictEqual(receiptB.outcome, "failed");
    assert.strictEqual(receiptB.attempt, 1);
    assert.match(receiptB.evidence, /commit-B-boom/);
    assert.notStrictEqual(receiptA.checkIdentity, receiptB.checkIdentity);

    // Submitting commit A or B again (even with retry: true) must never re-run final outcomes.
    const resA = await env.worker.submit({
      repository: "example/repo",
      commit: commitA,
      pack: packA.packPath,
      packSha256: packA.packSha256,
      retry: true,
    });
    const resB = await env.worker.submit({
      repository: "example/repo",
      commit: commitB,
      pack: packB.packPath,
      packSha256: packB.packSha256,
      retry: true,
    });
    assert.strictEqual(resA.state, "finished");
    assert.strictEqual(resB.state, "finished");
    const runAgain = await env.worker.run({ once: true });
    assert.strictEqual(runAgain.ran, 0);
  } finally {
    await env.cleanup();
  }
});

test("SIGKILL submitter mid-check: detached runner finishes the job and CliCiClient reattaches by id", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available in this environment");
    return;
  }
  // Exercise systemd-run --user --collect when available on this host.
  const env = await makeTestEnv({ useSystemdRun: true, timeoutMs: 15_000 });
  const children = [];
  try {
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);
    const commit = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            "echo SUBMITTER_KILL_STARTED",
            "sleep 0.5",
            "echo SUBMITTER_KILL_FINISHED",
            "exit 0",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "slowish passing check",
    );

    // Spawn CLI submit --wait as a separate process that we will SIGKILL mid-check.
    const submitter = spawn(
      process.execPath,
      [
        CLI_PATH,
        "submit",
        "--config", env.configPath,
        "--repository", "example/repo",
        "--commit", commit,
        "--worktree", repoDir,
        "--wait",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(submitter);
    let submitterExit = null;
    const submitterExited = new Promise((res) => {
      submitter.once("exit", (code, sig) => {
        submitterExit = { code, sig };
        res();
      });
    });

    // Poll until the job exists, is running, and has started executing inside bwrap.
    const jobId = await waitForCondition(async () => {
      let dirs;
      try {
        dirs = await readdir(join(env.stateDir, "jobs"));
      } catch {
        return null;
      }
      if (dirs.length === 0) return null;
      const id = dirs[0];
      const st = await env.worker.status(id).catch(() => null);
      if (!st || st.state !== "running") return null;
      const log = await env.worker.log(id).catch(() => null);
      if (!log || !log.includes("SUBMITTER_KILL_STARTED")) return null;
      return id;
    }, { timeoutMs: 10_000, label: "job running and started" });

    assert.strictEqual(submitterExit, null, "submitter should still be alive before SIGKILL");
    submitter.kill("SIGKILL");
    await submitterExited;
    assert.strictEqual(submitterExit.sig, "SIGKILL");

    // Reattach via a fresh CliCiClient using only the job ID.
    const client = createCliCiClient({ configPath: env.configPath, command: [process.execPath, CLI_PATH] });
    const finalStatus = await client.wait(jobId, { timeoutMs: 10_000 });
    assert.strictEqual(finalStatus.state, "finished");
    assert.strictEqual(finalStatus.outcome, "passed");
    assert.strictEqual(finalStatus.attempt, 1);

    const signed = await client.receipt(jobId);
    assert.ok(signed);
    const verified = verifyReceipt(signed, env.trustedKeys);
    assert.strictEqual(verified.outcome, "passed");
    assert.strictEqual(verified.commit, commit);

    const log = await env.worker.log(jobId);
    assert.ok(log?.includes("SUBMITTER_KILL_FINISHED"));
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
    await env.cleanup();
  }
});

test("SIGKILL runner mid-check: new runner finishes job as attempt 2 once; maxAttempts=1 ends as infrastructure", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available in this environment");
    return;
  }

  // Part A: maxAttempts=2 -> recover strictly via documented CliCiClient (never manual run).
  const env = await makeTestEnv({ maxAttempts: 2, timeoutMs: 15_000 });
  try {
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);
    const commit = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            "echo RUNNER_KILL_MARKER",
            "sleep 0.35",
            "echo RUNNER_KILL_DONE",
            "exit 0",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "recoverable check",
    );
    const client = createCliCiClient({ configPath: env.configPath, command: [process.execPath, CLI_PATH] });
    const job = await client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
    });

    const runnerPid = await waitForCondition(async () => {
      const st = await env.worker.status(job.id);
      if (st.state !== "running" || st.attempt !== 1) return null;
      const log = await env.worker.log(job.id, { attempt: 1 });
      if (!log || !log.includes("RUNNER_KILL_MARKER")) return null;
      return (await readRunnerInfo(env.stateDir))?.pid ?? null;
    }, { timeoutMs: 10_000, label: "runner1 executing attempt 1" });

    process.kill(runnerPid, "SIGKILL");
    await waitForCondition(() => {
      try { process.kill(runnerPid, 0); return false; } catch { return true; }
    }, { timeoutMs: 5000, label: "runner1 exited after SIGKILL" });

    // Derived state: without a live runner holding it, unfinished job is queued immediately.
    const afterKill = await env.worker.status(job.id);
    assert.strictEqual(afterKill.state, "queued");
    assert.strictEqual(afterKill.attempt, 1);

    // Recover strictly via documented client.wait (no manual runner invocation).
    const finished = await client.wait(job.id, { timeoutMs: 10_000 });
    assert.strictEqual(finished.state, "finished");
    assert.strictEqual(finished.outcome, "passed");
    assert.strictEqual(finished.attempt, 2);
    assert.strictEqual(finished.attempts.length, 2);
    assert.strictEqual(finished.attempts[0].attempt, 1);
    assert.strictEqual(finished.attempts[0].outcome, "abandoned");
    assert.strictEqual(finished.attempts[0].hasReceipt, false);
    assert.strictEqual(finished.attempts[1].attempt, 2);
    assert.strictEqual(finished.attempts[1].outcome, "passed");
    assert.strictEqual(finished.attempts[1].hasReceipt, true);

    const log1 = await env.worker.log(job.id, { attempt: 1 });
    const log2 = await env.worker.log(job.id, { attempt: 2 });
    assert.ok(log1?.includes("RUNNER_KILL_MARKER"));
    assert.ok(log2?.includes("RUNNER_KILL_DONE"));

    const signed2 = await client.receipt(job.id);
    assert.ok(signed2);
    const verified2 = verifyReceipt(signed2, env.trustedKeys);
    assert.strictEqual(verified2.attempt, 2);
    assert.strictEqual(verified2.outcome, "passed");

    // Re-submitting and waiting must not execute another attempt (ran once after recovery).
    const resub = await client.submit({ repository: "example/repo", commit, worktree: repoDir });
    assert.strictEqual(resub.attempt, 2);
    assert.strictEqual(resub.state, "finished");
  } finally {
    await env.cleanup();
  }

  // Part B: maxAttempts=1 -> runner SIGKILLed mid-check -> client.wait ends job as infrastructure.
  const envSingle = await makeTestEnv({ maxAttempts: 1, timeoutMs: 15_000 });
  try {
    const repoDir = join(envSingle.root, "repo");
    await initFixtureRepo(repoDir);
    const commit = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: "#!/bin/sh\necho SINGLE_ATTEMPT_START\nsleep 5\n",
          mode: 0o755,
        },
      },
      "single attempt check",
    );
    const client = createCliCiClient({ configPath: envSingle.configPath, command: [process.execPath, CLI_PATH] });
    const job = await client.submit({
      repository: "example/repo",
      commit,
      worktree: repoDir,
    });

    const runnerPid = await waitForCondition(async () => {
      const log = await envSingle.worker.log(job.id, { attempt: 1 });
      if (!log || !log.includes("SINGLE_ATTEMPT_START")) return null;
      return (await readRunnerInfo(envSingle.stateDir))?.pid ?? null;
    }, { timeoutMs: 10_000, label: "single attempt started" });

    process.kill(runnerPid, "SIGKILL");
    await waitForCondition(() => {
      try { process.kill(runnerPid, 0); return false; } catch { return true; }
    }, { timeoutMs: 5000, label: "single-attempt runner exited" });

    const done = await client.wait(job.id, { timeoutMs: 10_000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "infrastructure");
    const signed = await client.receipt(job.id);
    assert.ok(signed);
    const receipt = verifyReceipt(signed, envSingle.trustedKeys);
    assert.strictEqual(receipt.outcome, "infrastructure");
    assert.match(receipt.evidence, /maxAttempts=1/);
  } finally {
    await envSingle.cleanup();
  }
});

test("distinguishes passed, failed (evidence + $DISPATCH_CI_REPORT), setup, timeout (process tree gone + retry gating), and infrastructure", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available in this environment");
    return;
  }

  const env = await makeTestEnv({ timeoutMs: 450, maxAttempts: 2 });
  try {
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);

    // 1. failed with $DISPATCH_CI_REPORT (multiple lines -> last cause kept)
    const commitFailedCause = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            'printf \'{"cause":"transient"}\\nnot-json\\n{"cause":"dependencies"}\\n\' >> "$DISPATCH_CI_REPORT"',
            "echo FAIL_EVIDENCE_LINE_99",
            "exit 3",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "fail with reported cause",
    );

    // 2. failed without $DISPATCH_CI_REPORT (must NOT guess cause from stdout)
    const commitFailedNoReport = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            'echo \'{"cause":"guessed-from-log"}\'',
            "echo DEPENDENCY_ERROR_TEXT",
            "exit 4",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "fail without report file",
    );

    // 3. setup: missing check script
    const repoNoCheck = join(env.root, "repo-nocheck");
    await initFixtureRepo(repoNoCheck);
    const commitNoCheck = await commitFixtureFiles(
      repoNoCheck,
      { "README.md": "no check script here\n" },
      "missing check",
    );

    // 4. setup: symlink check script (not a regular file)
    const repoSymlink = join(env.root, "repo-symlink");
    await initFixtureRepo(repoSymlink);
    const commitSymlink = await commitFixtureFiles(
      repoSymlink,
      {
        "real-check.sh": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 },
        "scripts/check": { symlinkTarget: "../real-check.sh" },
      },
      "symlink check",
    );

    // 5. timeout: spawns background grandchild process with unique token
    const timeoutToken = `ci-timeout-tree-${randomBytes(6).toString("hex")}`;
    const commitTimeout = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            `sh -c 'sleep 30; true' "${timeoutToken}" &`,
            "echo TIMEOUT_TREE_SPAWNED",
            "sleep 30",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "timeout with child tree",
    );

    // 6. passed
    const commitPassed = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": { content: "#!/bin/sh\necho ALL_GREEN\nexit 0\n", mode: 0o755 },
      },
      "passing check",
    );

    const pFailCause = await packCommit(repoDir, commitFailedCause, env.root);
    const pFailNoReport = await packCommit(repoDir, commitFailedNoReport, env.root);
    const pNoCheck = await packCommit(repoNoCheck, commitNoCheck, env.root);
    const pSymlink = await packCommit(repoSymlink, commitSymlink, env.root);
    const pTimeout = await packCommit(repoDir, commitTimeout, env.root);
    const pPassed = await packCommit(repoDir, commitPassed, env.root);

    // 7. infrastructure via corrupt pack (valid sha256 of invalid git pack bytes)
    const bogusPackBytes = Buffer.from("NOT_A_VALID_GIT_PACK_DATA", "utf8");
    const bogusPackSha = sha256Hex(bogusPackBytes);
    const fakeCommit = "1234567890abcdef1234567890abcdef12345678";

    const jFailCause = await env.worker.submit({
      repository: "example/repo", commit: commitFailedCause, pack: pFailCause.packPath, packSha256: pFailCause.packSha256,
    });
    const jFailNoReport = await env.worker.submit({
      repository: "example/repo", commit: commitFailedNoReport, pack: pFailNoReport.packPath, packSha256: pFailNoReport.packSha256,
    });
    const jNoCheck = await env.worker.submit({
      repository: "example/repo", commit: commitNoCheck, pack: pNoCheck.packPath, packSha256: pNoCheck.packSha256,
    });
    const jSymlink = await env.worker.submit({
      repository: "example/repo", commit: commitSymlink, pack: pSymlink.packPath, packSha256: pSymlink.packSha256,
    });
    const jTimeout = await env.worker.submit({
      repository: "example/repo", commit: commitTimeout, pack: pTimeout.packPath, packSha256: pTimeout.packSha256,
    });
    const jPassed = await env.worker.submit({
      repository: "example/repo", commit: commitPassed, pack: pPassed.packPath, packSha256: pPassed.packSha256,
    });
    const jInfraPack = await env.worker.submit({
      repository: "example/repo", commit: fakeCommit, pack: bogusPackBytes, packSha256: bogusPackSha,
    });

    const runRes = await env.worker.run({ once: true });
    assert.strictEqual(runRes.ran, 7);

    // Verify failed + reported cause
    const rFailCause = verifyReceipt(await env.worker.receipt(jFailCause.id), env.trustedKeys);
    assert.strictEqual(rFailCause.outcome, "failed");
    assert.strictEqual(rFailCause.stages.length, 1);
    assert.strictEqual(rFailCause.stages[0].exitCode, 3);
    assert.strictEqual(rFailCause.stages[0].cause, "dependencies");
    assert.match(rFailCause.evidence, /Command \.\/scripts\/check failed \(exit code 3\)/);
    assert.match(rFailCause.evidence, /Reported cause: dependencies/);
    assert.match(rFailCause.evidence, /FAIL_EVIDENCE_LINE_99/);

    // Verify failed without $DISPATCH_CI_REPORT has NO guessed cause
    const rFailNoReport = verifyReceipt(await env.worker.receipt(jFailNoReport.id), env.trustedKeys);
    assert.strictEqual(rFailNoReport.outcome, "failed");
    assert.strictEqual(rFailNoReport.stages[0].exitCode, 4);
    assert.strictEqual(rFailNoReport.stages[0].cause, undefined);

    // Verify setup (missing check and symlink check)
    const rNoCheck = verifyReceipt(await env.worker.receipt(jNoCheck.id), env.trustedKeys);
    assert.strictEqual(rNoCheck.outcome, "setup");
    assert.strictEqual(rNoCheck.stages.length, 0);
    assert.match(rNoCheck.evidence, /does not exist/i);

    const rSymlink = verifyReceipt(await env.worker.receipt(jSymlink.id), env.trustedKeys);
    assert.strictEqual(rSymlink.outcome, "setup");
    assert.strictEqual(rSymlink.stages.length, 0);
    assert.match(rSymlink.evidence, /not a regular file|symlink/i);

    // Verify setup is final (cannot be retried even with retry: true)
    await env.worker.submit({
      repository: "example/repo", commit: commitNoCheck, pack: pNoCheck.packPath, packSha256: pNoCheck.packSha256, retry: true,
    });
    assert.strictEqual((await env.worker.status(jNoCheck.id)).state, "finished");

    // Verify passed
    const rPassed = verifyReceipt(await env.worker.receipt(jPassed.id), env.trustedKeys);
    assert.strictEqual(rPassed.outcome, "passed");
    assert.strictEqual(rPassed.evidence, "");
    assert.strictEqual(rPassed.stages[0].exitCode, 0);

    // Verify timeout + whole process tree gone
    const rTimeout1 = verifyReceipt(await env.worker.receipt(jTimeout.id, { attempt: 1 }), env.trustedKeys);
    assert.strictEqual(rTimeout1.outcome, "timeout");
    assert.strictEqual(rTimeout1.attempt, 1);
    assert.strictEqual(rTimeout1.stages[0].exitCode, null);
    assert.match(rTimeout1.evidence, /timed out/i);
    assert.strictEqual((await findProcessesByToken(timeoutToken)).length, 0);

    // Resubmitting timeout WITHOUT retry: true must NOT re-run
    const noRetryStatus = await env.worker.submit({
      repository: "example/repo", commit: commitTimeout, pack: pTimeout.packPath, packSha256: pTimeout.packSha256,
    });
    assert.strictEqual(noRetryStatus.state, "finished");
    assert.strictEqual(noRetryStatus.attempt, 1);
    assert.strictEqual((await env.worker.run({ once: true })).ran, 0);

    // Resubmitting timeout WITH retry: true runs attempt 2 and keeps attempt 1's receipt & log intact
    const retryStatus = await env.worker.submit({
      repository: "example/repo", commit: commitTimeout, pack: pTimeout.packPath, packSha256: pTimeout.packSha256, retry: true,
    });
    assert.strictEqual(retryStatus.state, "queued");
    assert.strictEqual((await env.worker.run({ once: true })).ran, 1);
    const afterRetry = await env.worker.status(jTimeout.id);
    assert.strictEqual(afterRetry.attempt, 2);
    assert.strictEqual(afterRetry.outcome, "timeout");
    const rTimeout1Still = verifyReceipt(await env.worker.receipt(jTimeout.id, { attempt: 1 }), env.trustedKeys);
    const rTimeout2 = verifyReceipt(await env.worker.receipt(jTimeout.id, { attempt: 2 }), env.trustedKeys);
    assert.strictEqual(rTimeout1Still.attempt, 1);
    assert.strictEqual(rTimeout2.attempt, 2);
    assert.ok(await env.worker.log(jTimeout.id, { attempt: 1 }));
    assert.ok(await env.worker.log(jTimeout.id, { attempt: 2 }));
    assert.strictEqual((await findProcessesByToken(timeoutToken)).length, 0);

    // Verify infrastructure (unpack failure)
    const rInfraPack = verifyReceipt(await env.worker.receipt(jInfraPack.id), env.trustedKeys);
    assert.strictEqual(rInfraPack.outcome, "infrastructure");
    assert.strictEqual(rInfraPack.tree, "");
    assert.match(rInfraPack.evidence, /unpack failed/i);
  } finally {
    await env.cleanup();
  }

  // Also test infrastructure when sandbox binary cannot start
  const envBadBwrap = await makeTestEnv({ bwrap: "/nonexistent/dispatch-ci-missing-bwrap" });
  try {
    const repoDir = join(envBadBwrap.root, "repo");
    await initFixtureRepo(repoDir);
    const commit = await commitFixtureFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\nexit 0\n", mode: 0o755 } },
      "valid check",
    );
    const pack = await packCommit(repoDir, commit, envBadBwrap.root);
    const job = await envBadBwrap.worker.submit({
      repository: "example/repo",
      commit,
      pack: pack.packPath,
      packSha256: pack.packSha256,
    });
    await envBadBwrap.worker.run({ once: true });
    const receipt = verifyReceipt(
      await envBadBwrap.worker.receipt(job.id),
      envBadBwrap.trustedKeys,
    );
    assert.strictEqual(receipt.outcome, "infrastructure");
    assert.match(receipt.evidence, /sandbox failed to start/i);
  } finally {
    await envBadBwrap.cleanup();
  }
});

test("cancel kills the entire sandbox process tree and marks the job cancelled", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available in this environment");
    return;
  }
  const env = await makeTestEnv({ timeoutMs: 20_000 });
  const cancelToken = `ci-cancel-tree-${randomBytes(6).toString("hex")}`;
  const runnerAbort = new AbortController();
  let runnerPromise = null;
  try {
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);
    const commit = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            `sh -c 'sleep 60; true' "${cancelToken}" &`,
            "echo CANCEL_READY",
            "sleep 60",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "cancellable check",
    );
    const pack = await packCommit(repoDir, commit, env.root);
    const job = await env.worker.submit({
      repository: "example/repo",
      commit,
      pack: pack.packPath,
      packSha256: pack.packSha256,
    });

    runnerPromise = env.worker.run({ once: true, signal: runnerAbort.signal });

    await waitForCondition(async () => {
      const st = await env.worker.status(job.id);
      if (st.state !== "running") return false;
      const log = await env.worker.log(job.id);
      if (!log || !log.includes("CANCEL_READY")) return false;
      return (await findProcessesByToken(cancelToken)).length > 0;
    }, { timeoutMs: 10_000, label: "cancellable job and child process running" });

    const cancelled = await env.worker.cancel(job.id);
    assert.strictEqual(cancelled.state, "cancelled");
    await runnerPromise;

    assert.strictEqual((await findProcessesByToken(cancelToken)).length, 0);
    assert.strictEqual(await env.worker.receipt(job.id), null);
  } finally {
    runnerAbort.abort();
    await runnerPromise?.catch(() => {});
    await env.cleanup();
  }
});

test("sandbox cannot read worker key, state directory, host home, git config, or host env secrets (real bwrap)", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available in this environment");
    return;
  }
  const env = await makeTestEnv({ timeoutMs: 10_000 });
  const prevSecret = process.env.DISPATCH_CI_HOST_SECRET;
  process.env.DISPATCH_CI_HOST_SECRET = "host-only-secret-value";
  try {
    const hostSecretFile = join(env.root, "host-secret.txt");
    await writeFile(hostSecretFile, "TOP_SECRET_HOST_DATA\n", { mode: 0o600 });

    const hostHome = process.env.HOME ?? "";
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);
    const commit = await commitFixtureFiles(
      repoDir,
      {
        "scripts/check": {
          content: [
            "#!/bin/sh",
            "set -eu",
            `if [ -e "${env.keyFile}" ]; then echo "LEAK: keyFile visible"; exit 11; fi`,
            `if [ -e "${env.stateDir}" ]; then echo "LEAK: stateDir visible"; exit 12; fi`,
            `if [ -e "${hostSecretFile}" ]; then echo "LEAK: hostSecretFile visible"; exit 13; fi`,
            ...(hostHome && hostHome !== "/work/home"
              ? [`if [ -e "${hostHome}" ]; then echo "LEAK: host home visible"; exit 17; fi`]
              : []),
            `if [ -e "/work/repo/.git/config" ]; then echo "LEAK: .git/config still present"; exit 14; fi`,
            'if [ -n "${DISPATCH_CI_HOST_SECRET:-}" ]; then echo "LEAK: host env visible"; exit 15; fi',
            'if [ "$HOME" != "/work/home" ]; then echo "LEAK: unexpected HOME=$HOME"; exit 16; fi',
            "echo SANDBOX_ISOLATION_VERIFIED",
          ].join("\n") + "\n",
          mode: 0o755,
        },
      },
      "sandbox isolation probe",
    );
    const pack = await packCommit(repoDir, commit, env.root);
    const job = await env.worker.submit({
      repository: "example/repo",
      commit,
      pack: pack.packPath,
      packSha256: pack.packSha256,
    });

    await env.worker.run({ once: true });
    const signed = await env.worker.receipt(job.id);
    assert.ok(signed);
    const receipt = verifyReceipt(signed, env.trustedKeys);
    assert.strictEqual(receipt.outcome, "passed", `Sandbox isolation probe failed: ${receipt.evidence}`);
    const log = await env.worker.log(job.id);
    assert.ok(log?.includes("SANDBOX_ISOLATION_VERIFIED"));
  } finally {
    if (prevSecret === undefined) {
      delete process.env.DISPATCH_CI_HOST_SECRET;
    } else {
      process.env.DISPATCH_CI_HOST_SECRET = prevSecret;
    }
    await env.cleanup();
  }
});

test("a repository with nix gets it for every check, as its contract says", async (t) => {
  if (!BWRAP_OK || !existsSync("/nix/var/nix/daemon-socket/socket") || !existsSync("/nix/var/nix/profiles/default/bin/nix")) {
    t.skip("bwrap or a Nix daemon is not available in this environment");
    return;
  }
  const env = await makeTestEnv({ timeoutMs: 20_000, repositories: [{ name: "example/repo", check: "./scripts/check", package: "./scripts/check-package", nix: true }] });
  try {
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);
    const probe = { content: "#!/bin/sh\nset -eu\nnix store info --store daemon\n", mode: 0o755 };
    const commit = await commitFixtureFiles(repoDir, { "scripts/check": probe, "scripts/check-package": probe }, "nix probe");
    const pack = await packCommit(repoDir, commit, env.root);
    const job = await env.worker.submit({ repository: "example/repo", commit, pack: pack.packPath, packSha256: pack.packSha256 });
    await env.worker.run({ once: true });
    const receipt = verifyReceipt(await env.worker.receipt(job.id), env.trustedKeys);
    assert.strictEqual(receipt.outcome, "passed", receipt.evidence);
    assert.deepStrictEqual(receipt.stages.map((stage) => stage.command), ["./scripts/check", "./scripts/check-package"]);
  } finally {
    await env.cleanup();
  }
});

test("CLI keygen writes 0600 private key and emits JSON metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-ci-keygen-"));
  try {
    const outKey = join(dir, "worker.pem");
    const stdout = execFileSync(
      process.execPath,
      [CLI_PATH, "keygen", "--out", outKey],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(stdout);
    assert.match(parsed.keyId, /^[0-9a-f]{64}$/);
    assert.strictEqual(parsed.keyFile, outKey);
    assert.ok(parsed.publicKeyPem.includes("BEGIN PUBLIC KEY"));
    assert.strictEqual(parsed.privateKeyPem, undefined);
    const pem = await readFile(outKey, "utf8");
    assert.ok(pem.includes("BEGIN PRIVATE KEY"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CliCiClient submit, status, cancel, and wait work across fresh client instances", async (t) => {
  if (!BWRAP_OK) {
    t.skip("bwrap is not available in this environment");
    return;
  }
  const env = await makeTestEnv({ timeoutMs: 10_000, useSystemdRun: false });
  try {
    const repoDir = join(env.root, "repo");
    await initFixtureRepo(repoDir);
    const commitPass = await commitFixtureFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\necho CLIENT_OK\nexit 0\n", mode: 0o755 } },
      "client pass",
    );
    const commitSlow = await commitFixtureFiles(
      repoDir,
      { "scripts/check": { content: "#!/bin/sh\nsleep 30\n", mode: 0o755 } },
      "client cancel",
    );

    const client1 = createCliCiClient({ configPath: env.configPath, command: [process.execPath, CLI_PATH] });
    const submitted = await client1.submit({
      repository: "example/repo",
      commit: commitPass,
      worktree: repoDir,
    });
    assert.match(submitted.id, /^[0-9a-f]{64}$/);

    // Reattach from a brand new client instance.
    const client2 = createCliCiClient({ configPath: env.configPath, command: [process.execPath, CLI_PATH] });
    const done = await client2.wait(submitted.id, { timeoutMs: 10_000 });
    assert.strictEqual(done.state, "finished");
    assert.strictEqual(done.outcome, "passed");
    const checkedStatus = await client2.status(submitted.id);
    assert.strictEqual(checkedStatus.outcome, "passed");

    // Submit queued job with noStart and cancel through client.
    const queued = await client2.submit({
      repository: "example/repo",
      commit: commitSlow,
      worktree: repoDir,
      noStart: true,
    });
    assert.strictEqual(queued.state, "queued");
    const cancelled = await client2.cancel(queued.id);
    assert.strictEqual(cancelled.state, "cancelled");
  } finally {
    await env.cleanup();
  }
});
