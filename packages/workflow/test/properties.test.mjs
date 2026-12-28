import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { apply, canonical, DefinitionError, missing, over, planOf, readDefinition, satisfied, start, stepOf } from "../dist/index.js";
import { catalog, chris, coding, planner, policy, read, without } from "./support.mjs";

const freeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const summary = fc.constant("because");
/** Mostly what a step could really report, so runs get far; `fits` picks a cause the step has a target for. */
const outcome = fc.oneof(
  { weight: 14, arbitrary: fc.record({ type: fc.constant("done"), summary, produced: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 5, arbitrary: fc.record({ type: fc.constant("returned"), fits: fc.nat(), summary }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("returned"), cause: fc.constantFrom("changes", "failed", "setup", "dependencies", "timeout", "infrastructure"), summary }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("moved"), artifact: fc.constantFrom("change", "change", "pr"), summary }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constantFrom("blocked", "lost"), summary }) },
);
/** Plans an agent might submit: with steps added, checks dropped or its own reviewer put in. */
const plans = [read(), read(without("review")), read(without("qualify", "review")),
  ...[0, 1, 2, 3, 4, 5, 6].map(at => { const next = structuredClone(coding); next.steps.splice(at, 0, { [`extra-${at}`]: { agent: "coder", produces: "change" } }); return read(next); }),
  (() => { const next = structuredClone(coding); next.steps[3] = { review: { agent: "code-reviewer", uses: "change" } }; return read(next); })(),
  (() => { const next = structuredClone(coding); next.steps[3].review.agent = "lax-reviewer"; return read(next); })()];
const command = fc.oneof(
  { weight: 24, arbitrary: fc.record({ do: fc.constant("settle"), outcome, late: fc.nat({ max: 9 }).map(n => n === 9) }) },
  { weight: 5, arbitrary: fc.record({ do: fc.constant("answer") }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("replan"), plan: fc.constantFrom(...plans) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("stop"), really: fc.nat({ max: 9 }).map(n => n === 9) }) },
);

/** Drives a run and keeps its own record of what really happened, so the rules are not checked against themselves. */
function drive(commands, check) {
  const limits = { sendBacks: 5, retries: 1, replans: 3 };
  let { run, effects } = start({ id: "r", key: "r", request: "x", definition: read(), author: chris, limits });
  let revision = 0, stopped = false;
  const world = { verdicts: [], makers: new Map(), released: 0 };
  const seen = found => {
    assert.ok(found.filter(effect => effect.type === "start").length <= 1);
    if (stopped) assert.ok(found.every(effect => effect.type !== "start"), "started work after a stop");
    world.released += found.filter(effect => effect.type === "release").length;
  };
  seen(effects);
  for (const item of commands) {
    const before = freeze(run);
    let event;
    if (item.do === "settle") {
      const { current } = run;
      const turn = (current?.turn ?? run.turn) - (item.late ? 1 : 0);
      const { produced, fits, ...rest } = item.outcome;
      const step = current && stepOf(run, current.step);
      if (fits !== undefined) { const known = Object.keys(step?.sendBackTo ?? {}); rest.cause = known.length ? known[fits % known.length] : "timeout"; }
      let result = rest;
      if (rest.type === "done" && step?.produces) result = { ...rest, revision: `${step.produces}-${produced === 3 ? "same" : ++revision}` };
      if (rest.type === "moved") result = { ...rest, revision: `${rest.artifact}-${++revision}` };
      event = { type: "settled", turn, outcome: result };
      if (current && turn === current.turn) {
        const by = step.agent ?? step.action;
        if (current.inputs.change && (step.kind === "action" || step.checks === "change") && (rest.type === "done" || rest.type === "returned" && !["timeout", "infrastructure"].includes(rest.cause)))
          world.verdicts.push({ by, change: current.inputs.change, pass: rest.type === "done" });
        if (step.agent && step.produces === "change" && result.revision) world.makers.set(step.agent, true);
      }
    } else if (item.do === "answer") event = { type: "answered", turn: run.paused?.turn ?? 0, by: chris, message: "go on" };
    else if (item.do === "replan") event = { type: "replanned", base: planOf(run).digest, definition: item.plan, by: planner, reason: "found something" };
    else if (item.really) event = { type: "stop" };
    else continue;
    const next = apply(run, event);
    if (next.refused) { assert.equal(next.run, before); assert.deepEqual(next.effects, []); }
    else if (event.type === "stop") stopped = true;
    run = next.run;
    seen(next.effects);
    check(run, world, before, event, next);
  }
}
const property = (check, runs = 200) => fc.assert(fc.property(fc.array(command, { maxLength: 60, size: "max" }), list => drive(list, check)), { numRuns: runs });

test("nothing merges unless CI and the independent reviewer last passed that exact commit", () => property((run, world) => {
  const change = run.artifacts.change?.revision;
  if (!change || missing(policy, run, "repo.merge", "change", () => undefined).length) return;
  for (const by of ["ci.qualify", "code-reviewer"]) assert.equal(world.verdicts.findLast(item => item.by === by && item.change === change)?.pass, true, `${by} on ${change}`);
  assert.ok(!world.makers.has("code-reviewer"));
}, 600));

test("a step always works on the newest revisions, and a finished run has nothing out of date", () => property(run => {
  if (run.current) for (const [name, revision] of Object.entries(run.current.inputs)) assert.equal(run.artifacts[name].revision, revision);
  assert.equal(run.status === "running" || run.status === "stopping", !!run.current);
  assert.equal(run.status === "paused", !!run.paused);
  if (run.status === "finished") assert.ok(planOf(run).definition.steps.every(step => satisfied(run, step)));
}));

test("a late or repeated result changes nothing", () => property((run, _world, before, event, next) => {
  if (event.type === "settled" && event.turn !== before.current?.turn) assert.ok(next.refused);
  if (event.type === "settled" && !next.refused) assert.ok(apply(run, event).refused);
}));

test("evidence is only added and finished steps are never rewritten by a new plan", () => property((run, _world, before, event) => {
  assert.deepEqual(run.evidence.slice(0, before.evidence.length), before.evidence);
  if (event.type === "replanned" && run !== before)
    for (const step of planOf(before).definition.steps) if (satisfied(before, step)) assert.ok(satisfied(run, step), step.name);
}));

test("a run releases what it owns exactly once, when it is over", () => property((run, world) => assert.equal(world.released, over(run) ? 1 : 0)));

test("agents that never agree and keep changing the plan still end up asking a person", () => {
  const move = fc.record({ again: fc.nat({ max: 5 }), produced: fc.nat({ max: 1 }), plan: fc.option(fc.constantFrom(...plans), { freq: 5 }) });
  fc.assert(fc.property(fc.array(move, { minLength: 200, maxLength: 200 }), moves => {
    const limits = { sendBacks: 5, retries: 1, replans: 3 };
    let { run } = start({ id: "r", key: "r", request: "x", definition: read(), author: chris, limits });
    let revision = 0, steps = 0;
    // Each return repeats at most the whole plan, and each step is tried again at most `retries` times.
    const most = (limits.sendBacks + 2) * (coding.steps.length + limits.replans) * (limits.retries + 1);
    for (const { again, produced, plan } of moves) {
      if (run.status !== "running") break;
      assert.ok(++steps <= most, "the run never stops");
      if (plan) run = apply(run, { type: "replanned", base: planOf(run).digest, definition: plan, by: planner, reason: "again" }).run;
      const step = stepOf(run, run.current.step);
      const cause = Object.keys(step.sendBackTo)[0];
      const outcome = step.produces ? { type: "done", summary: "x", revision: produced ? "same" : `c${++revision}` }
        : again === 0 ? { type: "returned", cause: "timeout", summary: "x" }
        : cause && again < 4 ? { type: "returned", cause, summary: "x" }
        : step.action === "repo.merge" ? { type: "moved", artifact: "change", revision: `c${++revision}`, summary: "x" } : { type: "done", summary: "x" };
      run = apply(run, { type: "settled", turn: run.current.turn, outcome }).run;
    }
    assert.notEqual(run.status, "running");
    assert.ok(run.used.sendBacks <= limits.sendBacks + 1 && run.used.replans <= limits.replans);
  }), { numRuns: 200 });
});

test("a plan whose steps all succeed always finishes", () => {
  const names = ["a", "b", "c"];
  // Steps pick among what is already produced, so most plans are valid but for how their artifacts depend on each other.
  const step = fc.record({ picks: fc.array(fc.nat(), { maxLength: 2 }), produces: fc.option(fc.constantFrom(...names), { nil: undefined }) });
  let valid = 0;
  fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 6 }), steps => {
    const known = [];
    const uses = steps.map(item => {
      const chosen = [...new Set(item.picks.filter(() => known.length).map(pick => known[pick % known.length]))].filter(name => name !== item.produces);
      if (item.produces && !known.includes(item.produces)) known.push(item.produces);
      return chosen;
    });
    let definition;
    try {
      definition = readDefinition({ description: "x", artifacts: Object.fromEntries(names.map(name => [name, "git.commit"])),
        steps: steps.map((item, index) => ({ [`s${index}`]: { agent: "coder", uses: uses[index], ...(item.produces ? { produces: item.produces } : {}) } })) }, catalog);
    } catch (error) { assert.ok(error instanceof DefinitionError); return; }
    valid++;
    let { run } = start({ id: "r", key: "r", request: "x", definition, author: chris });
    let count = 0;
    while (run.current) {
      assert.ok(++count <= 200, "the plan never finishes");
      run = apply(run, { type: "settled", turn: run.current.turn, outcome: { type: "done", summary: "x", revision: `v${count}` } }).run;
    }
    assert.equal(run.status, "finished");
  }), { numRuns: 3000 });
  assert.ok(valid > 1000, `only ${valid} valid plans`);
});

test("a saved run continues as the same run", () => property((run, _world, before, event, next) => {
  assert.equal(canonical(apply(JSON.parse(JSON.stringify(before)), event).run), canonical(next.run));
}, 200));

test("any input is either a valid definition or a clear refusal", () => {
  const value = fc.letrec(tie => ({
    node: fc.oneof({ maxDepth: 5 }, fc.constantFrom("change", "git.commit", "coder", "constructor", "__proto__", "1h", "code"), fc.jsonValue(), fc.array(tie("node"), { maxLength: 3 }),
      fc.dictionary(fc.constantFrom("description", "artifacts", "steps", "agent", "action", "wait", "uses", "checks", "produces", "sendBackTo", "maxRounds", "timeout", "with", "constructor", "code"), tie("node"), { maxKeys: 4 })),
  })).node;
  fc.assert(fc.property(value, input => {
    try { readDefinition(input, catalog); } catch (error) { assert.ok(error instanceof DefinitionError, String(error)); }
  }), { numRuns: 2000 });
  for (const step of [{ agent: "coder", script: "rm -rf /" }, { agent: "nobody" }, { action: "shell.run" }, { agent: "coder", action: "repo.merge" }, { agent: "coder", sendBackTo: "later" }])
    assert.throws(() => read({ ...coding, steps: [{ code: step }] }), DefinitionError);
});
