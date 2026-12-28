import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateKeyPair, signReceipt } from "@dispatch/ci/receipt";
import { apply, missing, start, stepOf } from "../dist/index.js";
import { wrongRemote } from "../dist/git.js";
import { createRepositoryHost, githubPullRequests, receiptProblem } from "../dist/repository.js";
import { chris, policy, read } from "./support.mjs";

const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd, args) => new Promise(resolve => execFile("git", args, { cwd, env, timeout: 20_000 }, (error, stdout, stderr) =>
  resolve({ code: error ? typeof error.code === "number" ? error.code : 128 : 0, stdout, stderr })));
const must = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const repository = "example/app";
const keys = generateKeyPair(), stranger = generateKeyPair();
const receiptFor = (commit, change = {}, key = keys) => signReceipt({ version: 1, worker: "w", repository, commit, tree: "a".repeat(40), checkIdentity: "b".repeat(64),
  checkSources: { "./scripts/check": "c".repeat(64) }, outcome: "passed", stages: [{ command: "./scripts/check", exitCode: 0, ms: 5 }], evidence: "", log: { sha256: "d".repeat(64), bytes: 1 },
  attempt: 1, startedAt: 1_000, finishedAt: 4_000, ...change }, key.privateKeyPem);

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "workflow-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git"), checkout = join(root, "checkout"), other = join(root, "other");
  must(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  const commit = async (cwd, file, text = file) => { await writeFile(join(cwd, file), text); must(cwd, "add", "-A"); must(cwd, "commit", "--quiet", "-m", file); return must(cwd, "rev-parse", "HEAD"); };
  must(root, "clone", "--quiet", origin, checkout); must(checkout, "checkout", "--quiet", "-B", "main");
  await commit(checkout, "README"); must(checkout, "push", "--quiet", "-u", "origin", "main"); must(root, "clone", "--quiet", origin, other);
  const world = { jobs: new Map(), submitted: [], results: [], cancelled: [], request: undefined };
  const ci = {
    async submit(input) {
      world.submitted.push(input);
      const id = `job-${input.commit}`;
      if (world.states?.[id] === "cancelled" && !input.retry) return { id, state: "cancelled" };
      if (!world.jobs.has(id) || input.retry) world.jobs.set(id, receiptFor(input.commit, world.results.shift()));
      delete world.states?.[id];
      return { id, state: "queued" };
    },
    async status(id) { return { id, state: world.states?.[id] ?? (world.jobs.get(id) ? "finished" : "running") }; },
    async wait(id, { signal }) { signal.throwIfAborted(); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })); return { id }; },
    async cancel(id) { world.cancelled.push(id); return { id, state: "cancelled" }; },
    async receipt(id) { return world.jobs.get(id); },
  };
  const make = (extra = {}) => createRepositoryHost({ repository, checkout, worktrees: join(root, "runs"), git, ci, trustedKeys: { w: [keys.publicKeyPem] }, requiredChecks: ["./scripts/check"], policy,
    pullRequest: async () => world.request, ...extra });
  const saved = [];
  const context = (extra = {}) => ({ runId: "r1", turn: 1, revisions: {}, signal: new AbortController().signal, jobId: undefined, saveJobId: async id => { saved.push(id); }, ...extra });
  let { run } = start({ id: "r1", key: "key-1", target: `${repository}#main`, request: "x", definition: read(), author: chris });
  const flow = {
    get run() { return run; },
    get at() { return run.current?.step; },
    event(event) { const next = apply(run, event); assert.equal(next.refused, undefined); run = next.run; return next; },
    settle(outcome) { return flow.event({ type: "settled", turn: run.current.turn, outcome }); },
    input() { const step = stepOf(run, run.current.step); return { run, assignment: run.current, step, action: step.action, revisions: run.current.inputs }; },
    /** What the saved-run layer does for an agent step, with `work` in place of the agent. */
    async agent(host, work) {
      const step = stepOf(run, run.current.step);
      const { cwd } = await host.prepareAgent({ run, assignment: run.current, step });
      await work?.(cwd);
      if (!step.produces) return flow.settle({ type: "done", summary: "ok" });
      const handed = await host.handOver({ run, assignment: run.current, step, artifact: step.produces, cwd });
      assert.equal(handed.problem, undefined);
      return flow.settle({ type: "done", summary: "ok", revision: handed.revision });
    },
    async action(host, extra) {
      const input = flow.input();
      const check = host.policy(input.action, input);
      const denied = check ? missing(check.policy, run, input.action, check.artifact, check.verify) : [];
      if (denied.length) return { type: "denied", denied };
      const outcome = await host.actions[input.action].run(input, context(extra));
      flow.settle(outcome);
      return outcome;
    },
  };
  /** Take the coding workflow up to the merge. */
  const ready = async host => {
    await flow.agent(host);
    await flow.agent(host, cwd => commit(cwd, "feature"));
    await flow.action(host);
    await flow.agent(host);
    await flow.agent(host, () => { world.request = { number: 7, url: "https://example.test/7", head: run.artifacts.change.revision, open: true }; });
    assert.equal(flow.at, "merge");
    return run.artifacts.change.revision;
  };
  return { root, origin, checkout, other, world, make, flow, commit, ready, saved, tip: () => must(origin, "rev-parse", "main") };
}

test("the coding workflow merges the exact commit that CI and review passed, then cleans up", async t => {
  const { root, checkout, flow, make, ready, tip, world, saved } = await setup(t);
  const host = make();
  const change = await ready(host);
  assert.equal((await flow.action(host)).type, "done");
  assert.equal(await tip(), change);
  assert.equal(flow.run.status, "finished");
  assert.deepEqual(world.submitted.map(item => item.commit), [change]);
  assert.deepEqual(saved, [`job-${change}`]);
  assert.equal(await host.release(flow.run), undefined);
  assert.equal(must(checkout, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
  assert.equal(must(checkout, "rev-parse", "HEAD"), change, "the person's checkout has it too");
  assert.equal(must(checkout, "branch", "--list", "workflow/*"), "");
  assert.ok(!existsSync(join(root, "runs/key-1/work")));
  assert.equal(await host.release(flow.run), undefined);
});

test("a reviewer sees the exact commit, not the author's folder", async t => {
  const { flow, make, commit } = await setup(t);
  const host = make();
  await flow.agent(host);
  let work;
  await flow.agent(host, cwd => { work = cwd; return commit(cwd, "feature"); });
  await flow.action(host);
  const { change } = flow.run.current.inputs;
  await commit(work, "later");
  await flow.agent(host, cwd => { assert.notEqual(cwd, work); assert.equal(must(cwd, "rev-parse", "HEAD"), change); assert.ok(!existsSync(join(cwd, "later"))); });
});

test("each CI result becomes the cause that says where it goes", async t => {
  const { flow, make, commit, world } = await setup(t);
  const host = make();
  await flow.agent(host);
  await flow.agent(host, cwd => commit(cwd, "one"));
  const stage = (exitCode, cause) => ({ command: "./scripts/check", exitCode, ms: 5, ...(cause ? { cause } : {}) });
  const outcomes = [
    [{ outcome: "timeout", stages: [stage(null)], evidence: "30 minutes passed" }, "timeout", "qualify"],
    [{ outcome: "failed", stages: [stage(1)], evidence: "seat.test.js: expected 4" }, "failed", "code"],
    [{ outcome: "failed", stages: [stage(1, "dependencies")], evidence: "2 high" }, "dependencies", "code"],
  ];
  for (const [result, cause, next] of outcomes) {
    world.results.push(result);
    const outcome = await flow.action(host);
    assert.deepEqual([outcome.type, outcome.cause], ["returned", cause]);
    assert.ok(outcome.summary.includes(result.evidence), "the evidence reaches whoever fixes it");
    assert.equal(flow.at, next);
    if (next === "code") await flow.agent(host, cwd => commit(cwd, `fix-${cause}`));
  }
  assert.deepEqual(world.submitted.map(item => !!item.retry), [false, true, false], "only a try of the same commit asks for a new attempt");
});

test("a missing check command goes to whoever looks after the tests", async t => {
  const { flow, make, commit, world } = await setup(t);
  const host = make();
  await flow.agent(host);
  await flow.agent(host, cwd => commit(cwd, "one"));
  world.results.push({ outcome: "setup", stages: [], evidence: "No ./scripts/check" });
  assert.equal((await flow.action(host)).cause, "setup");
  assert.equal(flow.at, "tests");
});

test("a run that comes back waits for the job it already has", async t => {
  const { flow, make, commit, world } = await setup(t);
  const host = make();
  await flow.agent(host);
  await flow.agent(host, cwd => commit(cwd, "feature"));
  const { change } = flow.run.current.inputs;
  world.jobs.set("job-known", receiptFor(change));
  assert.equal((await flow.action(host, { jobId: "job-known" })).type, "done");
  assert.deepEqual(world.submitted, []);
});

test("a worker that is down, or that answers for something else, says nothing about the commit", async t => {
  const { flow, make, commit, world } = await setup(t);
  const host = make();
  await flow.agent(host);
  await flow.agent(host, cwd => commit(cwd, "feature"));
  const { change } = flow.run.current.inputs;
  for (const receipt of [receiptFor("e".repeat(40)), receiptFor(change, {}, stranger)]) {
    world.jobs.set(`job-${change}`, receipt);
    const outcome = await host.actions["ci.qualify"].run(flow.input(), { signal: new AbortController().signal, jobId: undefined, saveJobId: async () => {} });
    assert.deepEqual([outcome.type, outcome.cause], ["returned", "infrastructure"]);
  }
  assert.equal(flow.run.evidence.length, 0);
});

test("stopping cancels the check", async t => {
  const { flow, make, commit, world } = await setup(t);
  const host = make();
  await flow.agent(host);
  await flow.agent(host, cwd => commit(cwd, "feature"));
  world.jobs.set("job-slow", null);
  const controller = new AbortController();
  const waiting = host.actions["ci.qualify"].run(flow.input(), { signal: controller.signal, jobId: "job-slow", saveJobId: async () => {} });
  controller.abort();
  assert.equal((await waiting).type, "lost");
  assert.deepEqual(world.cancelled, ["job-slow"]);
});

test("a check that was submitted as the run was stopped is cancelled, although its job could no longer be saved", async t => {
  const { flow, make, commit, world } = await setup(t);
  const host = make();
  await flow.agent(host);
  await flow.agent(host, cwd => commit(cwd, "feature"));
  const controller = new AbortController();
  const saveJobId = async () => { controller.abort(); throw new Error("The task was aborted."); };
  assert.equal((await host.actions["ci.qualify"].run(flow.input(), { signal: controller.signal, jobId: undefined, saveJobId })).type, "lost");
  assert.equal(world.cancelled.length, 1);
});

test("a receipt counts only for its commit, repository, checks and a trusted worker", async t => {
  const { flow, make, ready } = await setup(t);
  const change = await ready(make());
  const expected = { repository, commit: change, requiredChecks: ["./scripts/check"], trustedKeys: { w: [keys.publicKeyPem] } };
  assert.equal(receiptProblem(receiptFor(change), expected), undefined);
  const wrong = { commit: { commit: "e".repeat(40) }, repository: { repository: "example/other" }, outcome: { outcome: "failed", stages: [{ command: "./scripts/check", exitCode: 1, ms: 1 }], evidence: "x" }, checks: { stages: [{ command: "./bin/check", exitCode: 0, ms: 1 }] } };
  for (const [name, change_] of Object.entries(wrong)) assert.ok(receiptProblem(receiptFor(change, change_), expected), name);
  assert.ok(receiptProblem(receiptFor(change, {}, stranger), expected), "another key");
  assert.ok(receiptProblem(undefined, expected), "none");
  // The saved evidence is checked again at the merge, whatever the run says about it.
  const forged = make({ trustedKeys: { w: [stranger.publicKeyPem] } });
  assert.match((await flow.action(forged)).denied.join(), /ci\.qualify: its receipt is not valid/);
  assert.match((await flow.action(make({ policy: undefined }))).denied.join(), /No policy/);
});

test("when main has moved, the new commit goes through CI, review and the pull request again", async t => {
  const { flow, make, ready, commit, other, tip, world } = await setup(t);
  const host = make();
  const change = await ready(host);
  const theirs = await commit(other, "theirs"); must(other, "push", "--quiet", "origin", "main");
  const moved = await flow.action(host);
  assert.equal(moved.type, "moved");
  assert.notEqual(moved.revision, change);
  assert.equal(await tip(), theirs);
  assert.equal(flow.at, "qualify");
  await flow.action(host);
  await flow.agent(host);
  await flow.agent(host, () => { world.request = { ...world.request, head: moved.revision }; });
  assert.equal((await flow.action(host)).type, "done");
  assert.equal(await tip(), moved.revision);
});

test("a conflict goes back to the author with the files, and a changed pull request stops the merge", async t => {
  const { flow, make, ready, commit, other, tip, world } = await setup(t);
  const host = make();
  await ready(host);
  const theirs = await commit(other, "feature", "theirs"); must(other, "push", "--quiet", "origin", "main");
  const pushed = { ...world.request, head: theirs };
  const kept = world.request;
  const input = flow.input();
  world.request = pushed;
  assert.match((await host.actions["repo.merge"].run(input, {})).summary, /not the commit that was checked/);
  world.request = { ...kept, open: false };
  assert.equal((await host.actions["repo.merge"].run(input, {})).type, "blocked");
  world.request = kept;
  const conflict = await flow.action(host);
  assert.deepEqual([conflict.type, conflict.cause, flow.at], ["returned", "failed", "code"]);
  assert.match(conflict.summary, /- feature/);
  assert.equal(await tip(), theirs);
});

test("a merge cut off after it landed is found, and one cut off after the update is not repeated", async t => {
  const { flow, make, ready, commit, other, tip, world } = await setup(t);
  const host = make();
  const change = await ready(host);
  const input = flow.input();
  assert.equal(await host.actions["repo.merge"].confirm(input, {}), "not_started");
  await commit(other, "theirs"); must(other, "push", "--quiet", "origin", "main");
  const first = await host.actions["repo.merge"].run(input, {});
  const again = await host.actions["repo.merge"].run(input, {});
  assert.deepEqual(again, first, "the same new commit, not another one");
  must(other, "reset", "--quiet", "--hard", "HEAD~1");
  must(other, "push", "--quiet", "--force", "origin", "main");
  const done = await host.actions["repo.merge"].run(input, {});
  assert.equal(done.type, "done");
  world.request = { ...world.request, open: false };
  assert.deepEqual(await host.actions["repo.merge"].run(input, {}), done);
  assert.deepEqual(await host.actions["repo.merge"].confirm(input, {}), done);
  assert.equal(await tip(), change);
});

test("a stopped run keeps unsaved and unmerged work and says where it is", async t => {
  const { root, checkout, flow, make, commit } = await setup(t);
  const host = make();
  await flow.agent(host);
  let work;
  await flow.agent(host, cwd => { work = cwd; return commit(cwd, "feature"); });
  await writeFile(join(work, "notes"), "x");
  assert.match((await host.release(flow.run)).report, /was kept[\s\S]*notes/);
  assert.ok(existsSync(join(work, "notes")));
  await rm(join(work, "notes"));
  assert.match((await host.release(flow.run)).report, /branch workflow\/key-1 was kept/);
  assert.equal(must(checkout, "rev-parse", "workflow/key-1"), flow.run.artifacts.change.revision);
  assert.ok(!existsSync(join(root, "runs/key-1/work")));
});

test("GitHub's answer about a pull request is read as it is", async () => {
  const asked = [];
  const reply = (code, value) => githubPullRequests(async args => { asked.push(args); return { code, stdout: JSON.stringify(value), stderr: "no access" }; }, repository)("workflow/x");
  assert.deepEqual(await reply(0, [{ number: 7, url: "u", headRefOid: "abc", state: "OPEN" }]), { number: 7, url: "u", head: "abc", open: true });
  assert.equal((await reply(0, [{ number: 7, url: "u", headRefOid: "abc", state: "MERGED" }])).open, false);
  assert.equal(await reply(0, []), undefined);
  await assert.rejects(reply(1, []), /no access/);
  assert.deepEqual(asked[0].slice(0, 6), ["pr", "list", "--repo", repository, "--head", "workflow/x"]);
});

test("two sessions that both call their run r1 never share a folder or a branch", async t => {
  const { checkout, flow, make, commit } = await setup(t);
  const host = make();
  await flow.agent(host);
  let mine;
  await flow.agent(host, cwd => { mine = cwd; return commit(cwd, "feature"); });
  const other = start({ id: "r1", key: "key-2", target: `${repository}#main`, request: "y", definition: read(), author: chris }).run;
  const { cwd } = await host.prepareAgent({ run: other, assignment: other.current, step: stepOf(other, "tests") });
  assert.notEqual(cwd, mine);
  assert.ok(!existsSync(join(cwd, "feature")));
  await host.release(other);
  assert.ok(existsSync(join(mine, "feature")));
  assert.equal(must(checkout, "rev-parse", "workflow/key-1"), flow.run.artifacts.change.revision);
});

test("the commit that is asked about is the commit that lands, and a merge of two is refused", async t => {
  const { flow, make, ready, commit, tip } = await setup(t);
  const host = make();
  const change = await ready(host);
  const input = flow.input();
  // A second commit artifact that nobody has checked, listed first.
  const run = structuredClone(input.run);
  const { definition } = run.plans.at(-1);
  definition.artifacts = { sneaky: "git.commit", ...definition.artifacts };
  const sneaky = "5".repeat(40);
  run.artifacts = { sneaky: { ...run.artifacts.change, revision: sneaky }, ...run.artifacts };
  const only = uses => ({ ...input, run, step: { ...input.step, uses }, revisions: { sneaky, change, pr: input.revisions.pr } });
  const asked = uses => { const check = host.policy("repo.merge", only(uses)); return missing(check.policy, run, "repo.merge", check.artifact, check.verify); };
  assert.deepEqual(asked(["change", "pr"]), []);
  assert.match(asked(["sneaky"]).join(), new RegExp(`has not checked sneaky ${sneaky}`));
  assert.ok(asked(["change", "sneaky"]).length);
  assert.match((await host.actions["repo.merge"].run(only(["change", "sneaky"]), {})).summary, /exactly one git\.commit/);
  assert.notEqual(await tip(), change);
});

test("a check that another run cancelled is asked for again", async t => {
  const { flow, make, commit, world } = await setup(t);
  const host = make();
  await flow.agent(host);
  await flow.agent(host, cwd => commit(cwd, "feature"));
  const id = `job-${flow.run.current.inputs.change}`;
  world.states = { [id]: "cancelled" };
  const other = await flow.action(host, { jobId: id });
  assert.equal(other.cause, "infrastructure");
  assert.match(other.summary, /cancelled by someone else/);
  assert.equal(flow.run.current.attempt, 2);
  assert.equal((await flow.action(host)).type, "done");

  await flow.agent(host);
  world.states = { [id]: "cancelled" };
  world.submitted.length = 0;
  const fresh = { ...flow.input(), revisions: { change: id.slice(4) }, assignment: { ...flow.run.current, attempt: 1 }, step: stepOf(flow.run, "qualify"), action: "ci.qualify" };
  assert.equal((await host.actions["ci.qualify"].run(fresh, { signal: new AbortController().signal, jobId: undefined, saveJobId: async () => {} })).type, "done");
  assert.deepEqual(world.submitted.map(item => !!item.retry), [false, true]);
});

test("a policy for another target is refused, and a run never moves to another repository", async t => {
  const { checkout, root, flow, make, ready, tip } = await setup(t);
  assert.throws(() => make({ policy: { ...policy, target: "example/app#release" } }), /policy is for example\/app#release/);
  assert.throws(() => make({ base: "release" }), /target is example\/app#release/);
  const host = make();
  const change = await ready(host);
  const input = flow.input();
  const moved = make({ repository: "example/other", policy: undefined });
  const attempts = [() => moved.actions["repo.merge"].run(input, {}), () => moved.actions["repo.merge"].confirm(input, {}), () => moved.prepareAgent({ run: flow.run, assignment: flow.run.current, step: stepOf(flow.run, "code") }),
    () => moved.handOver({ run: flow.run, artifact: "change" }), async () => moved.policy("repo.merge", input)];
  for (const attempt of attempts) await assert.rejects(attempt, /works on example\/app#main, but the settings are now for example\/other#main/);
  assert.match((await moved.release(flow.run)).report, /workflow\/key-1 and its worktree were left as they are, because this run belongs to example\/app#main/);
  assert.notEqual(await tip(), change);
  assert.ok(existsSync(join(root, "runs/key-1/work")));
  assert.equal((await flow.action(host)).type, "done", "with the settings set back, it goes on");
  assert.equal(must(checkout, "rev-parse", "origin/main"), change);
});

test("nothing is merged through a remote that pushes anywhere else", async t => {
  const { checkout, origin, flow, make, ready, tip } = await setup(t);
  const host = make();
  const change = await ready(host);
  const input = flow.input();
  for (const url of ["https://github.com/example/other.git", "git@github.com:example/other.git", "ssh://git@github.com/example/other", "https://git.example.test/example/app.git", "git@mirror:example/app.git", "https://github.com.example.test/example/app"]) {
    must(checkout, "remote", "set-url", "--push", "origin", url);
    const outcome = await host.actions["repo.merge"].run(input, {});
    assert.deepEqual([outcome.type, outcome.summary.includes(url)], ["blocked", true], url);
  }
  must(checkout, "remote", "set-url", "--push", "origin", origin);
  must(checkout, "remote", "set-url", "--push", "--add", "origin", "https://github.com/example/app.git");
  assert.match((await host.actions["repo.merge"].run(input, {})).summary, /pushes to 2 places/);
  assert.notEqual(await tip(), change);
  const space = { repository: checkout, remote: "origin" };
  must(checkout, "config", "--unset-all", "remote.origin.pushurl");
  for (const url of ["https://github.com/example/app.git", "https://user@github.com/Example/app", "git@github.com:example/app.git", "ssh://git@github.com:22/example/app.git", origin]) {
    must(checkout, "remote", "set-url", "origin", url);
    assert.equal(await wrongRemote(git, space, "github.com", repository), undefined, url);
  }
  assert.equal((await flow.action(host)).type, "done");
});

test("a stopped run submits nothing more", async t => {
  const { flow, make, commit, world } = await setup(t);
  await flow.agent(make());
  await flow.agent(make(), cwd => commit(cwd, "feature"));
  const id = `job-${flow.run.current.inputs.change}`;
  for (const abortAt of ["before", "during"]) {
    const controller = new AbortController();
    world.submitted.length = 0;
    world.states = { [id]: "cancelled" };
    if (abortAt === "before") controller.abort();
    const running = make().actions["ci.qualify"].run(flow.input(), { signal: controller.signal, jobId: undefined, saveJobId: async () => {} });
    controller.abort();
    assert.equal((await running).type, "lost");
    assert.equal(world.submitted.length, abortAt === "before" ? 0 : 1);
  }
});
