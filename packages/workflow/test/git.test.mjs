import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeCheckout, handOver, mergeExact, openCheckout, openWorkspace, releaseWorkspace, syncCheckout, updateFromBase } from "../dist/git.js";

// Nothing from the caller's own Git setup or an enclosing hook may reach these repositories.
const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd, args) => new Promise(resolve => execFile("git", args, { cwd, env, timeout: 20_000 }, (error, stdout, stderr) =>
  resolve({ code: error ? typeof error.code === "number" ? error.code : 128 : 0, stdout, stderr })));
const must = async (cwd, ...args) => { const result = await git(cwd, args); assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`); return result.stdout.trim(); };

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "workflow-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  await must(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  const clone = async name => { await must(root, "clone", "--quiet", origin, name); return join(root, name); };
  const first = await clone("first");
  const commit = async (cwd, file, text = file) => { await writeFile(join(cwd, file), text); await must(cwd, "add", "-A"); await must(cwd, "commit", "--quiet", "-m", file); return must(cwd, "rev-parse", "HEAD"); };
  await must(first, "checkout", "--quiet", "-B", "main");
  await commit(first, "README"); await must(first, "push", "--quiet", "-u", "origin", "main");
  const space = (repository, n) => ({ repository, path: join(root, `work-${n}`), branch: `run-${n}`, remote: "origin", base: "main" });
  return { root, origin, first, clone, commit, space, tip: () => must(origin, "rev-parse", "main") };
}

test("the exact commit lands on main and the workspace is cleaned up", async t => {
  const { first, commit, space, tip } = await setup(t);
  const run = space(first, 1);
  await openWorkspace(git, run);
  const change = await commit(run.path, "a");
  assert.deepEqual(await handOver(git, run), { commit: change });
  assert.deepEqual(await mergeExact(git, run, change), { type: "merged", commit: change });
  assert.equal(await tip(), change);
  assert.deepEqual(await mergeExact(git, run, change), { type: "merged", commit: change }, "asking again merges nothing twice");
  assert.deepEqual(await syncCheckout(git, run), { synced: true });
  assert.equal(await must(first, "rev-parse", "HEAD"), change);
  assert.deepEqual(await releaseWorkspace(git, run), { removed: true, branch: "deleted" });
  assert.ok(!existsSync(run.path));
  assert.deepEqual(await releaseWorkspace(git, run), { removed: true, branch: "deleted" }, "cleaning up again is harmless");
});

test("two hosts that merge at once: one lands, the other must be checked again", async t => {
  const { first, clone, commit, space, tip } = await setup(t);
  const second = await clone("second");
  for (let round = 0; round < 5; round++) {
    const runs = [space(first, `a${round}`), space(second, `b${round}`)];
    const changes = [];
    for (const run of runs) { await openWorkspace(git, run); changes.push(await commit(run.path, `${run.branch}.txt`)); }
    const results = await Promise.all(runs.map((run, n) => mergeExact(git, run, changes[n])));
    assert.deepEqual(results.map(result => result.type).sort(), ["behind", "merged"]);
    const loser = results.findIndex(result => result.type === "behind");
    assert.equal(await tip(), changes[1 - loser]);
    const updated = await updateFromBase(git, runs[loser]);
    assert.notEqual(updated.commit, changes[loser], "a new commit, so nothing checked before covers it");
    assert.deepEqual(await mergeExact(git, runs[loser], updated.commit), { type: "merged", commit: updated.commit });
    assert.equal(await tip(), updated.commit);
  }
});

test("someone else's push between the check and the merge is never overwritten", async t => {
  const { first, clone, commit, space, tip } = await setup(t);
  const second = await clone("second");
  const run = space(first, 1);
  await openWorkspace(git, run);
  const change = await commit(run.path, "a");
  let theirs;
  const racing = async (cwd, args) => {
    if (args[0] === "push" && !theirs) { theirs = await commit(second, "theirs"); await must(second, "push", "--quiet", "origin", "main"); }
    return git(cwd, args);
  };
  assert.deepEqual(await mergeExact(racing, run, change), { type: "behind", base: theirs });
  assert.equal(await tip(), theirs);
});

test("a push that landed before the connection broke is found, and a refusal is not taken for one", async t => {
  const { origin, first, commit, space, tip } = await setup(t);
  const run = space(first, 1);
  await openWorkspace(git, run);
  const change = await commit(run.path, "a");
  await writeFile(join(origin, "hooks/pre-receive"), "#!/bin/sh\necho protected >&2\nexit 1\n", { mode: 0o755 });
  const refused = await mergeExact(git, run, change);
  assert.equal(refused.type, "refused");
  assert.match(refused.reason, /protected/);
  await rm(join(origin, "hooks/pre-receive"));
  const cut = async (cwd, args) => { const result = await git(cwd, args); return args[0] === "push" ? { code: 128, stdout: "", stderr: "connection closed" } : result; };
  assert.equal((await mergeExact(cut, run, change)).type, "merged");
  assert.equal(await tip(), change);
});

test("a conflict is reported with its files and leaves the branch as it was", async t => {
  const { first, commit, space } = await setup(t);
  const run = space(first, 1);
  await openWorkspace(git, run);
  const change = await commit(run.path, "same", "mine");
  await commit(first, "same", "theirs"); await must(first, "push", "--quiet", "origin", "main");
  assert.equal((await mergeExact(git, run, change)).type, "behind");
  assert.deepEqual(await updateFromBase(git, run), { conflicts: ["same"] });
  assert.deepEqual(await handOver(git, run), { commit: change });
});

test("work that is not in a commit is never handed over or cleaned away", async t => {
  const { first, commit, space } = await setup(t);
  const cases = {
    untracked: run => writeFile(join(run.path, "notes"), "x"),
    nested: async run => { await mkdir(join(run.path, "deep")); await writeFile(join(run.path, "deep/notes"), "x"); },
    changed: run => writeFile(join(run.path, "README"), "x"),
    staged: async run => { await writeFile(join(run.path, "README"), "x"); await must(run.path, "add", "-A"); },
    merging: async run => { await commit(run.path, "b"); await commit(first, "c"); await must(run.path, "merge", "--quiet", "--no-commit", "--no-ff", "main"); await must(run.path, "rm", "-q", "--cached", "c"); await rm(join(run.path, "c")); },
    detached: async run => { await must(run.path, "checkout", "--quiet", "--detach"); await commit(run.path, "lost"); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const run = space(first, name);
    await openWorkspace(git, run);
    await change(run);
    assert.ok("problem" in await handOver(git, run), name);
    const released = await releaseWorkspace(git, run);
    assert.equal(released.removed, false, name);
    assert.ok(existsSync(run.path), name);
    // The same run finds its folder and its work again.
    if (name !== "detached") { await openWorkspace(git, run); assert.ok("problem" in await handOver(git, run), name); }
  }
});

test("a file that appears during the cleanup is kept", async t => {
  const { first, space } = await setup(t);
  const run = space(first, 1);
  await openWorkspace(git, run);
  const late = async (cwd, args) => { if (args[1] === "remove") await writeFile(join(run.path, "late"), "x"); return git(cwd, args); };
  assert.equal((await releaseWorkspace(late, run)).removed, false);
  assert.ok(existsSync(join(run.path, "late")));
});

test("an unmerged branch outlives its folder", async t => {
  const { first, commit, space } = await setup(t);
  const run = space(first, 1);
  await openWorkspace(git, run);
  const change = await commit(run.path, "a");
  assert.deepEqual(await releaseWorkspace(git, run), { removed: true, branch: "kept" });
  assert.equal(await must(first, "rev-parse", run.branch), change);
  assert.deepEqual(await openWorkspace(git, run), { commit: change });
});

test("a person's own checkout moves only when nothing of theirs is in the way", async t => {
  const { first, commit, space } = await setup(t);
  const run = space(first, 1);
  await openWorkspace(git, run);
  await mergeExact(git, run, await commit(run.path, "a"));
  await writeFile(join(first, "mine"), "x");
  assert.match((await syncCheckout(git, run)).reason, /local changes/);
  await rm(join(first, "mine"));
  await must(first, "checkout", "--quiet", "-b", "other");
  assert.match((await syncCheckout(git, run)).reason, /not on main/);
  await must(first, "checkout", "--quiet", "main"); await commit(first, "unpushed");
  assert.match((await syncCheckout(git, run)).reason, /commits that origin does not/);
});

test("a reviewer gets the exact commit, apart from the author's folder", async t => {
  const { root, first, commit, space } = await setup(t);
  const run = space(first, 1);
  await openWorkspace(git, run);
  const change = await commit(run.path, "a");
  await commit(run.path, "later");
  const path = join(root, "review");
  await openCheckout(git, first, path, change);
  await openCheckout(git, first, path, change);
  assert.equal(await must(path, "rev-parse", "HEAD"), change);
  assert.ok(!existsSync(join(path, "later")));
  await assert.rejects(openCheckout(git, first, path, await must(run.path, "rev-parse", "HEAD")), /another commit/);
  // A review that starts over after a crash must not see what the last one changed.
  await writeFile(join(path, "a"), "edited"); await writeFile(join(path, "scratch"), "x");
  await openCheckout(git, first, path, change);
  assert.equal(await must(path, "status", "--porcelain", "--ignored"), "");
  assert.equal(await must(path, "rev-parse", "HEAD"), change);
  await must(path, "checkout", "--quiet", "-b", "surprise");
  await assert.rejects(openCheckout(git, first, path, change), /on a branch/);
  await writeFile(join(path, "theirs"), "x");
  await assert.rejects(closeCheckout(git, first, path), /on a branch/);
  assert.ok(existsSync(join(path, "theirs")));
  await must(path, "checkout", "--quiet", "--detach", change);
  await closeCheckout(git, first, path);
  await closeCheckout(git, first, path);
  assert.ok(!existsSync(path));
});
