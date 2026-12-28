import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, brief, DefinitionError, digest, missing, planOf, readDefinition, start } from "../dist/index.js";
import { workflows } from "../dist/workflows.js";
import { catalog, chris, coding, planner, policy, read, without } from "./support.mjs";

const begin = (definition = read(), limits) => start({ id: "r1", key: "r1", request: "Add a seat limit", definition, author: chris, limits }).run;
/** Settle the current step and return the new run. */
const settle = (run, outcome) => {
  const next = apply(run, { type: "settled", turn: run.current.turn, outcome });
  assert.equal(next.refused, undefined);
  return next.run;
};
const done = (run, revision) => settle(run, { type: "done", summary: `${run.current.step} ok`, ...(revision ? { revision } : {}) });
const at = run => run.current?.step;
const allowed = run => missing(policy, run, "repo.merge", "change", () => undefined);

test("a change is merged only after CI and review have passed that exact commit", () => {
  let run = done(done(begin(), "t1"), "c1");
  run = settle(run, { type: "returned", cause: "failed", summary: "seat.test.js failed" });
  assert.equal(at(run), "code");
  assert.match(run.current.feedback, /seat\.test\.js failed/);
  run = done(run, "c2");
  assert.deepEqual(run.current.inputs, { change: "c2" });
  run = done(run);
  assert.match(allowed(run)[0], /code-reviewer has not checked change c2/);
  run = settle(run, { type: "returned", cause: "changes", summary: "The limit is off by one" });
  run = done(done(run, "c3"));
  assert.match(allowed(run)[0], /code-reviewer has not checked change c3/);
  run = done(done(run), "pr1@c3");
  assert.equal(at(run), "merge");
  assert.deepEqual(run.current.inputs, { change: "c3", pr: "pr1@c3" });
  assert.deepEqual(allowed(run), []);
  assert.equal(done(run).status, "finished");
});

test("bringing the branch up to date makes CI, review and the pull request run again", () => {
  let run = done(done(done(done(done(begin(), "t1"), "c1")), undefined), "pr1@c1");
  run = settle(run, { type: "moved", artifact: "change", revision: "c2", summary: "main moved" });
  assert.equal(at(run), "qualify");
  assert.equal(allowed(run).length, 2);
  run = done(run); assert.equal(at(run), "review");
  run = done(run); assert.equal(at(run), "open");
});

test("each cause goes where it can be fixed", () => {
  const qualifying = done(done(begin(), "t1"), "c1");
  assert.equal(at(settle(qualifying, { type: "returned", cause: "setup", summary: "No ./scripts/check" })), "tests");
  assert.equal(at(settle(qualifying, { type: "returned", cause: "dependencies", summary: "2 high" })), "code");
  let run = qualifying;
  for (const attempt of [2, 3]) {
    run = settle(run, { type: "returned", cause: "timeout", summary: "30 minutes passed" });
    assert.deepEqual([at(run), run.current.attempt, run.current.inputs.change], ["qualify", attempt, "c1"]);
  }
  run = settle(run, { type: "returned", cause: "timeout", summary: "30 minutes passed" });
  assert.deepEqual([run.status, run.paused.cause], ["paused", "timeout"]);
  assert.equal(run.evidence.length, 0, "a timeout is no verdict on the work");
});

test("a person's answer continues the work and only a person can give it", () => {
  let run = settle(begin(), { type: "blocked", summary: "Which repository?" });
  const answer = { type: "answered", turn: run.paused.turn, message: "example/app" };
  assert.match(apply(run, { ...answer, by: planner }).refused, /Only a person/);
  assert.match(apply(run, { ...answer, turn: 99, by: chris }).refused, /not waiting/);
  run = apply(run, { ...answer, by: chris }).run;
  assert.deepEqual([at(run), run.status], ["tests", "running"]);
  assert.match(brief(run, run.current), /example\/app/);
});

test("a plan without CI or with its own reviewer runs, and is refused at the merge", () => {
  let run = done(done(done(begin(read(without("qualify", "review"))), "t1"), "c1"), "pr1");
  assert.equal(at(run), "merge");
  assert.equal(allowed(run).length, 2);
  const lax = structuredClone(coding);
  lax.steps[3].review.agent = "lax-reviewer";
  run = done(done(done(done(begin(read(lax)), "t1"), "c1")));
  assert.match(allowed(run).join(), /code-reviewer has not checked/);
});

test("a reviewer who worked on the change is not independent, and a bad receipt does not count", () => {
  const own = structuredClone(coding);
  own.steps[1].code.agent = "code-reviewer";
  assert.match(allowed(done(done(done(done(begin(read(own)), "t1"), "c1")))).join(), /not independent/);
  const run = done(done(done(done(begin(), "t1"), "c1")));
  assert.deepEqual(missing(policy, run, "repo.merge", "change", () => "bad signature"), ["ci.qualify: bad signature"]);
  assert.equal(missing(undefined, run, "repo.merge", "change", () => undefined).length, 1);
});

test("a new plan keeps finished work, waits for the step at work and makes the affected checks run again", () => {
  let run = done(done(done(begin(), "t1"), "c1"));
  const next = structuredClone(coding);
  next.steps.splice(2, 0, { docs: { agent: "coder", produces: "change" } });
  const event = { type: "replanned", base: planOf(run).digest, definition: read(next), by: planner, reason: "The docs need the same change" };
  run = apply(run, event).run;
  assert.equal(at(run), "review");
  assert.equal(run.plans.length, 1);
  assert.match(apply(run, event).refused, /already waiting/);
  run = done(run);
  assert.equal(at(run), "docs");
  run = done(run, "c2");
  assert.equal(at(run), "qualify");
  assert.equal(allowed(run).length, 2);
  assert.match(apply(run, event).refused, /plan has changed since/);
});

test("a new plan cannot rewrite finished work or get past a limit", () => {
  let run = done(done(begin(), "t1"), "c1");
  const base = planOf(run).digest;
  const propose = (steps, on = run) => apply(on, { type: "replanned", base, definition: read({ ...coding, steps }), by: planner, reason: "x" }).refused;
  const altered = structuredClone(coding.steps);
  altered[1].code.task = "Something else";
  assert.match(propose(altered), /code has finished/);
  for (let round = 0; round < 2; round++) run = done(settle(run, { type: "returned", cause: "failed", summary: "no" }), `c${round + 2}`);
  run = settle(run, { type: "returned", cause: "failed", summary: "still no" });
  assert.deepEqual([run.status, run.paused.cause, run.paused.target], ["paused", "limit", "code"]);
  assert.match(propose(coding.steps), /reached its limit/);
  run = apply(run, { type: "answered", turn: run.paused.turn, by: chris, message: "Use an integer" }).run;
  assert.equal(at(run), "code");
  assert.match(run.current.feedback, /still no[\s\S]*Use an integer/);
});

test("feedback survives a step added in front of the one it is for", () => {
  let run = done(done(begin(), "t1"), "c1");
  const next = structuredClone(coding);
  next.steps.unshift({ plan: { agent: "test-lead" } });
  run = apply(run, { type: "replanned", base: planOf(run).digest, definition: read(next), by: planner, reason: "Plan first" }).run;
  run = settle(run, { type: "returned", cause: "failed", summary: "broken" });
  assert.equal(at(run), "plan");
  run = done(run);
  assert.equal(at(run), "code");
  assert.match(run.current.feedback, /broken/);
});

test("stopping waits for the step, keeps what it did and starts nothing else", () => {
  const working = done(done(done(done(done(begin(), "t1"), "c1"))), "pr1");
  const stopping = apply(working, { type: "stop" });
  assert.deepEqual(stopping.effects, [{ type: "cancel", turn: working.current.turn }]);
  const over = apply(stopping.run, { type: "settled", turn: working.current.turn, outcome: { type: "done", summary: "Merged c1" } });
  assert.equal(over.run.status, "stopped");
  assert.equal(over.run.results.merge.summary, "Merged c1");
  assert.deepEqual(over.effects.map(effect => effect.type), ["post", "release"]);
  const paused = settle(begin(), { type: "blocked", summary: "?" });
  assert.deepEqual(apply(paused, { type: "stop" }).effects.map(effect => effect.type), ["post", "release"]);
});

test("a producer without a revision hands over nothing", () => {
  const run = settle(begin(), { type: "done", summary: "All good" });
  assert.deepEqual([run.status, run.paused.cause], ["paused", "lost"]);
});

test("equal plans have one digest", () => {
  const { steps, ...rest } = coding;
  assert.equal(digest(read()), digest(read({ steps, ...rest })));
});

test("a target that keeps moving, or a plan with new step names, does not escape the run's own limit", () => {
  let run = done(done(done(done(done(begin(read(), { sendBacks: 2 }), "t1"), "c1"))), "pr1");
  for (let n = 2; run.status === "running" && n < 20; n++) {
    run = settle(run, { type: "moved", artifact: "change", revision: `c${n}`, summary: "main moved" });
    if (run.status === "running") run = done(done(done(run)), `pr${n}`);
  }
  assert.deepEqual([run.status, run.paused.cause, run.artifacts.change.revision], ["paused", "limit", "c4"]);

  run = done(done(begin(read(), { sendBacks: 2 }), "t1"), "c1");
  for (let n = 0; n < 2; n++) {
    run = settle(run, { type: "returned", cause: "failed", summary: "no" });
    const renamed = JSON.parse(JSON.stringify(coding.steps).replaceAll("qualify", `qualify-${n}`).replaceAll("ci.qualify-" + n, "ci.qualify"));
    run = apply(run, { type: "replanned", base: planOf(run).digest, definition: read({ ...coding, steps: renamed }), by: planner, reason: "try again" }).run;
    run = done(run, `c${n + 2}`);
  }
  run = settle(run, { type: "returned", cause: "failed", summary: "no" });
  assert.deepEqual([run.status, run.paused.cause], ["paused", "limit"]);
});

test("only a step that checks the artifact gives a verdict on it, whoever does the step", () => {
  const summary = structuredClone(coding);
  summary.steps[3] = { review: { agent: "code-reviewer", uses: "change", task: "Summarize the change" } };
  const run = done(done(done(done(begin(read(summary)), "t1"), "c1")));
  assert.match(allowed(run).join(), /code-reviewer has not checked change c1/);
  const other = structuredClone(coding);
  other.steps.splice(3, 2, { open: { agent: "pr-maker", uses: "change", produces: "pr" } }, { review: { agent: "code-reviewer", uses: "change", checks: "pr" } });
  assert.match(allowed(done(done(done(done(done(begin(read(other)), "t1"), "c1")), "pr1"))).join(), /has not checked change c1/);
});

test("artifacts made from each other are refused, because each would make the other out of date", () => {
  const make = steps => read({ description: "x", artifacts: { a: "git.commit", b: "git.commit", c: "git.commit" }, steps });
  const seed = { seed: { agent: "coder", produces: "a" } };
  const made = (name, from, produces) => ({ [name]: { agent: "coder", uses: from, produces } });
  assert.throws(() => make([seed, made("one", "a", "b"), made("two", "b", "a")]), DefinitionError);
  assert.throws(() => make([seed, made("one", "a", "b"), made("two", "b", "c"), made("three", "c", "a")]), DefinitionError);
  make([seed, made("one", "a", "b"), made("two", ["a", "b"], "c")]);
});

/** Every artifact is made twice, the second time late, which puts all layers after it out of date again: 40 layers take 860 steps. */
const layered = layers => {
  const name = n => `a${n}`;
  const steps = [];
  for (const round of ["first", "again"]) for (let n = 0; n < layers; n++) steps.push({ [`${round}-${n}`]: { agent: "coder", produces: name(n), ...(n ? { uses: name(n - 1) } : {}) } });
  return { description: "x", artifacts: Object.fromEntries(Array.from({ length: layers }, (_, n) => [name(n), "git.commit"])), steps };
};

test("a plan is checked quickly however its artifacts share sources", () => {
  const artifacts = {}, steps = [];
  for (let n = 0; n < 60; n++) {
    artifacts[`a${n}`] = "git.commit";
    steps.push({ [`s${n}`]: { agent: "coder", produces: `a${n}`, uses: [n - 1, n - 2].filter(at => at >= 0).map(at => `a${at}`) } });
  }
  // 60 layers have about 10^12 paths, so walking each one would not end.
  assert.equal(read({ description: "x", artifacts, steps }).steps.length, 60);
});

test("a plan that keeps putting its own steps out of date asks a person", () => {
  let run = begin(read(layered(40))), count = 0;
  while (run.current && count < 5000) run = done(run, `v${++count}`);
  assert.deepEqual([run.status, run.paused?.cause], ["paused", "limit"]);
  assert.equal(count, run.limits.starts);
  const { step } = run.paused;
  run = apply(run, { type: "answered", turn: run.paused.turn, by: chris, message: "go on" }).run;
  assert.equal(at(run), step);
  let small = begin(read(layered(3)));
  while (small.current) small = done(small, `v${++count}`);
  assert.equal(small.status, "finished");
});

test("an answer at the start limit adds to what a step was already going to hear", () => {
  let run = done(done(begin(read(), { starts: 3 }), "t1"), "c1");
  run = settle(run, { type: "returned", cause: "failed", summary: "seat.test.js failed" });
  assert.deepEqual([run.status, run.paused.cause, run.paused.step], ["paused", "limit", "code"]);
  run = apply(run, { type: "answered", turn: run.paused.turn, by: chris, message: "go on" }).run;
  assert.deepEqual([at(run), run.current.continues], ["code", true]);
  assert.match(brief(run, run.current), /seat\.test\.js failed[\s\S]*go on/);
});

test("a step that has never started gets its whole assignment, whatever it must also hear", () => {
  let run = done(done(done(begin(read(), { starts: 3 }), "t1"), "c1"));
  assert.deepEqual([run.status, run.paused.step], ["paused", "review"]);
  run = apply(run, { type: "answered", turn: run.paused.turn, by: chris, message: "Look at the limits first" }).run;
  assert.deepEqual([at(run), run.current.continues], ["review", undefined]);
  for (const part of [/doing the review step/, /Add a seat limit/, /change: c1/, /Look at the limits first/, /changes with every finding/]) assert.match(brief(run, run.current), part);
});

test("a step goes on in its own conversation only with the same settings and revisions, and always gets its whole assignment", () => {
  const blocked = settle(done(done(done(begin(), "t1"), "c1")), { type: "blocked", summary: "Which limit?" });
  const answer = run => apply(run, { type: "answered", turn: run.paused.turn, by: chris, message: "Four seats" }).run;
  assert.equal(answer(blocked).current.continues, true);

  assert.match(brief(answer(blocked), answer(blocked).current), /continuing the review step[\s\S]*Add a seat limit[\s\S]*change: c1[\s\S]*Four seats/);
  const more = structuredClone(coding);
  more.steps.splice(3, 0, { risks: { agent: "test-lead" } });
  const added = settle(apply(blocked, { type: "replanned", base: planOf(blocked).digest, definition: read(more), by: planner, reason: "List the risks first" }).run, { type: "done", summary: "Two people can book at once" });
  assert.match(brief(added, added.current), /Two people can book at once/);

  const other = structuredClone(coding);
  other.steps[3].review.agent = "lax-reviewer";
  const replaced = apply(blocked, { type: "replanned", base: planOf(blocked).digest, definition: read(other), by: planner, reason: "Another reviewer" }).run;
  assert.deepEqual([at(replaced), replaced.current.continues], ["review", undefined]);
  for (const part of [/doing the review step/, /Add a seat limit/, /change: c1/, /Another reviewer/]) assert.match(brief(replaced, replaced.current), part);

  let run = done(done(settle(done(done(done(begin(read(), { starts: 6 }), "t1"), "c1")), { type: "returned", cause: "changes", summary: "off by one" }), "c2"));
  assert.deepEqual([run.status, run.paused.step], ["paused", "review"]);
  run = answer(run);
  assert.equal(run.current.continues, undefined, "it looked at another commit before");
  assert.match(brief(run, run.current), /change: c2/);
});

test("a merge that lands while a run is stopping is reported as landed", () => {
  const working = done(done(done(done(done(begin(), "t1"), "c1"))), "pr1");
  const { run } = apply(working, { type: "stop" });
  const [post] = apply(run, { type: "settled", turn: working.current.turn, outcome: { type: "done", summary: "Merged c1 into main." } }).effects;
  assert.equal(post.kind, "stopped");
  assert.match(post.text, /merge.*Merged c1 into main\..*No further steps/);
});

test("a bundled host gets the same workflow as one that reads the file", () => assert.deepEqual(workflows.coding, coding));

test("a plan that needs a repository is refused by a host without one, whoever wrote it", () => {
  const { workspaces, ...none } = catalog;
  assert.ok(workspaces);
  assert.throws(() => readDefinition(coding, none), /no git workspace/);
  assert.throws(() => readDefinition({ description: "x", workspace: "git", steps: [{ look: { agent: "coder" } }] }, none), /no git workspace/);
});

test("a plan that works on commits without a workspace is refused before anything runs", () => {
  const strict = { ...catalog, needWorkspace: new Set(["git.commit", "github.pull-request", "ci.qualify", "repo.merge"]) };
  const { workspace, ...loose } = coding;
  assert.ok(workspace);
  assert.throws(() => readDefinition(loose, strict), /git\.commit needs a workspace/);
  readDefinition(coding, strict);
  readDefinition({ description: "x", steps: [{ look: { agent: "coder" } }] }, strict);
});
