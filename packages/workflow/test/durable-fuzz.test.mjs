import assert from "node:assert/strict";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

function copySqliteSync(from, to) {
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
    else if (existsSync(to + suffix)) rmSync(to + suffix, { force: true });
  }
}
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import * as durable from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflows } from "../dist/durable.js";
import { over, planOf } from "../dist/index.js";
import { catalog, policy } from "./support.mjs";

const ctx = BACKGROUND_CONTEXT;
const modelRef = { provider: "faux", modelId: "faux-1" };
const PersonMsg = durable.defineEntry("fuzz.person");
const PostEntry = durable.defineEntry("fuzz.post");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).filter(p => p.type === "text").map(p => p.text).join("\n");
}

function makeResponse(reply) {
  if (typeof reply === "string") return fauxAssistantMessage(reply);
  if (Array.isArray(reply) && Array.isArray(reply[0])) {
    return fauxAssistantMessage(reply.map(c => fauxToolCall(...c)), { stopReason: "toolUse" });
  }
  return fauxAssistantMessage(fauxToolCall(...reply), { stopReason: "toolUse" });
}

const baseDef = {
  description: "Fuzz workflow",
  artifacts: { change: "git.commit" },
  steps: [
    { code: { agent: "coder", produces: "change" } },
    { qualify: { action: "ci.qualify", uses: "change", sendBackTo: { failed: "code" }, maxRounds: 2 } },
    { review: { agent: "code-reviewer", checks: "change", sendBackTo: "code", maxRounds: 2 } },
    { hold: { wait: "time", timeout: "10m" } },
    { merge: { action: "repo.merge", uses: "change" } },
  ],
};

async function runSeed(seed, stats, state) {
  const rng = mulberry32(seed);
  const chance = p => rng() < p;
  const trace = state.trace;
  const log = msg => { trace.push(msg); const k = msg.split(/[:@]/)[0]; if (stats) stats[k] = (stats[k] ?? 0) + 1; };
  const pause = () => new Promise(r => setImmediate(r));

  const dir = await realpath(await mkdtemp(join(tmpdir(), `dispatch-wf-fuzz-${seed}-`)));
  const dbPath = join(dir, "session.sqlite");
  let clock = 5_000_000;
  let current = null;

  // Bounded fault budgets so every sequence eventually settles rather than looping on infinite faults.
  const budgets = {
    prepareAgent: chance(0.35) ? 1 : 0,
    readyAgent: chance(0.35) ? 1 : 0,
    configureAgent: chance(0.30) ? 1 : 0,
    handOverThrow: chance(0.30) ? 1 : 0,
    handOverProblem: chance(0.35) ? 1 : 0,
    policy: chance(0.30) ? 1 : 0,
    waitCheck: chance(0.35) ? 1 : 0,
    postThrow: chance(0.45) ? 1 : 0,
    actionRunThrow: chance(0.35) ? 1 : 0,
    actionConfirmThrow: chance(0.30) ? 1 : 0,
    releaseThrow: chance(0.15) ? Infinity : chance(0.4) ? (chance(0.5) ? 2 : 1) : 0,
    reopen: chance(0.60) ? 1 : 0,
    snapshotCrash: chance(0.65) ? 1 + Math.floor(rng() * 3) : 0,
    restartLimitCrash: chance(0.5) ? 2 : 0,
    nativeAbortRun: chance(0.35) ? 1 : 0,
    abortStep: chance(0.4) ? 1 + Math.floor(rng() * 2) : 0,
    outside: chance(0.4) ? 2 : 0,
    nativeAbortConv: chance(0.30) ? 1 : 0,
    killAction: chance(0.35) ? 1 : 0,
    killRun: chance(0.30) ? 1 : 0,
    replan: chance(0.40) ? 1 : 0,
    liveMsg: chance(0.5) ? 1 + Math.floor(rng() * 2) : 0,
    stop: chance(0.40) ? 1 : 0,
    answer: 3,
  };

  let revSeq = 0;
  let waitReady = false;
  let landedActions = new Map();
  let stoppedPostedBeforeRelease = false;
  let releaseCalledAfterCleaned = false;
  /** Turns whose external job id was saved, so every later look at that turn must see it. */
  let savedJobs = new Set();
  let jobForgotten = false;
  const faults = [];
  let crash = null;
  let snapshotStarted = false;
  state.describe = async () => {
    const saved = (await current.harness.snapshot(current.workflows.doc, ctx))?.runs?.r1;
    const { tasks, submissions } = await current.harness.inspect(ctx);
    return JSON.stringify({ submissions, budgets, crash: !!crash, wake: current.harness.wake(), clock, status: saved?.run.status, paused: saved?.run.paused, current: saved?.run.current?.step, activeStep: saved?.activeStep, inbox: saved?.inbox.map(item => item.event.type),
      commands: saved?.commands, pending: saved?.pendingEffects.map(item => item.effect.type), hookError: saved?.hookError, released: saved?.released, taskId: saved?.taskId, wakeTarget: saved?.wakeTarget, wakeSeq: saved?.wakeSeq,
      tasks: tasks.map(({ record, state: at }) => ({ id: record.id, kind: record.kind, owner: record.owner, conversation: record.conversationId, abort: record.abortRequested, state: record.state, at })) }, null, 1);
  };
  const snapPath = join(dir, "crash-snap.sqlite");

  const helperTool = durable.defineTool({
    name: "noop",
    description: "No-op tool for batching",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() { return { output: [{ type: "text", text: "ok" }] }; },
  });
  const helperExt = durable.defineExtension({ name: "fuzz.helper", tools: [helperTool] });

  async function openHarness(restartLimit = 10) {
    const crashAfter = budgets.snapshotCrash > 0 ? 1 + Math.floor(rng() * (chance(0.3) ? 8 : 90)) : 0;
    crash = null;
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    const answer = async (context) => {
      faux.appendResponses([answer]);
      const system = JSON.stringify(context.messages.filter(m => m.role === "system"));
      const role = /ROLE:([a-z0-9-]+)/.exec(system)?.[1] ?? "coordinator";
      const last = context.messages.filter(m => m.role !== "system").at(-1);
      const tool = last?.role === "toolResult" ? last.toolName : undefined;
      const isError = last?.role === "toolResult" ? Boolean(last.isError) : false;

      if (role === "coordinator") {
        if (tool) return makeResponse("ok");
        const content = textOf(last);
        if (content.startsWith("START")) return makeResponse(["start_workflow", { definition: baseDef, request: `Fuzz ${seed}` }]);
        if (content.startsWith("MSG:")) return makeResponse(["message_workflow", { run: "r1", message: content.slice(4) }]);
        if (content.startsWith("ANSWER:")) return makeResponse(["message_workflow", { run: "r1", message: `Agent note for ${content.slice(7)}` }]);
        if (content.startsWith("REPLAN:")) {
          const base = content.slice(7);
          const nextDef = structuredClone(baseDef);
          nextDef.steps.splice(1, 0, { docs: { agent: "coder", produces: "change" } });
          return makeResponse(["change_plan", { run: "r1", base, definition: nextDef, reason: "Add docs" }]);
        }
        return makeResponse("ok");
      }

      // Agent step decisions. Some take a while, so that messages and aborts reach them at work.
      for (let wait = chance(0.5) ? Math.floor(rng() * 40) : 0; wait > 0; wait--) await pause();
      const stepText = textOf(last);
      const noteMatch = /Agent's note:\nAgent note for (fuzz-words-\d+)/.exec(stepText);
      if (noteMatch) {
        assert.match(stepText, new RegExp(`Person's message:\\nANSWER:${noteMatch[1]}\\n\\nAgent's note:\\nAgent note for ${noteMatch[1]}`));
      }
      if (isError && stepText.includes("Cannot hand over")) {
        return makeResponse(["finish_step", { result: "done", summary: `${role} fixed handover` }]);
      }
      if (isError && textOf(last).includes("message is waiting")) {
        return makeResponse(["finish_step", { result: "done", summary: `${role} read message` }]);
      }
      const r = rng();
      if (role === "code-reviewer" && r < 0.35) {
        return makeResponse(["finish_step", { result: "changes", summary: "Reviewer wants a fix" }]);
      }
      if (r < 0.12) {
        return makeResponse(["finish_step", { result: "blocked", summary: `${role} needs input` }]);
      }
      if (r < 0.22) {
        return makeResponse("Forgot to call finish_step.");
      }
      if (r < 0.35) {
        return makeResponse([["noop", {}], ["finish_step", { result: "done", summary: `${role} batched done` }]]);
      }
      return makeResponse(["finish_step", { result: "done", summary: `${role} done` }]);
    };
    faux.setResponses([answer]);
    const models = createModels();
    models.setProvider(faux.provider);

    const workflows = createWorkflows(durable, {
      namespace: "fuzz",
      catalog,
      limits: { sendBacks: 4, retries: 1, replans: 2 },
      async prepareAgent() {
        if (chance(0.4)) await pause();
        if (budgets.prepareAgent > 0 && chance(0.5)) {
          budgets.prepareAgent--;
          log("throw_prepareAgent");
          throw new Error("fuzz:prepareAgent");
        }
        return { cwd: "/ws/fuzz" };
      },
      async readyAgent({ cwd }) {
        if (cwd !== "/ws/fuzz") faults.push(`readyAgent got the folder ${cwd}`);
        if (chance(0.4)) await pause();
        if (budgets.readyAgent > 0 && chance(0.5)) {
          budgets.readyAgent--;
          log("throw_readyAgent");
          throw new Error("fuzz:readyAgent");
        }
      },
      async configureAgent(input) {
        if (budgets.configureAgent > 0 && chance(0.5)) {
          budgets.configureAgent--;
          log("throw_configureAgent");
          throw new Error("fuzz:configureAgent");
        }
        await durable.configure(input.tx, input.conversationId, {
          model: modelRef,
          instructions: `ROLE:${input.role}`,
          extensions: [input.stepExtension, helperExt],
          ...(input.cwd ? { cwd: input.cwd } : {}),
        });
      },
      async handOver() {
        if (chance(0.4)) await pause();
        if (budgets.handOverThrow > 0 && chance(0.5)) {
          budgets.handOverThrow--;
          log("throw_handOver");
          throw new Error("fuzz:handOver");
        }
        if (budgets.handOverProblem > 0 && chance(0.5)) {
          budgets.handOverProblem--;
          log("problem_handOver");
          return { problem: "dirty worktree" };
        }
        return { revision: `c${++revSeq}` };
      },
      policy(action) {
        if (budgets.policy > 0 && chance(0.4)) {
          budgets.policy--;
          log("throw_policy");
          throw new Error("fuzz:policy");
        }
        if (action !== "repo.merge") return null;
        return {
          policy,
          artifact: "change",
          verify: (ev, rev) => (ev.data?.sig === `valid:${rev}` ? undefined : "invalid sig"),
        };
      },
      actions: {
        "ci.qualify": {
          async run(_input, actx) {
            await actx.saveJobId(`ci-${actx.turn}`);
            savedJobs.add(actx.turn);
            if (chance(0.6)) await pause();
            if (actx.signal.aborted) throw new Error("aborted");
            if (budgets.actionRunThrow > 0 && chance(0.4)) {
              budgets.actionRunThrow--;
              log(`throw_ci_run@${actx.turn}`);
              throw new Error("fuzz:ci.run");
            }
            const rev = actx.revisions.change;
            const r = rng();
            if (r < 0.25) return { type: "returned", cause: "failed", summary: `CI failed ${rev}` };
            if (r < 0.40) return { type: "returned", cause: "timeout", summary: `CI timeout ${rev}` };
            const summary = `CI green ${rev}`;
            landedActions.set(`qualify:${actx.turn}:${rev}`, { step: "qualify", turn: actx.turn, rev, summary });
            log(`landed_ci@${actx.turn}:${rev}`);
            if (chance(0.5)) await pause();
            return { type: "done", summary, data: { sig: `valid:${rev}` } };
          },
          async confirm(_input, actx) {
            if (!actx.jobId) {
              if (savedJobs.has(actx.turn)) jobForgotten = true;
              await actx.saveJobId(`ci-confirmed-${actx.turn}`);
              savedJobs.add(actx.turn);
            }
            if (budgets.actionConfirmThrow > 0 && chance(0.4)) {
              budgets.actionConfirmThrow--;
              log(`throw_ci_confirm@${actx.turn}`);
              throw new Error("fuzz:ci.confirm");
            }
            const rev = actx.revisions.change;
            const hit = landedActions.get(`qualify:${actx.turn}:${rev}`);
            if (hit) return { type: "done", summary: hit.summary, data: { sig: `valid:${rev}` } };
            return "not_started";
          },
        },
        "repo.merge": {
          async run(_input, actx) {
            await actx.saveJobId(`merge-${actx.turn}`);
            savedJobs.add(actx.turn);
            if (chance(0.5)) await pause();
            if (actx.signal.aborted) throw new Error("aborted");
            const rev = actx.revisions.change;
            if (chance(0.25)) return { type: "moved", artifact: "change", revision: `c${++revSeq}`, summary: "main moved" };
            // Simulate merge landing externally BEFORE potential yield/throw/abort/death!
            const summary = `Merged ${rev}`;
            landedActions.set(`merge:${actx.turn}:${rev}`, { step: "merge", turn: actx.turn, rev, summary });
            log(`landed_merge@${actx.turn}:${rev}`);
            if (chance(0.6)) await pause();
            if (budgets.actionRunThrow > 0 && chance(0.5)) {
              budgets.actionRunThrow--;
              log(`throw_merge_run@${actx.turn}`);
              throw new Error("fuzz:merge.run");
            }
            return { type: "done", summary };
          },
          async confirm(_input, actx) {
            if (budgets.actionConfirmThrow > 0 && chance(0.4)) {
              budgets.actionConfirmThrow--;
              log(`throw_merge_confirm@${actx.turn}`);
              throw new Error("fuzz:merge.confirm");
            }
            const rev = actx.revisions.change;
            const hit = landedActions.get(`merge:${actx.turn}:${rev}`);
            if (hit) return { type: "done", summary: hit.summary };
            return "not_started";
          },
        },
      },
      waits: {
        time: {
          async check(_input, wctx) {
            if (chance(0.5)) await pause();
            if (budgets.waitCheck > 0 && chance(0.4)) {
              budgets.waitCheck--;
              log(`throw_wait_check@${wctx.turn}`);
              throw new Error("fuzz:wait.check");
            }
            if (waitReady || chance(0.4)) return { type: "done", summary: "Wait satisfied" };
            return { type: "pending", pollAfterMs: 60_000 };
          },
        },
      },
      async post(run, effect, pctx) {
        await pctx.tx.scanEntries({ conversationId: pctx.conversationId, order: "descending" }, 5);
        if (effect.kind === "stopped") {
          const savedNow = (await pctx.tx.doc(workflows.doc)).runs[run.id];
          if (savedNow?.released?.cleaned !== true && savedNow?.released?.done !== true) {
            stoppedPostedBeforeRelease = true;
          }
        }
        const entry = await pctx.tx.appendEntry(PostEntry, pctx.conversationId, {
          data: { runId: run.id, kind: effect.kind, text: effect.text, key: pctx.key },
        });
        if (budgets.postThrow > 0 && chance(0.35)) {
          budgets.postThrow--;
          log(`throw_post:${pctx.key}`);
          throw new Error("fuzz:post-after-write");
        }
        return entry.id;
      },
      async release(run) {
        const snapNow = (await current.harness.snapshot(workflows.doc, ctx))?.runs?.[run.id];
        if (snapNow?.released?.cleaned === true || snapNow?.released?.done === true) {
          releaseCalledAfterCleaned = true;
        }
        if (chance(0.4)) await pause();
        if (budgets.releaseThrow > 0) {
          budgets.releaseThrow--;
          log(`throw_release:${run.status}`);
          throw new Error("fuzz:release");
        }
        return { report: `Released ${run.id}` };
      },
      async verifyPerson({ tx, conversationId, pausedAt }) {
        const { items } = await tx.scanEntries({ conversationId, minEntryId: (pausedAt?.entryId ?? 0) + 1, order: "descending" }, 10);
        for (const e of items) if (PersonMsg.is(e) && e.data?.actor === "person") {
          return { by: { kind: "person", id: e.data.id }, words: textOf(e.model?.[0]), entryId: e.id };
        }
        return undefined;
      },
    });

    const registry = durable.createRegistry();
    registry.install(workflows.extension);
    registry.install(workflows.stepExtension);
    registry.install(helperExt);

    const storage = await openNodeSqliteStorage(dbPath);
    const harness = await durable.Harness.open(storage, {
      models,
      registry,
      now: () => clock,
      onWake: () => {},
      // The run and its actions may be ended from outside. They must never end by a throw of their own.
      onReport: report => { if (report.kind === "task_faulted" && report.reason === "threw" && report.task.kind.startsWith("fuzz.workflow-")) faults.push(`${report.task.kind}: ${report.error?.stack ?? report.error}`); },
      // Otherwise a person's message behind a failed run waits for the next message, which this test may never send.
      settings: { extensions: [workflows.extension], restartLimit, afterFailedRun: "continue" },
    }, ctx);

    let obs;
    if (crashAfter > 0) {
      let commits = 0;
      const world = () => ({ landed: new Map(landedActions), jobs: new Set(savedJobs) });
      // The process dies some time after commit N and before N + 1 is stored. What reached the outside world by then stays there.
      const late = chance(0.5);
      obs = harness.observeCommits({
        advance(pub) {
          if (commits === 0 && !snapshotStarted && !pub.changes.some(c => c.type === "task" && c.value.kind === "fuzz.workflow-run")) return;
          snapshotStarted = true;
          commits++;
          if (commits === crashAfter) {
            copySqliteSync(dbPath, snapPath);
            crash = world();
          } else if (commits === crashAfter + 1 && late && crash) {
            crash = { ...world(), jobs: crash.jobs };
          }
        },
        end() {},
      });
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      obs?.detach();
      await harness.close(ctx);
      storage.close();
    };
    current = { harness, storage, workflows, close };
    await workflows.attach(harness, ctx);
    return current;
  }

  /** One step of the outside world: sleeps come due, and a task that Pi Durable ended is found. */
  async function tick() {
    const wake = current.harness.wake();
    if (wake.active) return pause();
    if (wake.at !== undefined && wake.at > clock) {
      clock = wake.at;
      current.harness.resume();
      return pause();
    }
    // What attach() still does about a task that has just ended.
    for (let i = 0; i < 5; i++) await pause();
    const after = current.harness.wake();
    return !after.active && after.at === undefined;
  }
  /** Wait for something while time goes on. */
  async function during(promise) {
    let settled = false;
    const done = promise.finally(() => { settled = true; });
    done.catch(() => {});
    for (let idle = 0; !settled && !state.expired;) {
      idle = await tick() ? idle + 1 : 0;
      // Pi Durable leaves a message queued behind a run that its restart limit cut off. The coordinator's belongs to the host, which goes on with it.
      if (idle > 3) await (await current.harness.conversation(durable.ROOT_CONVERSATION_ID, ctx)).submit({ type: "continue" }, ctx).catch(() => {});
    }
    return done;
  }
  async function dieAndReopen(restartLimit) {
    const { landed, jobs } = crash;
    crash = null;
    await current.close();
    copySqliteSync(snapPath, dbPath);
    landedActions = landed;
    savedJobs = jobs;
    await openHarness(restartLimit);
    current.harness.resume();
  }

  async function killTaskExternally(taskId) {
    await current.close();
    const sKill = await openNodeSqliteStorage(dbPath);
    const hKill = await durable.Harness.open(sKill, { models: createModels(), registry: durable.createRegistry(), now: () => clock, onWake: () => {} }, ctx);
    await hKill.abortTask(taskId, ctx);
    await hKill.waitForTask(taskId, ctx);
    await hKill.close(ctx);
    sKill.close();
    await openHarness();
  }

  try {
    await openHarness();
    const root = await current.harness.root(ctx, {
      agent: { model: modelRef, instructions: "ROLE:coordinator", extensions: [current.workflows.extension] },
    });
    const startSub = await root.submit({
      type: "input",
      content: "START",
      entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } },
    }, ctx);
    await during(startSub.wait(ctx));

    let cmdSeq = 0;
    while (!state.expired) {
      const snap = (await current.harness.snapshot(current.workflows.doc, ctx))?.runs?.r1;
      if (!snap) {
        await new Promise(r => setImmediate(r));
        continue;
      }
      const ended = over(snap.run) && snap.released?.done === true;
      if (crash && (ended || chance(0.5))) {
        budgets.snapshotCrash--;
        const limited = budgets.restartLimitCrash > 0;
        if (limited) budgets.restartLimitCrash--;
        log(`${limited ? "restartLimitCrash" : "snapshotCrash"}@${snap.run.status}`);
        await dieAndReopen(limited ? 1 : 10);
        continue;
      }
      if (ended) break;

      // Randomly inject concurrent perturbations!
      if (snap.run.status === "paused" && budgets.answer > 0 && chance(0.55)) {
        budgets.answer--;
        if (chance(0.5)) {
          // Agent-mediated answer via message_workflow + verifyPerson({ by, words, entryId })
          const tag = `fuzz-words-${++cmdSeq}`;
          log(`answer_tool:${snap.run.paused.turn}`);
          const conv = await current.harness.conversation(durable.ROOT_CONVERSATION_ID, ctx);
          const sub = await conv.submit({
            type: "input", content: `ANSWER:${tag}`, entry: { kind: PersonMsg.kind, data: { actor: "person", id: "fuzz-person" } },
          }, ctx);
          await during(sub.wait(ctx));
          current.harness.resume();
          continue;
        }
        const callKey = `fuzz-ans-${++cmdSeq}`;
        log(`answer:${snap.run.paused.turn}`);
        await current.harness.commit(tx => current.workflows.answer(tx, {
          runId: "r1", turn: snap.run.paused.turn, by: { kind: "person", id: "fuzz-person" }, message: "Continue.", callKey,
        }), ctx);
        // Occasionally test duplicate callKey idempotency!
        if (chance(0.4)) {
          await current.harness.commit(tx => current.workflows.answer(tx, {
            runId: "r1", turn: snap.run.paused.turn, by: { kind: "person", id: "fuzz-person" }, message: "Continue.", callKey,
          }), ctx);
        }
        current.harness.resume();
        continue;
      }

      if (snap.run.status === "running" && budgets.stop > 0 && chance(0.08)) {
        budgets.stop--;
        log(`stop@turn${snap.run.turn}`);
        await current.harness.commit(tx => current.workflows.stop(tx, { runId: "r1", callKey: `fuzz-stop-${++cmdSeq}` }), ctx);
        current.harness.resume();
        continue;
      }

      if (snap.run.status === "running" && snap.activeStep?.kind === "wait" && chance(0.4)) {
        waitReady = true;
        log(`wakeWait@${snap.activeStep.turn}`);
        await current.harness.commit(tx => current.workflows.wakeWait(tx, "r1", snap.activeStep.turn), ctx);
        current.harness.resume();
        continue;
      }

      if (snap.run.status === "running" && snap.activeStep?.kind === "agent" && snap.activeStep.admitted && budgets.liveMsg > 0 && chance(0.25)) {
        budgets.liveMsg--;
        log(`liveMsg@${snap.activeStep.turn}`);
        const conv = await current.harness.conversation(durable.ROOT_CONVERSATION_ID, ctx);
        void conv.submit({ type: "input", content: "MSG:Check edge case", entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } } }, ctx).catch(() => {});
      }

      if (snap.run.status === "running" && !snap.run.pending && budgets.replan > 0 && chance(0.15)) {
        budgets.replan--;
        log(`replan@${snap.run.turn}`);
        const conv = await current.harness.conversation(durable.ROOT_CONVERSATION_ID, ctx);
        void conv.submit({ type: "input", content: `REPLAN:${planOf(snap.run).digest}`, entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } } }, ctx).catch(() => {});
      }

      if (budgets.nativeAbortRun > 0 && chance(over(snap.run) ? 0.4 : 0.1)) {
        budgets.nativeAbortRun--;
        log(`nativeAbortRun@${snap.run.status}${snap.run.turn}`);
        await current.harness.abortTask(snap.taskId, ctx);
        await during(current.harness.waitForTask(snap.taskId, ctx));
        current.harness.resume();
        continue;
      }

      if (budgets.nativeAbortConv > 0 && chance(over(snap.run) ? 0.3 : 0.08)) {
        budgets.nativeAbortConv--;
        log(`nativeAbortConv@${snap.run.status}${snap.run.turn}`);
        const rootConv = await current.harness.conversation(durable.ROOT_CONVERSATION_ID, ctx);
        await during(rootConv.abort(ctx, { background: true }));
        current.harness.resume();
        continue;
      }

      if (snap.activeStep?.kind === "agent" && snap.activeStep.admitted && budgets.outside > 0 && chance(0.2)) {
        budgets.outside--;
        log("outside");
        // Someone writes into the step's own conversation, past the run.
        await (await current.harness.conversation(snap.activeStep.conversationId, ctx)).submit({ type: "input", content: "By the way", whenBusy: chance(0.7) ? "steer" : "followUp", whenIdle: "reject", onAbort: "keep" }, ctx).catch(() => {});
        continue;
      }

      if (snap.activeStep?.kind === "agent" && snap.activeStep.admitted && budgets.abortStep > 0 && chance(snap.activeStep.messages ? 0.6 : 0.1)) {
        budgets.abortStep--;
        log(snap.activeStep.messages ? "abortStepWithMessage" : "abortStep");
        await during((await current.harness.conversation(snap.activeStep.conversationId, ctx)).abort(ctx));
        continue;
      }

      if (snap.activeStep?.kind === "action" && budgets.killAction > 0 && chance(0.35)) {
        budgets.killAction--;
        log(`killAction:${snap.activeStep.taskId}@turn${snap.activeStep.turn}`);
        await killTaskExternally(snap.activeStep.taskId);
        current.harness.resume();
        continue;
      }

      if (budgets.killRun > 0 && chance(over(snap.run) ? 0.3 : 0.08)) {
        budgets.killRun--;
        log(`killRun:${snap.taskId}@turn${snap.run.turn}`);
        await killTaskExternally(snap.taskId);
        current.harness.resume();
        continue;
      }

      if (budgets.reopen > 0 && chance(0.12)) {
        budgets.reopen--;
        log(`reopen@${snap.run.status}`);
        await current.close();
        await openHarness();
        current.harness.resume();
        continue;
      }

      const idle = await tick();
      if (idle && snap.run.status === "paused" && budgets.answer === 0 && !crash) break;
    }

    // Drain coordinator idle if over
    const finalSnap = (await current.harness.snapshot(current.workflows.doc, ctx))?.runs?.r1;
    assert.ok(finalSnap, `seed ${seed}: run r1 must exist (trace=${trace.join(",")})`);
    const { run } = finalSnap;

    if (!over(run)) {
      const task = await current.harness.getTask(finalSnap.taskId, ctx);
      assert.ok(task && !["terminal", "completing"].includes(task.state.status), `seed ${seed}: a paused run has no task that could hear the answer (trace=${trace.join(",")})`);
    }

    // Invariant 1: run always ends or pauses!
    assert.ok(
      run.status === "finished" || run.status === "stopped" || run.status === "paused",
      `seed ${seed}: run must finish, stop, or pause; got ${run.status} (pendingEffects=${JSON.stringify(finalSnap.pendingEffects)}, trace=${trace.join(",")})`,
    );

    // Invariant 2: "stopped" only after release, and host.release never runs again once cleaned=true committed!
    assert.equal(stoppedPostedBeforeRelease, false, `seed ${seed}: "stopped" was posted before release! (trace=${trace.join(",")})`);
    assert.equal(releaseCalledAfterCleaned, false, `seed ${seed}: host.release ran again after cleaned=true committed! (trace=${trace.join(",")})`);
    assert.equal(jobForgotten, false, `seed ${seed}: a saved job id was forgotten (trace=${trace.join(",")})`);
    assert.deepEqual(faults, [], `seed ${seed}: a workflow task ended by its own throw, or a hook got something wrong (trace=${trace.join(",")})`);
    for (const [key, receipt] of Object.entries(finalSnap.commands))
      assert.notEqual(receipt.status, "pending", `seed ${seed}: command ${key} never got an answer (trace=${trace.join(",")})`);
    if (over(run)) {
      assert.equal(finalSnap.released?.done, true, `seed ${seed}: ended run must have released.done=true (trace=${trace.join(",")})`);
    }

    // Invariant 3: nothing works for an ended run!
    if (over(run)) {
      const insp = await current.harness.inspect(ctx);
      const ownedConvIds = new Set(finalSnap.allConversations);
      const stray = insp.tasks.filter(item =>
        item.record.kind.startsWith("fuzz.workflow-") || ownedConvIds.has(item.record.conversationId),
      );
      assert.equal(stray.length, 0, `seed ${seed}: ended run left live tasks: ${JSON.stringify(stray.map(s => [s.record.kind, s.state.kind]))} (trace=${trace.join(",")})`);
    }

    // Invariant 4: every action that landed externally is recorded as landed!
    for (const landed of landedActions.values()) {
      const inEvidence = run.evidence.some(ev =>
        ev.step === landed.step && ev.verdict === "pass" && ev.revisions.change === landed.rev,
      );
      const inResult = run.results[landed.step]?.turn === landed.turn && run.results[landed.step]?.inputs.change === landed.rev;
      assert.ok(
        inEvidence || inResult,
        `seed ${seed}: landed action ${landed.step}@turn${landed.turn}(${landed.rev}) was NOT recorded! status=${run.status} results=${JSON.stringify(run.results)} evidence=${JSON.stringify(run.evidence)} trace=${trace.join(",")}`,
      );
    }

    // Invariant 5: every post appears at most once in the SQLite transcript!
    const rootConv = await current.harness.conversation(durable.ROOT_CONVERSATION_ID, ctx);
    const { items } = await rootConv.entries({ order: "ascending" }, 200, undefined, ctx);
    const postEntries = items.filter(e => PostEntry.is(e));
    const keys = postEntries.map(e => e.data.key);
    assert.equal(new Set(keys).size, keys.length, `seed ${seed}: duplicate post keys found: ${JSON.stringify(keys)} (trace=${trace.join(",")})`);
    if (over(run) && budgets.releaseThrow === Infinity) {
      log("never_cleaned");
      assert.ok(postEntries.some(e => /not cleaned up[\s\S]*fuzz:release/.test(e.data.text)), `seed ${seed}: nobody was told that the cleanup failed (trace=${trace.join(",")})`);
    }
    if (run.status === "stopped") {
      assert.ok(postEntries.some(e => e.data.kind === "stopped"), `seed ${seed}: stopped run must have a stopped post (trace=${trace.join(",")})`);
    }
  } finally {
    if (current) await current.close();
    await rm(dir, { recursive: true, force: true });
  }
}

/** A sequence takes well under a second. One that reaches the limit hangs, which is a bug in the layer, not a slow test. */
async function withinLimit(seed, run, limitMs) {
  const state = { trace: [], expired: false, describe: async () => "nothing opened yet" };
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(async () => {
      state.expired = true;
      const seen = await Promise.race([state.describe().catch(String), new Promise(resolve => setTimeout(resolve, 2_000, "the session does not answer"))]);
      reject(new Error(`seed ${seed} hangs: not settled after ${limitMs} ms\ntrace=${state.trace.join(",")}\n${seen}`));
    }, limitMs);
  });
  try { return await Promise.race([run(state), limit]); } finally { clearTimeout(timer); }
}

test("randomized SQLite interleaving fuzz test preserves all invariants across seeds", async () => {
  const count = Number(process.env.WORKFLOW_FUZZ_COUNT ?? 40);
  const startSeed = Number(process.env.WORKFLOW_FUZZ_SEED ?? 1001);
  const limitMs = Number(process.env.WORKFLOW_FUZZ_LIMIT_MS ?? 20_000);
  const keepGoing = process.env.WORKFLOW_FUZZ_KEEP_GOING === "1";
  const stats = {};
  const failures = [];
  const times = [];
  const began = performance.now();
  for (let i = 0; i < count; i++) {
    const seed = startSeed + i;
    const at = performance.now();
    try {
      await withinLimit(seed, state => runSeed(seed, stats, state), limitMs);
    } catch (error) {
      failures.push(`seed=${seed}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      if (!keepGoing) break;
    }
    times.push([performance.now() - at, seed]);
    if (count > 100 && (i + 1) % 100 === 0) {
      times.sort((a, b) => b[0] - a[0]);
      console.error(`${i + 1}/${count} seeds, ${((performance.now() - began) / 1000).toFixed(1)} s, ${failures.length} failed, slowest ${times.slice(0, 3).map(([ms, slow]) => `${slow}: ${ms.toFixed(0)} ms`).join(", ")}`);
    }
  }
  if (count > 100) console.error(`exercised ${JSON.stringify(stats)}`);
  assert.equal(failures.length, 0, `Fuzz failed on ${failures.length} of ${count} seeds. Repeat one with WORKFLOW_FUZZ_COUNT=1 WORKFLOW_FUZZ_SEED=...\n${failures.join("\n\n")}`);
  // Ensure the fuzzer actually exercised every critical perturbation class across the batch.
  if (count >= 25) {
    for (const key of ["stop", "reopen", "snapshotCrash", "restartLimitCrash", "nativeAbortRun", "nativeAbortConv", "killAction", "killRun", "throw_post", "throw_release", "replan", "liveMsg", "landed_ci", "answer_tool", "never_cleaned", "abortStep", "outside"]) {
      assert.ok((stats[key] ?? 0) > 0, `fuzz suite must exercise ${key}, stats=${JSON.stringify(stats)}`);
    }
  }
});
