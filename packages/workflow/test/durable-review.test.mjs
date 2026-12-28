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
import { catalog, policy } from "./support.mjs";

const ctx = BACKGROUND_CONTEXT;
const modelRef = { provider: "faux", modelId: "faux-1" };
const PersonMsg = durable.defineEntry("test.person-msg");
const PostEntry = durable.defineEntry("test.workflow-post");

function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).filter(p => p.type === "text").map(p => p.text).join("\n");
}

function makeResponse(reply) {
  if (typeof reply === "string") return fauxAssistantMessage(reply);
  return fauxAssistantMessage(fauxToolCall(...reply), { stopReason: "toolUse" });
}

async function waitForDoc(harness, doc, predicate, label, timeoutMs = 4_000) {
  const watch = await harness.watchDoc(doc, ctx);
  try {
    if (watch && predicate(watch.value)) return watch.value;
    return await new Promise((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      watch.start(async call => {
        if (call.kind === "value" && predicate(call.value)) {
          clearTimeout(guard);
          resolve(call.value);
        }
      });
      void watch.closed.then(end => {
        clearTimeout(guard);
        reject(new Error(`Watch closed (${end.kind}) before ${label}`));
      });
    });
  } finally {
    await watch?.stop();
  }
}

async function createEnv(t, options = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-review-")));
  const dbPath = join(dir, "session.sqlite");
  let clock = options.startTime ?? 1_000_000;
  let current = null;
  const posts = [];
  const reports = [];
  const wakes = [];

  t.after(async () => {
    if (current) {
      await current.close();
      current = null;
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function open(overrides = {}) {
    const brain = overrides.brain ?? options.brain;
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    const answer = async (context, callOptions) => {
      faux.appendResponses([answer]);
      const system = JSON.stringify(context.messages.filter(m => m.role === "system"));
      const role = /ROLE:([a-z0-9-]+)/.exec(system)?.[1] ?? "coordinator";
      const last = context.messages.filter(m => m.role !== "system").at(-1);
      const reply = await brain({
        role,
        last: textOf(last),
        tool: last?.role === "toolResult" ? last.toolName : undefined,
        isError: last?.role === "toolResult" ? Boolean(last.isError) : false,
      }, callOptions?.signal);
      return makeResponse(reply);
    };
    faux.setResponses([answer]);
    const models = createModels();
    models.setProvider(faux.provider);

    const configureOverride = overrides.configureAgent ?? options.configureAgent;
    const postOverride = overrides.post ?? options.post;

    const host = {
      namespace: "test",
      catalog: overrides.catalog ?? options.catalog ?? catalog,
      workflows: overrides.workflows ?? options.workflows,
      ...(overrides.limits ?? options.limits ? { limits: overrides.limits ?? options.limits } : {}),
      prepareAgent: overrides.prepareAgent ?? options.prepareAgent,
      readyAgent: overrides.readyAgent ?? options.readyAgent,
      async configureAgent(input) {
        if (configureOverride) await configureOverride(input);
        await durable.configure(input.tx, input.conversationId, {
          model: modelRef,
          instructions: `ROLE:${input.role}`,
          extensions: [input.stepExtension],
          ...(input.cwd ? { cwd: input.cwd } : {}),
        });
      },
      handOver: overrides.handOver ?? options.handOver,
      actions: overrides.actions ?? options.actions,
      waits: overrides.waits ?? options.waits,
      policy: overrides.policy ?? options.policy,
      async post(run, effect, pctx) {
        if (postOverride) return postOverride(run, effect, pctx);
        const entry = await pctx.tx.appendEntry(PostEntry, pctx.conversationId, {
          data: { runId: run.id, turn: effect.turn, kind: effect.kind, text: effect.text, key: pctx.key },
        });
        posts.push({ runId: run.id, turn: effect.turn, kind: effect.kind, text: effect.text, key: pctx.key, entryId: entry.id });
        return entry.id;
      },
      release: overrides.release ?? options.release,
      verifyPerson: overrides.verifyPerson ?? options.verifyPerson ?? (async ({ tx, conversationId, pausedAt }) => {
        const since = pausedAt?.entryId ?? 0;
        const { items } = await tx.scanEntries({ conversationId, minEntryId: since + 1, order: "descending" }, 50);
        for (const entry of items) {
          if (PersonMsg.is(entry) && entry.data?.actor === "person") {
            return { by: { kind: "person", id: entry.data.id }, words: textOf(entry.model?.[0]), entryId: entry.id };
          }
        }
        return undefined;
      }),
    };
    // Getters stay getters: a host that is broken outside of what a hook may do.
    const workflows = createWorkflows(durable, Object.defineProperties(host, Object.getOwnPropertyDescriptors(options.broken ?? {})));

    const registry = durable.createRegistry();
    registry.install(workflows.extension);
    registry.install(workflows.stepExtension);

    const storage = await openNodeSqliteStorage(dbPath);
    const harness = await durable.Harness.open(storage, {
      models,
      registry,
      now: () => clock,
      onWake: w => wakes.push({ at: w.at, active: w.active, clock }),
      onReport: r => reports.push(r),
      settings: {
        extensions: [workflows.extension],
        restartLimit: overrides.restartLimit ?? options.restartLimit ?? 10,
      },
    }, ctx);

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await harness.close(ctx);
      storage.close();
    };
    current = { harness, storage, workflows, close };
    return current;
  }

  async function reopen(overrides = {}) {
    if (current) {
      await current.close();
      current = null;
    }
    return open(overrides);
  }

  async function root() {
    return current.harness.root(ctx, {
      agent: { model: modelRef, instructions: "ROLE:coordinator", extensions: [current.workflows.extension] },
    });
  }

  async function say(conv, text) {
    const sub = await conv.submit({
      type: "input",
      content: text,
      entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } },
    }, ctx);
    return sub.wait(ctx);
  }

  return {
    dir,
    dbPath,
    posts,
    reports,
    wakes,
    now: () => clock,
    advance: ms => { clock += ms; current?.harness.resume(); },
    open,
    reopen,
    root,
    say,
    get current() { return current; },
  };
}

// ============================================================================
// Finding 1: Policy requiring receipts denies when no verifier or no receipt data
// ============================================================================
test("Finding 1: policy requiring receipt denies when host omits verify or evidence has no data", async t => {
  const def = {
    description: "CI and merge",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { qualify: { action: "ci.qualify", uses: "change" } },
      { review: { agent: "code-reviewer", checks: "change", sendBackTo: "code" } },
      { merge: { action: "repo.merge", uses: "change" } },
    ],
  };

  // Subcase A: host omits verify on a policy requiring a receipt
  let mergeRanA = 0;
  const envA = await createEnv(t, {
    async handOver() { return { revision: "c1" }; },
    actions: {
      "ci.qualify": {
        async run() { return { type: "done", summary: "CI green", data: { sig: "valid" } }; },
        async confirm() { return "unknown"; },
      },
      "repo.merge": {
        async run() { mergeRanA++; return { type: "done", summary: "Merged" }; },
        async confirm() { return "unknown"; },
      },
    },
    policy(action) {
      if (action !== "repo.merge") return null;
      return { policy, artifact: "change" }; // NO verify supplied!
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Ship" }];
      return ["finish_step", { result: "done", summary: `${role} ok` }];
    },
  });
  const { harness: hA, workflows: wA } = await envA.open();
  await envA.say(await envA.root(), "Go");
  const docA = await waitForDoc(hA, wA.doc, s => s.runs.r1?.run.status === "paused", "denied without verifier");
  assert.equal(mergeRanA, 0, "merge must NOT run when policy requires receipt and host gives no verifier");
  assert.equal(docA.runs.r1.run.paused.step, "merge");
  assert.equal(docA.runs.r1.run.paused.cause, "blocked");
  assert.match(docA.runs.r1.run.paused.reason, /verifier|receipt/i);

  // Subcase B: host supplies a permissive verify, but ci.qualify recorded no evidence.data
  let mergeRanB = 0;
  const envB = await createEnv(t, {
    async handOver() { return { revision: "c1" }; },
    actions: {
      "ci.qualify": {
        async run() { return { type: "done", summary: "CI green without data" }; }, // NO data!
        async confirm() { return "unknown"; },
      },
      "repo.merge": {
        async run() { mergeRanB++; return { type: "done", summary: "Merged" }; },
        async confirm() { return "unknown"; },
      },
    },
    policy(action) {
      if (action !== "repo.merge") return null;
      return { policy, artifact: "change", verify: () => undefined };
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Ship" }];
      return ["finish_step", { result: "done", summary: `${role} ok` }];
    },
  });
  const { harness: hB, workflows: wB } = await envB.open();
  await envB.say(await envB.root(), "Go");
  const docB = await waitForDoc(hB, wB.doc, s => s.runs.r1?.run.status === "paused", "denied without evidence data");
  assert.equal(mergeRanB, 0, "merge must NOT run when receipt evidence has no data");
  assert.equal(docB.runs.r1.run.paused.step, "merge");
  assert.match(docB.runs.r1.run.paused.reason, /receipt|data/i);
});

// ============================================================================
// Finding 2: Stop queued during prepareAgent or readyAgent prevents step brief
// ============================================================================
test("Finding 2: stop queued while prepareAgent or readyAgent runs prevents step brief from going out", async t => {
  for (const hookName of ["prepareAgent", "readyAgent"]) {
    let hookEntered;
    const hookWaiting = new Promise(resolve => { hookEntered = resolve; });
    let releaseHook;
    const hookContinue = new Promise(resolve => { releaseHook = resolve; });
    let agentInvoked = 0;

    const def = { description: "One step", steps: [{ work: { agent: "coder" } }] };
    const env = await createEnv(t, {
      ...(hookName === "prepareAgent" ? {
        async prepareAgent() {
          hookEntered();
          await hookContinue;
          return { cwd: "/ws/r1" };
        },
      } : {
        async readyAgent() {
          hookEntered();
          await hookContinue;
        },
      }),
      brain({ role, last, tool }) {
        if (role === "coordinator") {
          if (tool === "start_workflow") return "started";
          if (tool === "stop_workflow") return `stopped: ${last}`;
          if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Go" }];
          if (last.includes("Stop")) return ["stop_workflow", { run: "r1" }];
          return "ok";
        }
        agentInvoked++;
        return ["finish_step", { result: "done", summary: "Should not run!" }];
      },
    });

    const { harness, workflows } = await env.open();
    const root = await env.root();
    await env.say(root, "Start");
    await hookWaiting;

    // Queue stop while prepareAgent / readyAgent is still running!
    const stopPromise = env.say(root, "Stop");
    await waitForDoc(harness, workflows.doc, s => (s.runs.r1?.inbox?.length ?? 0) > 0, `stop queued during ${hookName}`);
    releaseHook();
    await stopPromise;

    const doc = await harness.snapshot(workflows.doc, ctx);
    assert.equal(doc.runs.r1.run.status, "stopped", `${hookName}: run must be stopped`);
    assert.equal(agentInvoked, 0, `${hookName}: step brief must NEVER go out when stop queued during ${hookName}`);
  }
});

// ============================================================================
// Finding 3: Failed host.release retries with growing pause surviving restarts
// ============================================================================
test("Finding 3: failed host.release retries with growing durable pause, shows error in status, and only reports stopped once recorded", async t => {
  let releaseCalls = 0;
  let releaseError = "disk busy";
  const releaseTimes = [];
  const statusOutputs = [];
  const stopOutputs = [];

  const def = { description: "Release retry", steps: [{ work: { agent: "coder" } }] };
  const makeOpts = () => ({
    async release() {
      releaseCalls++;
      releaseTimes.push(env.now());
      if (releaseError) throw new Error(releaseError);
      return { report: "Cleanup finally succeeded." };
    },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "workflow_status") { statusOutputs.push(last); return "status ok"; }
        if (tool === "stop_workflow") { stopOutputs.push(last); return "stopped ok"; }
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Work" }];
        if (last.includes("Status")) return ["workflow_status", { run: "r1" }];
        if (last.includes("Stop")) return ["stop_workflow", { run: "r1" }];
        return "ok";
      }
      return ["finish_step", { result: "blocked", summary: "Wait for person" }];
    },
  });

  const env = await createEnv(t, makeOpts());
  let { harness, workflows } = await env.open();
  let root = await env.root();
  await env.say(root, "Start");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "paused");

  // Start stop_workflow (in another conversation or non-blocking so we can inspect status while release retries)
  const sideConv = await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { model: modelRef, instructions: "ROLE:coordinator", extensions: [workflows.extension] },
  }, ctx);
  const stopSub = env.say(sideConv, "Stop").catch(() => {});

  // Wait for first failed release attempt to commit
  const fail1 = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.attempts === 1, "release attempt 1 failed");
  assert.equal(fail1.runs.r1.released.done, false);
  assert.match(fail1.runs.r1.released.lastError, /disk busy/);
  assert.equal(env.posts.some(p => p.kind === "stopped"), false, "stopped must NOT be posted before cleanup succeeds");
  assert.equal(env.reports.filter(r => r.kind === "task_faulted").length, 0, "failed release must NEVER fault the run task");

  // workflow_status shows the last cleanup error
  await env.say(root, "Status");
  assert.match(statusOutputs.at(-1), /disk busy/);

  // Reopen SQLite during the backoff sleep! Next retry time must survive restart.
  const firstRetryAt = fail1.runs.r1.released.nextRetryAt;
  assert.ok(firstRetryAt > env.now(), "retry must have a future backoff pause");
  ({ harness, workflows } = await env.reopen(makeOpts()));
  harness.resume();

  // Advance to firstRetryAt -> attempt 2 fails -> backoff grows!
  releaseError = "still locked";
  env.advance(firstRetryAt - env.now());
  const fail2 = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.attempts === 2, "release attempt 2 failed");
  const secondDelay = fail2.runs.r1.released.nextRetryAt - env.now();
  const firstDelay = firstRetryAt - releaseTimes[0];
  assert.ok(secondDelay > firstDelay, `backoff must grow (${secondDelay} > ${firstDelay})`);
  assert.match(fail2.runs.r1.released.lastError, /still locked/);
  assert.equal(env.posts.some(p => p.kind === "stopped"), false, "stopped still must NOT be posted");

  // Now fix release and advance to second retry -> succeeds, posts stopped, stop_workflow finishes!
  releaseError = null;
  env.advance(secondDelay);
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.done === true, "release succeeded");
  assert.equal(doneDoc.runs.r1.released.attempts, 3);
  assert.ok(env.posts.some(p => p.kind === "stopped"), "stopped post must appear once cleanup succeeds");
  assert.ok(env.posts.some(p => p.text.includes("Cleanup finally succeeded.")));
  await stopSub; // sideConv was closed during reopen; replay completed on reopened harness
  await harness.waitForIdle(ctx);
  assert.ok(stopOutputs.some(s => s.includes("stopped")), "replayed stop_workflow reports stopped only once cleanup succeeded");
});

// ============================================================================
// Finding 4: Action task killed by Pi Durable (restartLimit) wakes run -> confirm -> lost
// ============================================================================
test("Finding 4: action task ended by Pi Durable restartLimit wakes run, calls confirm, and handles outcome or lost", async t => {
  for (const confirmMode of ["done", "unknown"]) {
    let crashResolve;
    let crashReady = new Promise(resolve => { crashResolve = resolve; });
    let confirmCalls = [];
    const def = {
      description: "Action restart limit",
      artifacts: { change: "git.commit" },
      steps: [
        { code: { agent: "coder", produces: "change" } },
        { qualify: { action: "ci.qualify", uses: "change" } },
      ],
    };

    const makeOpts = (shouldCrash) => ({
      restartLimit: 1,
      async handOver() { return { revision: "c1" }; },
      actions: {
        "ci.qualify": {
          async run(_input, actx) {
            await actx.saveJobId("job-99");
            if (shouldCrash) {
              crashResolve();
              await new Promise((_r, reject) => actx.signal.addEventListener("abort", () => reject(new Error("crash")), { once: true }));
            }
            return { type: "done", summary: "direct" };
          },
          async confirm(_input, actx) {
            confirmCalls.push({ jobId: actx.jobId, rev: actx.revisions.change });
            if (confirmMode === "done") return { type: "done", summary: "Confirmed after action fault" };
            return "unknown";
          },
        },
      },
      brain({ role, tool }) {
        if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Run" }];
        return ["finish_step", { result: "done", summary: "coded c1" }];
      },
    });

    const env = await createEnv(t, makeOpts(true));
    let { harness, workflows } = await env.open();
    await env.say(await env.root(), "Go");
    await crashReady;

    // Simulate unclean crash (close without clean shutdown? Actually reopen increments restarts on running tasks?
    // Wait: clean close does NOT increment restarts; instead let's fault WorkflowActionTask via harness.abortTask or restart!)
    // Actually we can force Pi Durable's restartLimit by reopening while task is running with a storage snapshot, OR
    // even simpler: simulate a real fault / external abort of WorkflowActionTask with no result!
    // Wait: let's check BOTH — aborting or faulting! Let's inspect actionTaskId from WorkflowDoc and abort/fault it,
    // OR even better: test uninstalling/re-opening with restartLimit=1! Let's check with harness.abortTask first?
    // Wait: abortTask runs abort() handler which calls confirm(). To force Pi Durable ITSELF to end the action task
    // WITHOUT running our JS code (exact Finding 4!), reopen with a registry that omits WorkflowActionTask? No,
    // uninstalling blocks it; aborting a blocked task settles it as `orphaned` with NO JS code run!
    const snap = await harness.snapshot(workflows.doc, ctx);
    const actionTaskId = snap.runs.r1.activeStep.taskId;
    await env.current.close();

    // Reopen with an empty registry and abort the blocked action task: Pi Durable ITSELF terminates it as "orphaned"
    // with ZERO JS code of WorkflowActionTask executed (exact Finding 4 scenario: no ActionSettled signal ever sent!).
    const sOrphan = await openNodeSqliteStorage(env.dbPath);
    const hOrphan = await durable.Harness.open(sOrphan, {
      models: createModels(),
      registry: durable.createRegistry(),
      now: () => env.now(),
      onWake: () => {},
    }, ctx);
    await hOrphan.abortTask(actionTaskId, ctx);
    const orphaned = await hOrphan.waitForTask(actionTaskId, ctx);
    assert.equal(orphaned.state.outcome.status, "orphaned");
    await hOrphan.close(ctx);
    sOrphan.close();

    // Now reopen normally: WorkflowRunTask MUST wake on actionTaskId's terminal end, call confirm() with job-99!
    ({ harness, workflows } = await env.reopen(makeOpts(false)));
    harness.resume();
    if (confirmMode === "done") {
      const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "recovered from orphaned action task");
      assert.deepEqual(confirmCalls, [{ jobId: "job-99", rev: "c1" }]);
      assert.equal(doneDoc.runs.r1.run.results.qualify.summary, "Confirmed after action fault");
    } else {
      const pausedDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "paused lost from orphaned action task");
      assert.deepEqual(confirmCalls, [{ jobId: "job-99", rev: "c1" }]);
      assert.equal(pausedDoc.runs.r1.run.paused.cause, "lost");
    }
  }
});

// ============================================================================
// Finding 5: wakeWait arriving while wait.check() runs is not lost
// ============================================================================
test("Finding 5: wakeWait arriving while wait.check() is running triggers an immediate re-check", async t => {
  let checkEntered;
  const checkWaiting = new Promise(resolve => { checkEntered = resolve; });
  let releaseCheck;
  const checkContinue = new Promise(resolve => { releaseCheck = resolve; });
  let ready = false;
  let checkCount = 0;

  const def = {
    description: "Wait race",
    steps: [{ hold: { wait: "time", timeout: "2h" } }],
  };

  const env = await createEnv(t, {
    waits: {
      time: {
        async check() {
          checkCount++;
          if (checkCount === 1) {
            checkEntered();
            await checkContinue;
            return { type: "pending" }; // sleeps for 2h unless wakeWait was preserved!
          }
          return ready ? { type: "done", summary: "Verified on re-check!" } : { type: "pending" };
        },
      },
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Wait" }];
      return "ok";
    },
  });

  const { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  await checkWaiting;

  // While check() #1 is STILL RUNNING, condition becomes true and host calls wakeWait!
  ready = true;
  await harness.commit(tx => workflows.wakeWait(tx, "r1", 1), ctx);
  releaseCheck();

  // Without advancing the 2h clock at all, the preserved wake MUST trigger check() #2 and finish!
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "wait finished from concurrent wakeWait");
  assert.equal(checkCount, 2);
  assert.equal(doneDoc.runs.r1.run.results.hold.summary, "Verified on re-check!");
});

// ============================================================================
// Finding 6: Every host hook throwing ONCE (recovers) and throwing ALWAYS (pauses as lost)
// ============================================================================
test("Finding 6: each host hook throwing once recovers after pause; throwing always pauses run as lost without faulting", async t => {
  const agentDef = {
    description: "Agent hook test",
    artifacts: { change: "git.commit" },
    steps: [{ code: { agent: "coder", produces: "change" } }],
  };
  const actionDef = {
    description: "Action hook test",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { qualify: { action: "ci.qualify", uses: "change" } },
    ],
  };
  const waitDef = {
    description: "Wait hook test",
    steps: [{ hold: { wait: "time", timeout: "30m" } }],
  };

  const hooks = [
    { name: "prepareAgent", def: agentDef },
    { name: "readyAgent", def: agentDef },
    { name: "configureAgent", def: agentDef },
    { name: "handOver", def: agentDef },
    { name: "policy", def: actionDef },
    { name: "wait.check", def: waitDef },
    { name: "post", def: agentDef },
    { name: "action.run", def: actionDef },
    { name: "action.confirm", def: actionDef },
  ];

  for (const mode of ["once", "always"]) {
    for (const h of hooks) {
      let calls = 0;
      let shouldThrow = () => {
        calls++;
        return mode === "always" || calls === 1;
      };
      let confirmCrashDone = false;
      let crashResolve;
      const crashReady = new Promise(resolve => { crashResolve = resolve; });

      const makeOpts = () => ({
        async prepareAgent() {
          if (h.name === "prepareAgent" && shouldThrow()) throw new Error("boom:prepareAgent");
          return { cwd: "/ws/r1" };
        },
        async readyAgent() {
          if (h.name === "readyAgent" && shouldThrow()) throw new Error("boom:readyAgent");
        },
        async configureAgent() {
          if (h.name === "configureAgent" && shouldThrow()) throw new Error("boom:configureAgent");
        },
        async handOver() {
          if (h.name === "handOver" && shouldThrow()) throw new Error("boom:handOver");
          return { revision: "c1" };
        },
        policy(action) {
          if (h.name === "policy" && action === "ci.qualify" && shouldThrow()) throw new Error("boom:policy");
          return null;
        },
        actions: {
          "ci.qualify": {
            async run(_input, actx) {
              if (h.name === "action.confirm" && !confirmCrashDone) {
                confirmCrashDone = true;
                await actx.saveJobId("job-c");
                crashResolve();
                await new Promise((_r, reject) => actx.signal.addEventListener("abort", () => reject(new Error("crash")), { once: true }));
              }
              if (h.name === "action.run" && shouldThrow()) throw new Error("boom:action.run");
              return { type: "done", summary: "CI ok" };
            },
            async confirm() {
              if (h.name === "action.confirm" && shouldThrow()) throw new Error("boom:action.confirm");
              return "not_started";
            },
          },
        },
        waits: {
          time: {
            async check() {
              if (h.name === "wait.check" && shouldThrow()) throw new Error("boom:wait.check");
              return { type: "done", summary: "Wait ok" };
            },
          },
        },
        ...(h.name === "post" ? {
          async post(run, effect, pctx) {
            if (shouldThrow()) throw new Error("boom:post");
            const entry = await pctx.tx.appendEntry(PostEntry, pctx.conversationId, { data: { text: effect.text } });
            return entry.id;
          },
        } : {}),
        brain({ role, tool }) {
          if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: h.def, request: `Test ${h.name} ${mode}` }];
          return ["finish_step", { result: "done", summary: "coded" }];
        },
      });

      const env = await createEnv(t, makeOpts());
      let { harness, workflows } = await env.open();
      await env.say(await env.root(), "Go");

      if (h.name === "action.confirm") {
        await crashReady;
        ({ harness, workflows } = await env.reopen(makeOpts()));
        harness.resume();
      }

      // Advance virtual clock smoothly whenever a task sleeps for retry backoff
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const snap = await harness.snapshot(workflows.doc, ctx);
        const run = snap?.runs?.r1?.run;
        if (mode === "once" && run?.status === "finished" && snap.runs.r1.released?.done) break;
        if (mode === "always" && h.name !== "post" && run?.status === "paused") break;
        if (mode === "always" && h.name === "post" && run?.status === "finished" && snap.runs.r1.released?.done) break;
        const wake = harness.wake();
        if (!wake.active && wake.at !== undefined && wake.at > env.now()) {
          env.advance(wake.at - env.now());
        } else {
          await new Promise(resolve => setImmediate(resolve));
        }
      }

      const finalSnap = await harness.snapshot(workflows.doc, ctx);
      assert.equal(env.reports.filter(r => r.kind === "task_faulted").length, 0, `${h.name} (${mode}): run task must NEVER fault`);

      if (mode === "once") {
        assert.equal(finalSnap.runs.r1.run.status, "finished", `${h.name} (once): must recover and finish`);
        assert.equal(finalSnap.runs.r1.released?.done, true, `${h.name} (once): must complete release`);
      } else if (h.name === "post") {
        assert.equal(finalSnap.runs.r1.run.status, "finished", `post (always): must not wedge or fault the run`);
        assert.match(finalSnap.runs.r1.lastError ?? "", /boom:post/, `post (always): must record error for workflow_status`);
      } else {
        assert.equal(finalSnap.runs.r1.run.status, "paused", `${h.name} (always): must pause run`);
        assert.equal(finalSnap.runs.r1.run.paused.cause, "lost", `${h.name} (always): pause cause must be lost`);
        assert.match(finalSnap.runs.r1.run.paused.reason, new RegExp(`boom:${h.name}`), `${h.name} (always): pause reason must include hook error`);
      }
    }
  }
});

// ============================================================================
// Finding 6c: Dead run task recovery when Pi Durable ended WorkflowRunTask itself
// ============================================================================
test("Finding 6c: reopening recovers a run whose WorkflowRunTask was ended by Pi Durable", async t => {
  let holdReady;
  const readyWaiting = new Promise(resolve => { holdReady = resolve; });
  const def = { description: "Dead run task", steps: [{ work: { agent: "coder" } }] };

  const makeOpts = (block) => ({
    async readyAgent({ context: rctx }) {
      if (block) {
        holdReady();
        await new Promise((_r, reject) => rctx.abortSignal?.addEventListener("abort", () => reject(new Error("closed")), { once: true }));
      }
    },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "message_workflow") return "answered";
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Do work" }];
        if (last.includes("Continue now")) return ["message_workflow", { run: "r1", message: "Please continue." }];
        return "ok";
      }
      return ["finish_step", { result: "done", summary: "Finished after recovery." }];
    },
  });

  const env = await createEnv(t, makeOpts(true));
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  await readyWaiting;

  const snap = await harness.snapshot(workflows.doc, ctx);
  const deadTaskId = snap.runs.r1.taskId;
  await env.current.close();

  // Force Pi Durable ITSELF to terminate WorkflowRunTask as "orphaned" while run.status === "running"!
  const sKill = await openNodeSqliteStorage(env.dbPath);
  const hKill = await durable.Harness.open(sKill, {
    models: createModels(),
    registry: durable.createRegistry(),
    now: () => env.now(),
    onWake: () => {},
  }, ctx);
  await hKill.abortTask(deadTaskId, ctx);
  const killed = await hKill.waitForTask(deadTaskId, ctx);
  assert.equal(killed.state.outcome.status, "orphaned");
  await hKill.close(ctx);
  sKill.close();

  // Reopen and call workflows.recover(harness, ctx): run must be paused with the reason and given a fresh live task!
  ({ harness, workflows } = await env.reopen(makeOpts(false)));
  const recovered = await workflows.recover(harness, ctx);
  assert.deepEqual(recovered, ["r1"]);

  const pausedDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "recovered run paused");
  assert.equal(pausedDoc.runs.r1.run.paused.cause, "lost");
  assert.match(pausedDoc.runs.r1.run.paused.reason, /orphaned|ended/i);
  assert.notEqual(pausedDoc.runs.r1.taskId, deadTaskId, "recovered run must have a fresh WorkflowRunTask");

  // Person answers the paused run -> finishes cleanly!
  await env.say(await env.root(), "Continue now");
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "recovered run finished");
  assert.equal(doneDoc.runs.r1.run.results.work.summary, "Finished after recovery.");
});

// ============================================================================
// Direct bundle.answer() and bundle.stop() for Pi Roam UI/Inbox (no agent in between)
// ============================================================================
test("bundle.answer and bundle.stop work directly across restarts even when verifyPerson always returns undefined", async t => {
  let coderCalls = 0;
  let releaseFailOnce = true;
  const def = { description: "Direct UI answer and stop", steps: [{ work: { agent: "coder" } }] };

  const makeOpts = () => ({
    verifyPerson: () => undefined, // Host refuses agent-mediated answers; direct UI answers still work!
    async release() {
      if (releaseFailOnce) {
        releaseFailOnce = false;
        throw new Error("cleanup busy");
      }
      return { report: "UI stop cleanup done." };
    },
    brain({ role, last, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "UI test" }];
      coderCalls++;
      if (coderCalls === 1) return ["finish_step", { result: "blocked", summary: "Need UI answer?" }];
      if (last.includes("Second pause")) return ["finish_step", { result: "blocked", summary: "Paused again." }];
      return ["finish_step", { result: "done", summary: `Handled: ${last}` }];
    },
  });

  const env = await createEnv(t, makeOpts());
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  const paused1 = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "r1 paused #1");
  const turn1 = paused1.runs.r1.run.paused.turn;

  // Stale turn is refused and receipt is readable from doc by callKey
  await harness.commit(tx => workflows.answer(tx, {
    runId: "r1", turn: 99, by: { kind: "person", id: "inbox-user" }, message: "Wrong turn", callKey: "ans-stale",
  }), ctx);
  const staleDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.commands["ans-stale"]?.status === "refused", "stale answer refused");
  assert.match(staleDoc.runs.r1.commands["ans-stale"].message, /not waiting for that answer/);

  // Valid direct answer queued, then crash & reopen SQLite before/during processing, and repeat same callKey!
  const r1 = await harness.commit(tx => workflows.answer(tx, {
    runId: "r1", turn: turn1, by: { kind: "person", id: "inbox-user" }, message: "Second pause please", callKey: "ans-1",
  }), ctx);
  assert.equal(r1.status, "pending");

  // Reopen SQLite and replay the SAME callKey -> idempotent, never sent twice!
  ({ harness, workflows } = await env.reopen(makeOpts()));
  harness.resume();
  const replay = await harness.commit(tx => workflows.answer(tx, {
    runId: "r1", turn: turn1, by: { kind: "person", id: "inbox-user" }, message: "Second pause please", callKey: "ans-1",
  }), ctx);
  assert.notEqual(replay.status, "refused");

  const paused2 = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused" && s.runs.r1.run.paused.turn !== turn1, "r1 paused #2");
  assert.equal(paused2.runs.r1.commands["ans-1"].status, "done");
  assert.equal(coderCalls, 2, "repeated callKey must never send the answer twice");

  // Direct bundle.stop() across restart with failing release -> "stopped" only after cleanup succeeds!
  const stopRes = await harness.commit(tx => workflows.stop(tx, { runId: "r1", callKey: "stop-btn-1" }), ctx);
  assert.ok(stopRes?.taskId);
  // Duplicate callKey returns same taskId & receipt without queueing twice
  const stopDup = await harness.commit(tx => workflows.stop(tx, { runId: "r1", callKey: "stop-btn-1" }), ctx);
  assert.equal(stopDup.taskId, stopRes.taskId);

  const failCleanup = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.attempts === 1, "cleanup failed once");
  assert.equal(failCleanup.runs.r1.released.done, false);
  assert.equal(env.posts.some(p => p.kind === "stopped"), false, "stopped post must wait for cleanup");

  // Reopen during cleanup backoff, advance clock, and await taskId -> finishes cleanup and posts stopped!
  ({ harness, workflows } = await env.reopen(makeOpts()));
  harness.resume();
  env.advance(failCleanup.runs.r1.released.nextRetryAt - env.now());
  await harness.waitForTask(stopRes.taskId, ctx);
  const finalDoc = await harness.snapshot(workflows.doc, ctx);
  assert.equal(finalDoc.runs.r1.run.status, "stopped");
  assert.equal(finalDoc.runs.r1.released.done, true);
  assert.equal(finalDoc.runs.r1.commands["stop-btn-1"].status, "done");
  assert.ok(env.posts.some(p => p.kind === "stopped" && p.text.includes("UI stop cleanup done.")));
});

// ============================================================================
// Round-2 Review Findings + Dispatch Integration Ordering
// ============================================================================

test("Ordering: host.post and host.verifyPerson scanning entries never hit ReadAfterWrite (including recover and terminal+release posts)", async t => {
  const postScans = [];
  let verifyScans = 0;
  let holdReady;
  const readyWaiting = new Promise(resolve => { holdReady = resolve; });
  let blockReady = true;
  let coderStep = 0;

  const def = {
    description: "Scan entries in post and verifyPerson",
    steps: [
      { first: { agent: "coder" } },
      { second: { agent: "code-reviewer" } },
    ],
  };

  const makeOpts = () => ({
    async readyAgent({ context: rctx }) {
      if (blockReady) {
        blockReady = false;
        holdReady();
        await new Promise((_r, reject) => rctx.abortSignal?.addEventListener("abort", () => reject(new Error("closed")), { once: true }));
      }
    },
    async post(run, effect, pctx) {
      // Every single host.post scans entries (a table read!) BEFORE appending its own entry (a table write).
      const scanned = await pctx.tx.scanEntries({ conversationId: pctx.conversationId, order: "descending" }, 10);
      postScans.push({ kind: effect.kind, key: pctx.key, seen: scanned.items.length });
      const entry = await pctx.tx.appendEntry(PostEntry, pctx.conversationId, {
        data: { runId: run.id, kind: effect.kind, text: effect.text, key: pctx.key },
      });
      return entry.id;
    },
    async verifyPerson({ tx, conversationId, pausedAt }) {
      verifyScans++;
      const { items } = await tx.scanEntries({ conversationId, minEntryId: (pausedAt?.entryId ?? 0) + 1, order: "descending" }, 20);
      for (const e of items) if (PersonMsg.is(e) && e.data?.actor === "person") {
        return { by: { kind: "person", id: e.data.id }, words: textOf(e.model?.[0]), entryId: e.id };
      }
      return undefined;
    },
    async release() { return { report: "Released with report." }; },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "message_workflow") return "answered";
        if (tool === "stop_workflow") return "stopped";
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Scan test" }];
        if (last.includes("Resume")) return ["message_workflow", { run: "r1", message: "Go ahead." }];
        if (last.includes("Stop")) return ["stop_workflow", { run: "r1" }];
        return "ok";
      }
      if (role === "coder") {
        coderStep++;
        return ["finish_step", { result: "done", summary: `Coder ok #${coderStep}` }];
      }
      return ["finish_step", { result: "blocked", summary: "Hold for stop" }];
    },
  });

  const env = await createEnv(t, makeOpts());
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  await readyWaiting;

  // Kill WorkflowRunTask to exercise recover() calling host.post before tx.createTask!
  const deadTaskId = (await harness.snapshot(workflows.doc, ctx)).runs.r1.taskId;
  await env.current.close();
  const sKill = await openNodeSqliteStorage(env.dbPath);
  const hKill = await durable.Harness.open(sKill, { models: createModels(), registry: durable.createRegistry(), now: () => env.now(), onWake: () => {} }, ctx);
  await hKill.abortTask(deadTaskId, ctx);
  await hKill.waitForTask(deadTaskId, ctx);
  await hKill.close(ctx);
  sKill.close();

  ({ harness, workflows } = await env.reopen(makeOpts()));
  assert.deepEqual(await workflows.recover(harness, ctx), ["r1"]);
  const afterRecover = await harness.snapshot(workflows.doc, ctx);
  assert.equal(afterRecover.runs.r1.hookError, undefined, "recover() host.post must succeed on first commit with zero ReadAfterWrite");
  assert.equal(afterRecover.runs.r1.lastError, undefined);

  // Person answers (exercises verifyPerson scanning entries) -> coder finishes (progress post) -> reviewer pauses (paused post)
  await env.say(await env.root(), "Resume");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused" && s.runs.r1.run.paused.step === "second", "second paused");

  // Stop (exercises BOTH "stopped" post AND "Released with report." post, each in its own clean commit!)
  await env.say(await env.root(), "Stop");
  const final = await harness.snapshot(workflows.doc, ctx);
  assert.equal(final.runs.r1.run.status, "stopped");
  assert.equal(final.runs.r1.released.done, true);
  assert.equal(final.runs.r1.lastError, undefined, "no post should fail with ReadAfterWrite");
  assert.ok(verifyScans >= 1);
  assert.ok(postScans.some(p => p.kind === "paused"));
  assert.ok(postScans.some(p => p.kind === "progress"));
  assert.ok(postScans.some(p => p.kind === "stopped"));
  assert.ok(postScans.some(p => p.key === "r1:release"));
});

test("Round-2 Defect 1: stop queued after action task ended without result still calls confirm() and records landed merge", async t => {
  let mergeLanded = false;
  let crashResolve;
  const crashReady = new Promise(resolve => { crashResolve = resolve; });
  let confirmCalls = 0;

  const def = {
    description: "Dead action + stop",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { merge: { action: "repo.merge", uses: "change" } },
    ],
  };

  const makeOpts = (shouldCrash) => ({
    async handOver() { return { revision: "c1" }; },
    actions: {
      "repo.merge": {
        async run(_input, actx) {
          await actx.saveJobId("push-1");
          mergeLanded = true;
          if (shouldCrash) {
            crashResolve();
            await new Promise((_r, reject) => actx.signal.addEventListener("abort", () => reject(new Error("crash")), { once: true }));
          }
          return { type: "done", summary: "Merged c1" };
        },
        async confirm(_input, actx) {
          confirmCalls++;
          return mergeLanded ? { type: "done", summary: `Merged ${actx.revisions.change} (confirmed on stop)` } : "not_started";
        },
      },
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Merge" }];
      return ["finish_step", { result: "done", summary: "Ready c1" }];
    },
  });

  const env = await createEnv(t, makeOpts(true));
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  await crashReady;

  const actionTaskId = (await harness.snapshot(workflows.doc, ctx)).runs.r1.activeStep.taskId;
  await env.current.close();

  // Kill WorkflowActionTask as "orphaned" (no result!) while external merge already landed!
  const sKill = await openNodeSqliteStorage(env.dbPath);
  const hKill = await durable.Harness.open(sKill, { models: createModels(), registry: durable.createRegistry(), now: () => env.now(), onWake: () => {} }, ctx);
  await hKill.abortTask(actionTaskId, ctx);
  await hKill.waitForTask(actionTaskId, ctx);
  await hKill.close(ctx);
  sKill.close();

  // Reopen and queue a stop BEFORE resuming WorkflowRunTask so cancel path handles the dead action task!
  ({ harness, workflows } = await env.reopen(makeOpts(false)));
  const stopRes = await harness.commit(tx => workflows.stop(tx, { runId: "r1", callKey: "stop-dead-action" }), ctx);
  harness.resume();
  await harness.waitForTask(stopRes.taskId, ctx);

  const final = await harness.snapshot(workflows.doc, ctx);
  assert.equal(final.runs.r1.run.status, "stopped");
  assert.equal(confirmCalls, 1, "cancel path must call confirm() via resolveEndedAction");
  assert.equal(final.runs.r1.run.results.merge?.summary, "Merged c1 (confirmed on stop)");
  assert.ok(env.posts.some(p => p.kind === "stopped" && p.text.includes("Stopped after merge ended: Merged c1 (confirmed on stop)")));
});

test("Round-2 Defect 2: stale cancel effect does not loop forever when release fails and task is recovered", async t => {
  let failRelease = true;
  const def = { description: "Stale cancel + release fail", steps: [{ work: { agent: "coder" } }] };

  const makeOpts = () => ({
    async release() {
      if (failRelease) throw new Error("temp release error");
      return { report: "Released after recover." };
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Work" }];
      return ["finish_step", { result: "blocked", summary: "Paused" }];
    },
  });

  const env = await createEnv(t, makeOpts());
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "paused");

  // Stop the run; release fails once and sleeps
  const stopRes = await harness.commit(tx => workflows.stop(tx, { runId: "r1", callKey: "stop-1" }), ctx);
  const failedRel = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.attempts === 1, "release failed once");
  assert.equal(failedRel.runs.r1.pendingEffects.some(e => e.effect.type === "cancel"), false, "no stale cancel effect may remain");

  // Even if a stale cancel were somehow present and WorkflowRunTask was killed & recreated via recover(), release completes cleanly!
  await harness.commit(async tx => {
    const saved = (await tx.doc(workflows.doc)).runs.r1;
    saved.pendingEffects.push({ key: "r1:stale-cancel", effect: { type: "cancel", turn: 1 } });
  }, ctx);
  await env.current.close();
  const sKill = await openNodeSqliteStorage(env.dbPath);
  const hKill = await durable.Harness.open(sKill, { models: createModels(), registry: durable.createRegistry(), now: () => env.now(), onWake: () => {} }, ctx);
  await hKill.abortTask(stopRes.taskId, ctx);
  await hKill.waitForTask(stopRes.taskId, ctx);
  await hKill.close(ctx);
  sKill.close();

  failRelease = false;
  ({ harness, workflows } = await env.reopen(makeOpts()));
  assert.deepEqual(await workflows.recover(harness, ctx), ["r1"]);
  harness.resume();
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.done === true, "recovered release completed");
  assert.equal(doneDoc.runs.r1.run.status, "stopped");
  assert.equal(doneDoc.runs.r1.pendingEffects.length, 0);
});

test("Round-2 Defect 3: host.post that writes an entry then throws rolls back so retry never duplicates the entry", async t => {
  let postAttempts = 0;
  const def = { description: "Partial post rollback", steps: [{ work: { agent: "coder" } }] };

  const env = await createEnv(t, {
    async post(run, effect, pctx) {
      postAttempts++;
      // Write entry FIRST, then throw on attempt 1! Without commit rollback, this entry would be committed and duplicated!
      const entry = await pctx.tx.appendEntry(PostEntry, pctx.conversationId, {
        data: { runId: run.id, kind: effect.kind, text: effect.text, key: pctx.key, attempt: postAttempts },
      });
      if (postAttempts === 1) throw new Error("post blew up after appending entry");
      return entry.id;
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Rollback post" }];
      return ["finish_step", { result: "done", summary: "All done." }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.root();
  await env.say(root, "Go");

  // Drive virtual clock past post retry backoff until finished
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const snap = await harness.snapshot(workflows.doc, ctx);
    if (snap?.runs?.r1?.run.status === "finished" && snap.runs.r1.released?.done) break;
    const w = harness.wake();
    if (!w.active && w.at !== undefined && w.at > env.now()) env.advance(w.at - env.now());
    else await new Promise(r => setImmediate(r));
  }

  const final = await harness.snapshot(workflows.doc, ctx);
  assert.equal(final.runs.r1.run.status, "finished");
  assert.equal(final.runs.r1.released.done, true);
  // 1-step run emits 2 distinct posts (progress + finished); attempt 1 (progress) threw & rolled back, then attempt 2 (progress) and attempt 3 (finished) succeeded!
  assert.equal(postAttempts, 3, "post should fail once on progress, succeed on retry, then post finished");

  // Inspect actual SQLite transcript entries: the rolled-back attempt 1 entry MUST NOT EXIST!
  const { items } = await root.entries({ order: "ascending" }, 50, undefined, ctx);
  const postEntries = items.filter(e => PostEntry.is(e));
  assert.equal(postEntries.length, 2, "failed post must roll back its partial entry so each post appears exactly once");
  assert.deepEqual(postEntries.map(e => [e.data.kind, e.data.attempt]), [["progress", 2], ["finished", 3]]);
});

test("verifyPerson carries person's exact words before agent's note and prevents reusing the same person message", async t => {
  const stepPrompts = [];
  const toolReplies = [];
  let pauseCount = 0;
  let lastPersonEntry = null;
  const def = { description: "Two pauses", steps: [{ work: { agent: "coder" } }] };

  const env = await createEnv(t, {
    // Deliberately omit returning an entryId from host.post so pausedAt has no entryId — proves lastAnsweredEntryId still blocks reuse!
    async post(run, effect, pctx) {
      await pctx.tx.appendEntry(PostEntry, pctx.conversationId, { data: { kind: effect.kind, text: effect.text } });
    },
    async verifyPerson({ tx, conversationId, pausedAt }) {
      const since = pausedAt?.entryId ?? 0;
      const { items } = await tx.scanEntries({ conversationId, minEntryId: since + 1, order: "descending" }, 50);
      for (const entry of items) {
        if (PersonMsg.is(entry) && entry.data?.actor === "person") {
          lastPersonEntry = entry;
          return { by: { kind: "person", id: entry.data.id }, words: textOf(entry.model?.[0]), entryId: entry.id };
        }
      }
      // Even if a buggy host tried to return the old entry again without respecting pausedAt, durable-tools must refuse it!
      if (lastPersonEntry) {
        return { by: { kind: "person", id: "p1" }, words: textOf(lastPersonEntry.model?.[0]), entryId: lastPersonEntry.id };
      }
      return undefined;
    },
    brain({ role, last, tool, isError }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "message_workflow") {
          toolReplies.push({ isError, last });
          return isError ? "need newer answer" : "passed on";
        }
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Check words" }];
        if (last.includes("Ship to eu-west-1")) return ["message_workflow", { run: "r1", message: "User picked EU region." }];
        if (last.includes("Try reusing")) return ["message_workflow", { run: "r1", message: "Trying without new person msg." }];
        if (last.includes("Confirm prod")) return ["message_workflow", { run: "r1", message: "User confirmed production." }];
        return "ok";
      }
      stepPrompts.push(last);
      pauseCount++;
      if (pauseCount === 1) return ["finish_step", { result: "blocked", summary: "Which region?" }];
      if (pauseCount === 2) return ["finish_step", { result: "blocked", summary: "Confirm production?" }];
      return ["finish_step", { result: "done", summary: "Deployed." }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.root();
  await env.say(root, "Start");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "pause 1");

  // Answer pause 1 with person's exact words
  await env.say(root, "Ship to eu-west-1 only, never us-east-1.");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused" && s.runs.r1.run.paused.reason.includes("Confirm production"), "pause 2");

  // Verify step prompt received person's exact words FIRST, clearly labelled, followed by agent's note!
  assert.match(stepPrompts[1], /Person's message:\nShip to eu-west-1 only, never us-east-1\.\n\nAgent's note:\nUser picked EU region\./);

  // Bot tries to answer pause 2 without a newer person message (verifyPerson returns the already-used entry!) -> MUST be refused!
  const botSub = await root.submit({
    type: "input", content: "Try reusing", entry: { kind: PersonMsg.kind, data: { actor: "bot", id: "bot-1" } },
  }, ctx);
  await botSub.wait(ctx);
  assert.equal(toolReplies.at(-1).isError, true, "reusing the same person message for a second pause must be refused");
  assert.match(toolReplies.at(-1).last, /already used|newer message/i);

  // Newer person message IS accepted and finishes the run!
  await env.say(root, "Confirm prod yes.");
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "finished");
  assert.equal(doneDoc.runs.r1.run.results.work.summary, "Deployed.");
  assert.match(stepPrompts[2], /Person's message:\nConfirm prod yes\.\n\nAgent's note:\nUser confirmed production\./);
});

// ============================================================================
// Round-3 Review Findings + readyAgent cwd
// ============================================================================

test("readyAgent receives the prepared cwd from prepareAgent, also after a restart", async t => {
  const seen = [];
  let block = true;
  let readyEntered;
  const readyWaiting = new Promise(resolve => { readyEntered = resolve; });
  const def = { description: "Ready cwd", steps: [{ work: { agent: "coder" } }] };

  const makeOpts = () => ({
    async prepareAgent() { return { cwd: "/worktrees/run-xyz/work" }; },
    async readyAgent({ role, cwd, conversationId, context: rctx }) {
      seen.push({ role, cwd, hasConv: typeof conversationId === "number" });
      if (block) {
        readyEntered();
        await new Promise((_r, reject) => rctx.abortSignal?.addEventListener("abort", () => reject(new Error("closed")), { once: true }));
      }
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Check cwd" }];
      return ["finish_step", { result: "done", summary: "Done." }];
    },
  });

  const env = await createEnv(t, makeOpts());
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  await readyWaiting;
  assert.deepEqual(seen, [{ role: "coder", cwd: "/worktrees/run-xyz/work", hasConv: true }]);

  block = false;
  ({ harness, workflows } = await env.reopen(makeOpts()));
  harness.resume();
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "finished");
  assert.deepEqual(seen, [
    { role: "coder", cwd: "/worktrees/run-xyz/work", hasConv: true },
    { role: "coder", cwd: "/worktrees/run-xyz/work", hasConv: true },
  ]);
});

test("Round-3 Defect 1: recover() rescues a run task stuck in completing while its wake gate sleeps", async t => {
  let actionDone;
  const actionWaiting = new Promise(resolve => { actionDone = resolve; });
  let releaseAction;
  const actionContinue = new Promise(resolve => { releaseAction = resolve; });
  const def = {
    description: "Completing run task with sleeping gate",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { qualify: { action: "ci.qualify", uses: "change" } },
    ],
  };

  const makeOpts = (restartLimit = 10, holdAction = false) => ({
    restartLimit,
    async handOver() { return { revision: "c1" }; },
    actions: {
      "ci.qualify": {
        async run() {
          if (holdAction) {
            actionDone();
            await actionContinue;
          }
          return { type: "done", summary: "CI passed" };
        },
        async confirm() { return { type: "done", summary: "CI confirmed" }; },
      },
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Test completing" }];
      return ["finish_step", { result: "done", summary: "Coded c1" }];
    },
  });

  const env = await createEnv(t, makeOpts(10, true));
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  await actionWaiting;

  // Wait until WorkflowGateTask is sleeping and WorkflowRunTask is waiting on [actionTask, gateTask].
  const snap1 = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.activeStep?.kind === "action" && s.runs.r1.activeStep.gateTaskId !== undefined, "gate created");
  const runTaskId = snap1.runs.r1.taskId;
  const gateTaskId = snap1.runs.r1.activeStep.gateTaskId;

  // Now hold confirm/runTask after action finishes by taking an UNCLEAN SQLite snapshot right while WorkflowRunTask is running!
  // Let action finish, wait until WorkflowRunTask is reserved (running) on the commit that settles/retires gate,
  // or simpler: take an unclean SQLite copy while WorkflowActionTask finishes -> WorkflowRunTask wakes and is `running`!
  let snapshotTaken = false;
  const crashCopy = join(env.dir, "crash.sqlite");
  let runningCaptured;
  const runningPromise = new Promise(resolve => { runningCaptured = resolve; });
  const obs = harness.observeCommits({
    advance(pub) {
      if (snapshotTaken) return;
      for (const c of pub.changes) {
        if (c.type === "task" && c.value.id === runTaskId && c.value.state.status === "running") {
          // Snapshot the SQLite files (including -wal/-shm) synchronously at the exact commit WorkflowRunTask wakes!
          snapshotTaken = true;
          copySqliteSync(env.dbPath, crashCopy);
          runningCaptured();
        }
      }
    },
    end() {},
  });
  releaseAction();
  await runningPromise;
  obs.detach();
  await env.current.close();
  copySqliteSync(crashCopy, env.dbPath);

  // Reopen with restartLimit: 1 and snapshot on the exact commit Pi Durable writes `completing` for WorkflowRunTask
  // (before the cascade retires the sleeping gate)!
  ({ harness, workflows } = await env.reopen(makeOpts(1, false)));
  const completingCopy = join(env.dir, "completing.sqlite");
  let completingCaptured;
  const completingPromise = new Promise(resolve => { completingCaptured = resolve; });
  const obs2 = harness.observeCommits({
    advance(pub) {
      for (const c of pub.changes) {
        if (c.type === "task" && c.value.id === runTaskId && c.value.state.status === "completing") {
          copySqliteSync(env.dbPath, completingCopy);
          completingCaptured();
        }
      }
    },
    end() {},
  });
  harness.resume();
  await completingPromise;
  obs2.detach();
  await env.current.close();
  copySqliteSync(completingCopy, env.dbPath);

  // Reopen into the exact `completing` + sleeping-gate state and call recover() BEFORE resume():
  ({ harness, workflows } = await env.reopen(makeOpts(10, false)));
  const rec = await harness.getTask(runTaskId, ctx);
  assert.equal(rec?.state.status, "completing", `expected WorkflowRunTask to be in completing, got ${rec?.state.status}`);
  assert.equal((await harness.getTask(gateTaskId, ctx))?.state.status, "sleeping", "gate should still be sleeping");

  // The process dies again right after recover() has replaced the task. Nobody would look for the old gate later.
  const replaced = async () => (await harness.snapshot(workflows.doc, ctx)).runs.r1.taskId !== runTaskId;
  const alive = async () => { if (await replaced()) throw new Error("the process died"); };
  const dying = {
    snapshot: async (...args) => { await alive(); return harness.snapshot(...args); },
    getTask: async (...args) => { await alive(); return harness.getTask(...args); },
    commit: async (...args) => { await alive(); return harness.commit(...args); },
  };
  await workflows.recover(dying, ctx).catch(error => assert.match(error.message, /the process died/));
  assert.ok(await replaced());

  assert.deepEqual(await workflows.recover(harness, ctx), [], "the run has a live task again");
  harness.resume();
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "recovered from completing");
  assert.equal(doneDoc.runs.r1.run.results.qualify.summary, "CI passed");
  // Old completing task must now have drained to terminal because its gate was retired!
  await harness.waitForTask(gateTaskId, { ...ctx, abortSignal: AbortSignal.timeout(4_000) });
  await harness.waitForTask(runTaskId, { ...ctx, abortSignal: AbortSignal.timeout(4_000) });
});

test("Round-3 Defect 2: native abort of WorkflowRunTask never re-runs host.release or drops stopped post", async t => {
  let releaseCalls = 0;
  let failStoppedPost = true;
  let postFailedResolve;
  const postFailedOnce = new Promise(resolve => { postFailedResolve = resolve; });
  const def = { description: "Native abort during post retry", steps: [{ work: { agent: "coder" } }] };

  const makeOpts = () => ({
    async release() {
      releaseCalls++;
      return { report: "Cleaned once." };
    },
    async post(run, effect, pctx) {
      if (effect.kind === "stopped" && failStoppedPost) {
        failStoppedPost = false;
        postFailedResolve();
        throw new Error("transient post failure");
      }
      const entry = await pctx.tx.appendEntry(PostEntry, pctx.conversationId, {
        data: { runId: run.id, kind: effect.kind, text: effect.text, key: pctx.key },
      });
      env.posts.push({ runId: run.id, kind: effect.kind, text: effect.text, key: pctx.key });
      return entry.id;
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Test native abort" }];
      return ["finish_step", { result: "blocked", summary: "Paused" }];
    },
  });

  const env = await createEnv(t, makeOpts());
  const { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "paused");

  // Stop the run: host.release runs ONCE (cleaned=true), then "stopped" post fails and enters retry sleep!
  const stopRes = await harness.commit(tx => workflows.stop(tx, { runId: "r1", callKey: "stop-1" }), ctx);
  await postFailedOnce;
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.cleaned === true && s.runs.r1?.released?.done === false, "cleaned and sleeping for post retry");
  assert.equal(releaseCalls, 1);

  // Now natively abort WorkflowRunTask (e.g. Conversation.abort({ background: true }) or abortTask)!
  await harness.abortTask(stopRes.taskId, ctx);
  await harness.waitForTask(stopRes.taskId, ctx);
  assert.equal(releaseCalls, 1, "native abort MUST NOT re-run host.release after it already succeeded");

  // recover() resumes the single unified release/post path -> posts "stopped" and finishes without re-running host.release!
  assert.deepEqual(await workflows.recover(harness, ctx), ["r1"]);
  harness.resume();
  const finalDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.released?.done === true, "post succeeded after recover");
  assert.equal(releaseCalls, 1, "host.release must still have run exactly once");
  assert.equal(finalDoc.runs.r1.run.status, "stopped");
  assert.ok(env.posts.some(p => p.kind === "stopped" && p.text.includes("Stopped.")));
  assert.ok(env.posts.some(p => p.kind === "stopped" && p.text.includes("Cleaned once.")));
});

test("Round-3 Defect 3: saveJobId inside confirm() persists onto the active turn after action task ended", async t => {
  let crashResolve;
  const crashReady = new Promise(resolve => { crashResolve = resolve; });
  const confirmObservedJobIds = [];
  const def = {
    description: "Confirm saveJobId",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { qualify: { action: "ci.qualify", uses: "change" } },
    ],
  };

  const makeOpts = (shouldCrash) => ({
    async handOver() { return { revision: "c1" }; },
    actions: {
      "ci.qualify": {
        async run(_input, actx) {
          // Crash BEFORE calling saveJobId inside run()!
          if (shouldCrash) {
            crashResolve();
            await new Promise((_r, reject) => actx.signal.addEventListener("abort", () => reject(new Error("crash")), { once: true }));
          }
          return { type: "done", summary: "direct" };
        },
        async confirm(_input, actx) {
          confirmObservedJobIds.push(actx.jobId);
          if (!actx.jobId) {
            await actx.saveJobId("discovered-job-77");
            throw new Error("transient confirm timeout after discovering job id");
          }
          return { type: "done", summary: `Confirmed ${actx.jobId}` };
        },
      },
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Discover job" }];
      return ["finish_step", { result: "done", summary: "Coded c1" }];
    },
  });

  const env = await createEnv(t, makeOpts(true));
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Go");
  await crashReady;

  const actionTaskId = (await harness.snapshot(workflows.doc, ctx)).runs.r1.activeStep.taskId;
  await env.current.close();
  // Kill action task as orphaned so WorkflowRunTask's resolveEndedAction() calls confirm()!
  const sKill = await openNodeSqliteStorage(env.dbPath);
  const hKill = await durable.Harness.open(sKill, { models: createModels(), registry: durable.createRegistry(), now: () => env.now(), onWake: () => {} }, ctx);
  await hKill.abortTask(actionTaskId, ctx);
  await hKill.waitForTask(actionTaskId, ctx);
  await hKill.close(ctx);
  sKill.close();

  ({ harness, workflows } = await env.reopen(makeOpts(false)));
  harness.resume();
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const snap = await harness.snapshot(workflows.doc, ctx);
    if (snap?.runs?.r1?.run.status === "finished" && snap.runs.r1.released?.done) break;
    const w = harness.wake();
    if (!w.active && w.at !== undefined && w.at > env.now()) env.advance(w.at - env.now());
    else await new Promise(r => setImmediate(r));
  }
  const doneDoc = await harness.snapshot(workflows.doc, ctx);
  assert.equal(doneDoc.runs.r1.run.status, "finished");
  assert.deepEqual(confirmObservedJobIds, [undefined, "discovered-job-77"], "saveJobId inside confirm() must persist for the retry");
  assert.equal(doneDoc.runs.r1.run.results.qualify.summary, "Confirmed discovered-job-77");
});

test("a command that was saved when the run's task died is not reported as refused", async t => {
  const replies = [];
  const def = { description: "Interrupted command", steps: [{ work: { agent: "coder" } }] };
  let heard;
  const env = await createEnv(t, {
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "message_workflow") replies.push(last);
        if (tool) return "ok";
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Work" }];
        if (last.includes("Blue")) return ["message_workflow", { run: "r1", message: "Blue." }];
        return "ok";
      }
      if (last.includes("Blue")) { heard = last; return ["finish_step", { result: "done", summary: "Painted." }]; }
      return ["finish_step", { result: "blocked", summary: "Which color?" }];
    },
  });
  const { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  const paused = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "a pause");
  // Pi Durable ended the task, and nobody has called recover() yet.
  const dead = paused.runs.r1.taskId;
  await harness.abortTask(dead, ctx);
  await harness.waitForTask(dead, ctx);
  await harness.commit(async tx => {
    // As after a fault, which leaves no stop behind.
    const saved = (await tx.doc(workflows.doc)).runs.r1;
    saved.inbox = [];
    saved.commands = {};
  }, ctx);
  await env.say(await env.root(), "Blue please");
  assert.match(replies[0], /saved/i);
  assert.doesNotMatch(replies[0], /already/);
  assert.deepEqual(await workflows.recover(harness, ctx), ["r1"]);
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "the answer to count");
  assert.match(heard, /Blue please/);
});

const oneStep = { description: "One step", steps: [{ work: { agent: "coder" } }] };
const aborted = signal => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

test("an agent whose run task died has ended before its step goes on, and never reports for the next turn", async t => {
  let calls = 0;
  let handovers = 0;
  const env = await createEnv(t, {
    async handOver() {
      if (++handovers < 3) throw new Error("a passing failure");
      return { revision: `c${handovers}` };
    },
    async brain({ role, last, tool }, signal) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: { description: "One", artifacts: { change: "git.commit" }, steps: [{ work: { agent: "coder", produces: "change" } }] }, request: "Work" }];
      // An agent that is refused for ever would otherwise keep this process from ever reaching its timers.
      if (++calls > 20) return aborted(signal);
      return ["finish_step", { result: "done", summary: /Try (\d)/.exec(last)?.[0] ?? "Try 0" }];
    },
  });
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  // The second task that dies does not own the conversation, which the first one made, so Pi Durable leaves its agent working.
  for (const attempt of [1, 2]) {
    while (handovers < attempt || harness.wake().active) await new Promise(resolve => setImmediate(resolve));
    const { taskId } = (await harness.snapshot(workflows.doc, ctx)).runs.r1;
    await env.current.close();
    const storage = await openNodeSqliteStorage(env.dbPath);
    const bare = await durable.Harness.open(storage, { models: createModels(), registry: durable.createRegistry(), now: () => env.now(), onWake: () => {} }, ctx);
    await bare.abortTask(taskId, ctx);
    await bare.waitForTask(taskId, ctx);
    await bare.close(ctx);
    storage.close();
    ({ harness, workflows } = await env.reopen());
    await workflows.recover(harness, ctx);
    const { turn } = (await harness.snapshot(workflows.doc, ctx)).runs.r1.run.paused;
    await harness.commit(tx => workflows.answer(tx, { runId: "r1", turn, by: { kind: "person", id: "p1" }, message: `Try ${attempt}`, callKey: `a${attempt}` }), ctx);
    harness.resume();
    await waitForDoc(harness, workflows.doc, s => (s.runs.r1.activeStep?.admitted && s.runs.r1.run.turn === attempt + 1) || s.runs.r1.run.status === "finished", `try ${attempt} to start`);
  }
  env.advance(5_000);
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.run.status === "finished", "the last try");
  assert.equal(runs.r1.run.results.work.summary, "Try 2");
  assert.equal(calls, 3);
});

test("a message that arrives as the agent ends its turn without finish_step keeps the step open", async t => {
  let answering;
  const nearlyDone = new Promise(resolve => { answering = resolve; });
  let goOn;
  const held = new Promise(resolve => { goOn = resolve; });
  const env = await createEnv(t, {
    async brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool) return "ok";
        return last.includes("Start") ? ["start_workflow", { definition: oneStep, request: "Work" }] : ["message_workflow", { run: "r1", message: "Also the tests" }];
      }
      if (last.includes("Also the tests")) return ["finish_step", { result: "done", summary: "With tests." }];
      answering();
      await held;
      return "I think that is all.";
    },
  });
  const { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  await nearlyDone;
  await env.say(await env.root(), "Tell it");
  goOn();
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.run.status !== "running", "the step");
  assert.equal(runs.r1.run.status, "finished", JSON.stringify(runs.r1.run.paused));
  assert.equal(runs.r1.run.results.work.summary, "With tests.");
});

test("a cleanup that keeps failing ends the run after a while and says what was left", async t => {
  let tries = 0;
  const replies = [];
  const options = {
    async release() { tries++; throw new Error("the disk is gone"); },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "stop_workflow") replies.push(last);
        if (tool) return "ok";
        return last.includes("Start") ? ["start_workflow", { definition: oneStep, request: "Work" }] : ["stop_workflow", { run: "r1" }];
      }
      return ["finish_step", { result: "blocked", summary: "?" }];
    },
  };
  const env = await createEnv(t, options);
  let { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "a pause");
  const began = env.now();
  env.say(await env.root(), "Stop it").catch(() => {});
  for (let attempt = 1; attempt < 6; attempt++) {
    const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.released?.attempts === attempt, `failure ${attempt}`);
    if (attempt === 3) { ({ harness, workflows } = await env.reopen()); harness.resume(); }
    env.advance(runs.r1.released.nextRetryAt - env.now());
  }
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.released?.done, "the end of the cleanup");
  await harness.waitForTask(runs.r1.taskId, ctx);
  await harness.waitForIdle(ctx);
  assert.equal(tries, 6);
  assert.ok(env.now() - began > 90_000 && env.now() - began < 180_000, `${env.now() - began} ms`);
  assert.equal(runs.r1.run.status, "stopped");
  const posts = env.posts.filter(post => post.kind === "stopped").map(post => post.text);
  assert.equal(posts.length, 2);
  assert.match(posts[1], /not cleaned up[\s\S]*the disk is gone/i);
  assert.match(replies.at(-1), /stopped[\s\S]*the disk is gone/);
});

/** Copy the session as it is now, and go on from that copy as if the process had died here. */
function crashPoint(env) {
  const copy = join(env.dir, "crash.sqlite");
  return {
    take: () => copySqliteSync(env.dbPath, copy),
    async reopen(options) { await env.current.close(); copySqliteSync(copy, env.dbPath); return env.open(options); },
  };
}

test("a message still queued when the step's conversation is aborted is worked on, and never strands the run", async t => {
  const heard = [];
  let working;
  const started = new Promise(resolve => { working = resolve; });
  const options = {
    async brain({ role, last, tool }, signal) {
      if (role === "coordinator") {
        if (tool) return "ok";
        return last.includes("Start") ? ["start_workflow", { definition: oneStep, request: "Work" }] : ["message_workflow", { run: "r1", message: last }];
      }
      heard.push(last);
      if (last.includes("Second")) return ["finish_step", { result: "done", summary: "Both read." }];
      if (last.includes("First")) return "Noted.";
      working();
      return aborted(signal);
    },
  };
  const env = await createEnv(t, options);
  let { harness, workflows } = await env.open();
  const point = crashPoint(env);
  await env.say(await env.root(), "Start");
  await started;
  await env.say(await env.root(), "First");
  await env.say(await env.root(), "Second");
  point.take();
  ({ harness, workflows } = await point.reopen());
  const { conversationId } = (await harness.snapshot(workflows.doc, ctx)).runs.r1.activeStep;
  await (await harness.conversation(conversationId, ctx)).abort(ctx);
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.run.status !== "running", "the step");
  assert.equal(runs.r1.run.status, "finished", JSON.stringify(runs.r1.run.paused));
  assert.deepEqual(heard.filter(text => /First|Second/.test(text)).map(text => /First|Second/.exec(text)[0]), ["First", "Second"]);
});

test("a step that is lost names the message nobody answered", async t => {
  let working;
  const started = new Promise(resolve => { working = resolve; });
  const env = await createEnv(t, {
    async brain({ role, last, tool }, signal) {
      if (role === "coordinator") {
        if (tool) return "ok";
        return last.includes("Start") ? ["start_workflow", { definition: oneStep, request: "Work" }] : ["message_workflow", { run: "r1", message: "Use the blue one" }];
      }
      working();
      return aborted(signal);
    },
  });
  const { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  await started;
  await env.say(await env.root(), "Tell it");
  const { conversationId } = (await harness.snapshot(workflows.doc, ctx)).runs.r1.activeStep;
  const step = await harness.conversation(conversationId, ctx);
  await step.abort(ctx);
  // The message was taken up. Aborting that too leaves nothing that could answer it.
  for (const end = Date.now() + 4_000; !(await harness.snapshot(durable.LiveDoc, conversationId, ctx)).run;) {
    assert.ok(Date.now() < end, "the message was never taken up");
    await new Promise(resolve => setImmediate(resolve));
  }
  await step.abort(ctx);
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.run.status !== "running", "the step");
  assert.equal(runs.r1.run.paused?.cause, "lost");
  assert.match(runs.r1.run.paused.reason, /Use the blue one/);
});

test("attach() revives a run whose task dies only after the session has resumed", async t => {
  let point;
  const env = await createEnv(t, {
    async prepareAgent({ context }) { if (point) { point.take(); point.reached(); await aborted(context.abortSignal); } },
    brain: ({ role, tool }) => role === "coordinator" ? tool ? "ok" : ["start_workflow", { definition: oneStep, request: "Work" }] : ["finish_step", { result: "done", summary: "Done." }],
  });
  await env.open();
  point = crashPoint(env);
  const reached = new Promise(resolve => { point.reached = resolve; });
  await env.say(await env.root(), "Start");
  await reached;
  const { harness, workflows } = await point.reopen({ restartLimit: 1 });
  point = undefined;
  const detach = await workflows.attach(harness, ctx);
  const dead = (await harness.snapshot(workflows.doc, ctx)).runs.r1.taskId;
  assert.notEqual((await harness.getTask(dead, ctx)).state.status, "terminal", "it is still alive when attach() has looked");
  harness.resume();
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.run.status === "paused", "the run to say what happened");
  assert.match(runs.r1.run.paused.reason, /cut off 1 times/);
  await harness.commit(tx => workflows.answer(tx, { runId: "r1", turn: runs.r1.run.paused.turn, by: { kind: "person", id: "p1" }, message: "Go on", callKey: "a" }), ctx);
  await waitForDoc(harness, workflows.doc, s => s.runs.r1.released?.done, "the end");
  detach();
});

test("messages behind an older input are read, however often the conversation is aborted before them", async t => {
  const heard = [];
  let atWork;
  const reached = {};
  const until = word => new Promise(resolve => { reached[word] = resolve; });
  const env = await createEnv(t, {
    async brain({ role, last, tool }, signal) {
      if (role === "coordinator") {
        if (tool) return "ok";
        return last.includes("Start") ? ["start_workflow", { definition: oneStep, request: "Work" }] : ["message_workflow", { run: "r1", message: last }];
      }
      const word = /older|First|Second/.exec(last)?.[0] ?? "brief";
      heard.push(word);
      if (word === "Second") return ["finish_step", { result: "done", summary: "All read." }];
      reached[word]?.();
      return aborted(signal);
    },
  });
  let { harness, workflows } = await env.open();
  const point = crashPoint(env);
  atWork = until("brief");
  await env.say(await env.root(), "Start");
  await atWork;
  const { conversationId } = (await harness.snapshot(workflows.doc, ctx)).runs.r1.activeStep;
  // Someone else wrote into the step's conversation first.
  await (await harness.conversation(conversationId, ctx)).submit({ type: "input", content: "older", whenBusy: "steer", onAbort: "keep" }, ctx);
  await env.say(await env.root(), "First");
  await env.say(await env.root(), "Second");
  point.take();
  atWork = until("brief");
  ({ harness, workflows } = await point.reopen());
  harness.resume();
  await harness.commit(() => {}, ctx);
  const step = await harness.conversation(conversationId, ctx);
  for (const next of ["older", "First"]) {
    const taken = until(next);
    await step.abort(ctx);
    await Promise.race([taken, new Promise((_resolve, reject) => setTimeout(reject, 3_000, new Error(`nobody read "${next}"`)).unref())]);
  }
  await step.abort(ctx);
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.run.status !== "running", "the step");
  assert.equal(runs.r1.run.status, "finished", JSON.stringify(runs.r1.run.paused));
  assert.deepEqual([...new Set(heard)], ["brief", "older", "First", "Second"]);
});

const checking = { description: "One action", steps: [{ check: { action: "ci.qualify" } }] };
const starts = definition => ({ role, last, tool }) => role === "coordinator" && !tool && last.includes("Start") ? ["start_workflow", { definition, request: "Work" }] : "ok";
const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };

test("a run whose tasks keep dying is paused with the reason, and still takes an answer and a stop", async t => {
  let reads = 0;
  let broken = true;
  const env = await createEnv(t, {
    actions: { get "ci.qualify"() { reads++; if (broken) throw new Error("a broken host"); return { run: async () => ({ type: "done", summary: "Checked." }), confirm: async () => "not_started" }; } },
    brain: starts(checking),
  });
  const { harness, workflows } = await env.open();
  const detach = await workflows.attach(harness, ctx);
  await env.say(await env.root(), "Start one");
  await env.say(await env.root(), "Start two");
  const { runs } = await waitForDoc(harness, workflows.doc, s => ["r1", "r2"].every(id => s.runs[id]?.run.status === "paused"), "both to pause");
  assert.equal(runs.r1.run.paused.cause, "lost");
  assert.match(runs.r1.run.paused.reason, /a broken host/);
  assert.equal(env.posts.filter(post => post.kind === "paused").length, 2);
  const before = reads;
  await settle();
  assert.equal(reads, before, "nothing tries on");
  broken = false;
  const by = { kind: "person", id: "p1" };
  await harness.commit(tx => workflows.answer(tx, { runId: "r1", turn: runs.r1.run.paused.turn, by, message: "Fixed", callKey: "a" }), ctx);
  await harness.commit(tx => workflows.stop(tx, { runId: "r2", callKey: "s" }), ctx);
  const ended = await waitForDoc(harness, workflows.doc, s => ["r1", "r2"].every(id => s.runs[id].released?.done), "both to end");
  assert.deepEqual([ended.runs.r1.run.status, ended.runs.r2.run.status], ["finished", "stopped"]);
  detach();
});

test("a run that is stopped, or cleaned up, by tasks that keep dying still ends and says so", async t => {
  for (const [broken, stop] of [[{ get release() { throw new Error("a broken host"); } }, false], [{ get actions() { throw new Error("a broken host"); } }, true]]) {
    const env = await createEnv(t, { broken, ...(stop ? {} : { actions: { "ci.qualify": { run: async () => ({ type: "done", summary: "Checked." }), confirm: async () => "not_started" } } }), brain: starts(checking) });
    const { harness, workflows } = await env.open();
    const detach = await workflows.attach(harness, ctx);
    await env.say(await env.root(), "Start");
    if (stop) await harness.commit(tx => workflows.stop(tx, { runId: "r1", callKey: "s" }), ctx);
    const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1.released?.done, "the end");
    assert.equal(runs.r1.run.status, stop ? "stopped" : "finished");
    if (!stop) assert.match(env.posts.at(-1).text, /not cleaned up[\s\S]*a broken host/);
    detach();
  }
});

test("a run that ends in its last revival is not reported as failing", async t => {
  let deaths = 0;
  const env = await createEnv(t, {
    broken: { get release() { if (++deaths <= 5) throw new Error("a broken host"); return undefined; } },
    actions: { "ci.qualify": { run: async () => ({ type: "done", summary: "Checked." }), confirm: async () => "not_started" } },
    brain: starts(checking),
  });
  const { harness, workflows } = await env.open();
  const detach = await workflows.attach(harness, ctx);
  await env.say(await env.root(), "Start");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1.released?.done, "the end");
  await settle();
  const { runs } = await harness.snapshot(workflows.doc, ctx);
  assert.equal(deaths, 6);
  assert.equal(runs.r1.lastError, undefined);
  assert.ok(!env.posts.some(post => /not cleaned up/.test(post.text)));
  detach();
});

test("an agent that is spoken to after its step has ended stops when finish_step is refused", async t => {
  let calls = 0;
  const env = await createEnv(t, {
    brain({ role, tool }, signal) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: { description: "Two", steps: [{ work: { agent: "coder" } }, { check: { agent: "code-reviewer" } }] }, request: "Work" }];
      if (role === "code-reviewer") return ["finish_step", { result: "blocked", summary: "?" }];
      return ++calls > 10 ? aborted(signal) : ["finish_step", { result: "done", summary: "Done." }];
    },
  });
  const { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "the second step to pause");
  await env.say(await harness.conversation(runs.r1.conversations.work, ctx), "By the way");
  assert.equal(calls, 2);
});

test("a run that waits for a message to be answered needs no process while the agent's tool is parked", async t => {
  const env = await createEnv(t, {
    async handOver() { throw new Error("a passing failure"); },
    async brain({ role, last, tool }, signal) {
      if (role === "coordinator") {
        if (tool) return "ok";
        return last.includes("Start") ? ["start_workflow", { definition: { description: "One", artifacts: { change: "git.commit" }, steps: [{ work: { agent: "coder", produces: "change" } }] }, request: "Work" }] : ["message_workflow", { run: "r1", message: "Tell it" }];
      }
      return last.includes("Tell it") ? ["finish_step", { result: "done", summary: "Read." }] : aborted(signal);
    },
  });
  const { harness, workflows } = await env.open();
  await env.say(await env.root(), "Start");
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.activeStep?.admitted, "the step");
  await env.say(await env.root(), "Message");
  await (await harness.conversation(runs.r1.activeStep.conversationId, ctx)).abort(ctx);
  await settle();
  const wake = harness.wake();
  assert.equal(wake.active, false);
  assert.ok(wake.at > env.now(), "only the parked tool has a time to wake at");
});
