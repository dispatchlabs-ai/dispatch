import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import * as durable from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createWorkflows } from "../dist/durable.js";
import { planOf } from "../dist/index.js";
import { catalog, coding, policy, without } from "./support.mjs";

const ctx = BACKGROUND_CONTEXT;
const modelRef = { provider: "faux", modelId: "faux-1" };

const PersonMsg = durable.defineEntry("test.person-msg");
const PostEntry = durable.defineEntry("test.workflow-post");

function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).filter(part => part.type === "text").map(part => part.text).join("\n");
}

function makeResponse(reply) {
  if (typeof reply === "string") return fauxAssistantMessage(reply);
  if (Array.isArray(reply) && Array.isArray(reply[0])) {
    return fauxAssistantMessage(reply.map(call => fauxToolCall(...call)), { stopReason: "toolUse" });
  }
  return fauxAssistantMessage(fauxToolCall(...reply), { stopReason: "toolUse" });
}

/**
 * Event-driven wait on a durable document (no fixed sleeps; timer is only a failure guard).
 */
async function waitForDoc(harness, doc, predicate, label, timeoutMs = 10_000) {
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

/**
 * Open a real Harness over a SQLite file, with scripted faux models and a customizable WorkflowHost.
 * Calling `reopen()` closes the Harness and SQLite storage and opens a fresh Harness on the same file.
 */
async function createTestEnv(t, options = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "dispatch-workflow-durable-")));
  const dbPath = join(dir, "session.sqlite");
  let clock = options.startTime ?? 1_000_000;
  let current = null;
  const posts = [];
  const reports = [];

  t.after(async () => {
    if (current) {
      await current.close();
      current = null;
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function open(overrides = {}) {
    const brain = overrides.brain ?? options.brain;
    const extraExtensions = overrides.extraExtensions ?? options.extraExtensions ?? [];
    const coordinatorExtensions = overrides.coordinatorExtensions ?? options.coordinatorExtensions ?? [];
    const roleExtensions = overrides.roleExtensions ?? options.roleExtensions ?? {};
    const onCommit = overrides.onCommit ?? options.onCommit;

    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    const answer = async (context, callOptions) => {
      faux.appendResponses([answer]);
      const system = JSON.stringify(context.messages.filter(m => m.role === "system"));
      const roleMatch = /ROLE:([a-z0-9-]+)/.exec(system);
      const role = roleMatch ? roleMatch[1] : "coordinator";
      const nonSystem = context.messages.filter(m => m.role !== "system");
      const last = nonSystem.at(-1);
      const reply = await brain({
        role,
        system,
        messages: nonSystem,
        last: textOf(last),
        lastMessage: last,
        tool: last?.role === "toolResult" ? last.toolName : undefined,
        isError: last?.role === "toolResult" ? Boolean(last.isError) : false,
      }, callOptions?.signal);
      return makeResponse(reply);
    };
    faux.setResponses([answer]);
    const models = createModels();
    models.setProvider(faux.provider);

    const hostConfig = {
      namespace: "test",
      catalog: overrides.catalog ?? options.catalog ?? catalog,
      workflows: overrides.workflows ?? options.workflows ?? { coding },
      ...(overrides.target ?? options.target ? { target: overrides.target ?? options.target } : {}),
      ...(overrides.limits ?? options.limits ? { limits: overrides.limits ?? options.limits } : {}),
      author: overrides.author ?? options.author ?? (() => ({ kind: "agent", role: "coordinator" })),
      prepareAgent: overrides.prepareAgent ?? options.prepareAgent,
      async configureAgent({ tx, role, conversationId, cwd, stepExtension }) {
        const extras = roleExtensions[role] ?? [];
        await durable.configure(tx, conversationId, {
          model: modelRef,
          instructions: `ROLE:${role}`,
          extensions: [stepExtension, ...extras],
          ...(cwd ? { cwd } : {}),
        });
      },
      readyAgent: overrides.readyAgent ?? options.readyAgent,
      handOver: overrides.handOver ?? options.handOver,
      actions: overrides.actions ?? options.actions,
      waits: overrides.waits ?? options.waits,
      policy: overrides.policy ?? options.policy,
      async post(run, effect, { tx, conversationId, key }) {
        const entry = await tx.appendEntry(PostEntry, conversationId, {
          data: { runId: run.id, turn: effect.turn, kind: effect.kind, text: effect.text, key },
        });
        posts.push({ runId: run.id, conversationId, turn: effect.turn, kind: effect.kind, text: effect.text, key, entryId: entry.id });
        return entry.id;
      },
      release: overrides.release ?? options.release,
      verifyPerson: overrides.verifyPerson ?? options.verifyPerson ?? (async ({ tx, conversationId, pausedAt }) => {
        const since = pausedAt?.entryId ?? 0;
        const { items } = await tx.scanEntries({ conversationId, minEntryId: since + 1, order: "descending" }, 50);
        for (const entry of items) {
          if (PersonMsg.is(entry)) {
            const data = entry.data;
            if (data && typeof data === "object" && data.actor === "person" && typeof data.id === "string") {
              return { by: { kind: "person", id: data.id }, words: textOf(entry.model?.[0]), entryId: entry.id };
            }
          }
        }
        return undefined;
      }),
    };

    const workflows = createWorkflows(durable, hostConfig);
    const registry = durable.createRegistry();
    registry.install(workflows.extension);
    registry.install(workflows.stepExtension);
    for (const ext of extraExtensions) registry.install(ext);

    const storage = await openNodeSqliteStorage(dbPath);
    const harness = await durable.Harness.open(storage, {
      models,
      registry,
      now: () => clock,
      onWake: () => {},
      onReport: report => reports.push(report),
      settings: {
        extensions: [workflows.extension, ...coordinatorExtensions],
        restartLimit: 10,
      },
    }, ctx);

    let commitObs;
    if (onCommit) {
      commitObs = harness.observeCommits({
        advance: pub => onCommit(pub, { harness, workflows }),
        end: () => {},
      });
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      commitObs?.detach();
      await harness.close(ctx);
      storage.close();
    };

    current = { harness, storage, workflows, registry, coordinatorExtensions, close };
    return current;
  }

  async function reopen(overrides = {}) {
    if (current) {
      await current.close();
      current = null;
    }
    return open(overrides);
  }

  async function ensureCoordinator(conversationId) {
    const conv = conversationId !== undefined
      ? await current.harness.conversation(conversationId, ctx)
      : await current.harness.root(ctx, {
        agent: { model: modelRef, instructions: "ROLE:coordinator", extensions: [current.workflows.extension, ...current.coordinatorExtensions] },
      });
    assert.ok(conv, "coordinator conversation must exist");
    return conv;
  }

  async function sayAs(conv, text, actor = { actor: "person", id: "user-1" }) {
    const sub = await conv.submit({
      type: "input",
      content: text,
      entry: { kind: PersonMsg.kind, data: actor },
    }, ctx);
    return sub.wait(ctx);
  }

  return {
    dir,
    dbPath,
    posts,
    reports,
    now: () => clock,
    advanceClock: ms => { clock += ms; },
    setClock: ms => { clock = ms; },
    open,
    reopen,
    ensureCoordinator,
    sayAs,
    get current() { return current; },
  };
}

test("full coding workflow: handover problem, CI rejection, review rejection, exact commit merge and release", async t => {
  const seenRoles = [];
  const seenCwds = [];
  const actionCalls = [];
  const mergedCommits = [];
  let releaseCalls = 0;
  let commitSeq = 0;
  let dirtyOnce = true;

  const env = await createTestEnv(t, {
    async prepareAgent({ assignment, step, role, continuing }) {
      const cwd = step.checks
        ? `/checkouts/${assignment.inputs[step.checks]}`
        : `/workspaces/run-${assignment.step}`;
      seenCwds.push({ step: assignment.step, role, cwd, continuing });
      return { cwd };
    },
    async handOver({ step, artifact }) {
      if (step.name === "code" && dirtyOnce) {
        dirtyOnce = false;
        return { problem: "The worktree has uncommitted changes:\n M seat.js" };
      }
      if (artifact === "change") return { revision: `c${++commitSeq}` };
      if (artifact === "pr") return { revision: `pr1@c${commitSeq}` };
      return { problem: `Unknown artifact ${artifact}` };
    },
    actions: {
      "ci.qualify": {
        async run(input, actx) {
          actionCalls.push({ action: "ci.qualify", turn: actx.turn, rev: actx.revisions.change });
          if (actx.revisions.change === "c2") {
            return { type: "returned", cause: "failed", summary: "seat.test.js failed" };
          }
          return {
            type: "done",
            summary: `CI green on ${actx.revisions.change}`,
            data: { sig: `valid:${actx.revisions.change}` },
          };
        },
        async confirm() { return "unknown"; },
      },
      "repo.merge": {
        async run(_input, actx) {
          actionCalls.push({ action: "repo.merge", turn: actx.turn, rev: actx.revisions.change });
          mergedCommits.push(actx.revisions.change);
          return { type: "done", summary: `Merged ${actx.revisions.change}` };
        },
        async confirm() { return "unknown"; },
      },
    },
    policy(action) {
      if (action !== "repo.merge") return null;
      return {
        policy,
        artifact: "change",
        verify: (ev, rev) => (ev.data?.sig === `valid:${rev}` ? undefined : "invalid receipt signature"),
      };
    },
    async release(run) {
      releaseCalls++;
      return { report: `Workspace cleaned for ${run.id}.` };
    },
    brain({ role, last, tool, isError }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "Workflow started.";
        return ["start_workflow", { workflow: "coding", request: "Add a seat limit" }];
      }
      seenRoles.push({ role, tool, isError, last });
      if (role === "test-lead") return ["finish_step", { result: "done", summary: "Added failing seat limit test." }];
      if (role === "coder") {
        if (isError && last.includes("uncommitted changes")) {
          return ["finish_step", { result: "done", summary: "Committed seat limit implementation." }];
        }
        return ["finish_step", { result: "done", summary: `Implemented fix (commit next).` }];
      }
      if (role === "code-reviewer") {
        if (last.includes("change: c3")) {
          return ["finish_step", { result: "changes", summary: "Seat limit is off by one." }];
        }
        return ["finish_step", { result: "done", summary: "Reviewed c4; looks good." }];
      }
      if (role === "pr-maker") {
        return ["finish_step", { result: "done", summary: "Opened PR 1." }];
      }
      return "unexpected";
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "Add a seat limit");

  const doc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "run r1 finished");
  const saved = doc.runs.r1;

  // Verify exact revision sequence: tests=c1, code=c2 (CI fail), code=c3 (CI pass, review changes), code=c4 (CI pass, review pass), open=pr1@c4, merge c4
  assert.equal(saved.run.artifacts.change.revision, "c4");
  assert.equal(saved.run.artifacts.pr.revision, "pr1@c4");
  assert.deepEqual(mergedCommits, ["c4"]);
  assert.equal(releaseCalls, 1);

  // Verify handover problem was sent back to coder in the same turn and fixed
  const handoverErr = seenRoles.find(r => r.role === "coder" && r.isError);
  assert.ok(handoverErr, "coder should receive handover problem error");
  assert.match(handoverErr.last, /uncommitted changes/);

  // Verify producer continued its own conversation on findings, while review got fresh conversations & exact checkouts
  const codeEntries = seenCwds.filter(c => c.step === "code");
  assert.equal(codeEntries.length, 3);
  assert.equal(codeEntries[0].continuing, false);
  assert.equal(codeEntries[1].continuing, true);
  assert.equal(codeEntries[2].continuing, true);

  const reviewEntries = seenCwds.filter(c => c.step === "review");
  assert.equal(reviewEntries.length, 2);
  assert.equal(reviewEntries[0].continuing, false);
  assert.equal(reviewEntries[0].cwd, "/checkouts/c3");
  assert.equal(reviewEntries[1].continuing, false);
  assert.equal(reviewEntries[1].cwd, "/checkouts/c4");

  // Verify release report was posted to origin conversation
  assert.ok(env.posts.some(p => p.text.includes("Workspace cleaned for r1.")));
  assert.equal(env.reports.length, 0);
});

test("works from a non-ROOT starting conversation without assuming ROOT_CONVERSATION_ID", async t => {
  const env = await createTestEnv(t, {
    async handOver() { return { revision: "c1" }; },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return ["workflow_status", { run: "r1" }];
        if (tool === "workflow_status") return `Status: ${last}`;
        return ["start_workflow", {
          definition: {
            description: "One step",
            artifacts: { change: "git.commit" },
            steps: [{ write: { agent: "coder", produces: "change" } }],
          },
          request: "Do one step",
        }];
      }
      return ["finish_step", { result: "done", summary: "Done in non-root." }];
    },
  });

  const { harness, workflows } = await env.open();
  const nonRoot = await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { model: modelRef, instructions: "ROLE:coordinator", extensions: [workflows.extension] },
  }, ctx);
  assert.notEqual(nonRoot.id, durable.ROOT_CONVERSATION_ID);

  await env.sayAs(nonRoot, "Start in side thread");
  const doc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "non-root run finished");
  assert.equal(doc.runs.r1.originConversationId, nonRoot.id);
  assert.ok(env.posts.every(p => p.conversationId === nonRoot.id), "all posts must go to origin conversation, never root");
  assert.ok(env.posts.some(p => p.kind === "finished" && p.text.includes("Done in non-root.")));
});

test("a step's conversation gets nothing until the host says it is ready, also after a restart", async t => {
  const order = [];
  let block = true;
  const env = await createTestEnv(t, {
    async handOver() { return { revision: "c1" }; },
    async readyAgent({ conversationId, role, continuing, context }) {
      order.push(`ready:${role}:${typeof conversationId}:${continuing}`);
      if (block) await new Promise((_, reject) => context.abortSignal.addEventListener("abort", () => reject(context.abortSignal.reason), { once: true }));
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "Started." : ["start_workflow", { definition: { description: "One step", artifacts: { change: "git.commit" }, steps: [{ write: { agent: "coder", produces: "change" } }] }, request: "Do one step" }];
      order.push("work");
      return ["finish_step", { result: "done", summary: "Done." }];
    },
  });
  let { harness, workflows } = await env.open();
  await env.sayAs(await env.ensureCoordinator(), "Go");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.activeStep, "the step's conversation");
  while (!order.length) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["ready:coder:number:false"]);
  block = false;
  ({ harness, workflows } = await env.reopen());
  harness.resume();
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished", "finished");
  assert.deepEqual(order, ["ready:coder:number:false", "ready:coder:number:false", "work"]);
});

test("agent-authored plan runs; plan without CI or review is refused at merge and resumes after replanning", async t => {
  let mergeRuns = 0;
  let replanDigest = "";

  const env = await createTestEnv(t, {
    async handOver({ artifact }) {
      return { revision: artifact === "change" ? "c1" : "pr1@c1" };
    },
    actions: {
      "ci.qualify": {
        async run(_input, actx) {
          return { type: "done", summary: "CI passed", data: { sig: `valid:${actx.revisions.change}` } };
        },
        async confirm() { return "unknown"; },
      },
      "repo.merge": {
        async run(_input, actx) {
          mergeRuns++;
          return { type: "done", summary: `Merged ${actx.revisions.change}` };
        },
        async confirm() { return "unknown"; },
      },
    },
    policy(action) {
      if (action !== "repo.merge") return null;
      return {
        policy,
        artifact: "change",
        verify: (ev, rev) => (ev.data?.sig === `valid:${rev}` ? undefined : "bad sig"),
      };
    },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (last.includes("Start without checks")) {
          return ["start_workflow", { definition: without("qualify", "review"), request: "Ship fast" }];
        }
        if (last.includes("Add checks now")) {
          return ["change_plan", { run: "r1", base: replanDigest, definition: coding, reason: "Add required CI and review" }];
        }
        return "ok";
      }
      return ["finish_step", { result: "done", summary: `${role} done` }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "Start without checks");

  const pausedDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "merge denied by policy");
  const paused = pausedDoc.runs.r1.run.paused;
  assert.equal(paused.step, "merge");
  assert.equal(paused.cause, "blocked");
  assert.match(paused.reason, /ci\.qualify has not checked change c1/);
  assert.match(paused.reason, /code-reviewer has not checked change c1/);
  assert.equal(mergeRuns, 0, "denied action must never run");

  // Replan to add CI and review, which resumes the paused run and lets merge pass!
  replanDigest = planOf(pausedDoc.runs.r1.run).digest;
  await env.sayAs(root, "Add checks now");

  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "replanned run finished");
  assert.equal(mergeRuns, 1);
  assert.equal(doneDoc.runs.r1.run.results.merge.summary, "Merged c1");
});

test("change_plan during a running step queues pending plan, refuses stale base and finished step edits", async t => {
  let releaseReview;
  const reviewWaiting = new Promise(resolve => { releaseReview = resolve; });
  let reviewStarted;
  const reviewReached = new Promise(resolve => { reviewStarted = resolve; });
  let revSeq = 0;
  let currentDigest = "";
  const coordinatorReplies = [];

  const env = await createTestEnv(t, {
    async handOver({ artifact }) {
      return { revision: artifact === "change" ? `c${++revSeq}` : `pr1@c${revSeq}` };
    },
    actions: {
      "ci.qualify": {
        async run(_input, actx) { return { type: "done", summary: `CI ok ${actx.revisions.change}` }; },
        async confirm() { return "unknown"; },
      },
      "repo.merge": {
        async run(_input, actx) { return { type: "done", summary: `Merged ${actx.revisions.change}` }; },
        async confirm() { return "unknown"; },
      },
    },
    brain: async ({ role, last, tool, isError }) => {
      if (role === "coordinator") {
        if (tool === "change_plan") {
          coordinatorReplies.push({ isError, last });
          return `Replan result: ${last}`;
        }
        if (last.includes("Start coding")) return ["start_workflow", { workflow: "coding", request: "Feature X" }];
        if (last.includes("Stale replan")) {
          return ["change_plan", { run: "r1", base: "wrong-digest", definition: coding, reason: "stale" }];
        }
        if (last.includes("Rewrite finished")) {
          const altered = structuredClone(coding);
          altered.steps[1].code.task = "Rewritten task";
          return ["change_plan", { run: "r1", base: currentDigest, definition: altered, reason: "rewrite" }];
        }
        if (last.includes("Insert docs")) {
          const next = structuredClone(coding);
          next.steps.splice(2, 0, { docs: { agent: "coder", produces: "change" } });
          return ["change_plan", { run: "r1", base: currentDigest, definition: next, reason: "Update docs too" }];
        }
        return "ok";
      }
      if (role === "code-reviewer" && last.includes("change: c2")) {
        reviewStarted();
        await reviewWaiting;
      }
      return ["finish_step", { result: "done", summary: `${role} ok` }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "Start coding");
  await reviewReached;

  const snap = await harness.snapshot(workflows.doc, ctx);
  currentDigest = planOf(snap.runs.r1.run).digest;

  // Stale base refused
  await env.sayAs(root, "Stale replan");
  assert.equal(coordinatorReplies.at(-1).isError, true);
  assert.match(coordinatorReplies.at(-1).last, /plan has changed since/);

  // Rewriting finished step refused
  await env.sayAs(root, "Rewrite finished");
  assert.equal(coordinatorReplies.at(-1).isError, true);
  assert.match(coordinatorReplies.at(-1).last, /code has finished/);

  // Valid replan queued while review is still running
  await env.sayAs(root, "Insert docs");
  assert.equal(coordinatorReplies.at(-1).isError, false);
  const midSnap = await harness.snapshot(workflows.doc, ctx);
  assert.ok(midSnap.runs.r1.run.pending, "pending plan should be queued until review ends");
  assert.equal(midSnap.runs.r1.run.plans.length, 1);

  // Finish review -> pending plan adopted -> docs produces c3 -> qualify & review re-run -> merge c3
  releaseReview();
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "replanned coding finished");
  assert.equal(doneDoc.runs.r1.run.plans.length, 2);
  assert.equal(doneDoc.runs.r1.run.artifacts.change.revision, "c3");
  assert.equal(doneDoc.runs.r1.run.results.merge.summary, "Merged c3");
});

test("timeouts are retried up to limits.retries before pausing", async t => {
  let attempts = 0;
  const def = {
    description: "Retry timeout",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { qualify: { action: "ci.qualify", uses: "change" } },
    ],
  };

  const env = await createTestEnv(t, {
    limits: { retries: 2 },
    async handOver() { return { revision: "c1" }; },
    actions: {
      "ci.qualify": {
        async run() {
          attempts++;
          if (attempts <= 2) return { type: "returned", cause: "timeout", summary: `timed out #${attempts}` };
          return { type: "done", summary: "passed on try 3" };
        },
        async confirm() { return "unknown"; },
      },
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Run CI" }];
      return ["finish_step", { result: "done", summary: "coded" }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "go");

  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "retry succeeded");
  assert.equal(attempts, 3);
  assert.equal(doneDoc.runs.r1.run.results.qualify.summary, "passed on try 3");
});

test("waits are verified by the host across restarts with a preserved deadline and cannot be satisfied by a model", async t => {
  let ready = false;
  const observedDeadlines = [];
  const msgErrors = [];
  const waitDef = {
    description: "Wait for condition",
    steps: [
      { hold: { wait: "time", timeout: "30m" } },
    ],
  };

  const makeHostOpts = () => ({
    limits: { retries: 0 },
    waits: {
      time: {
        async check(_input, wctx) {
          observedDeadlines.push({ deadline: wctx.deadline, now: wctx.now });
          if (ready) return { type: "done", summary: "Host verified condition." };
          return { type: "pending", pollAfterMs: 600_000 };
        },
      },
    },
    brain({ role, last, tool, isError }) {
      if (role === "coordinator") {
        if (tool === "message_workflow") {
          msgErrors.push({ isError, last });
          return "noted";
        }
        if (last.includes("Claim done")) return ["message_workflow", { run: "r1", message: "The wait is done!" }];
        if (last.includes("Start wait")) return ["start_workflow", { definition: waitDef, request: "Wait please" }];
        return "ok";
      }
      return "ok";
    },
  });

  const env = await createTestEnv(t, { startTime: 10_000_000, ...makeHostOpts() });
  let { harness, workflows } = await env.open();
  let root = await env.ensureCoordinator();
  await env.sayAs(root, "Start wait");

  // Wait until the wait step has checked once and stored its deadline.
  const firstDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.activeStep?.kind === "wait" && s.runs.r1.activeStep.checks >= 1, "wait sleeping");
  const expectedDeadline = 10_000_000 + 30 * 60_000;
  assert.equal(firstDoc.runs.r1.activeStep.deadline, expectedDeadline);

  // Model cannot satisfy the wait by sending a message
  await env.sayAs(root, "Claim done");
  assert.equal(msgErrors.at(-1).isError, true);
  assert.match(msgErrors.at(-1).last, /not an agent step/);

  // Simulate restart 10 minutes later: deadline must NOT reset!
  env.advanceClock(10 * 60_000);
  ({ harness, workflows } = await env.reopen(makeHostOpts()));
  harness.resume();
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.activeStep?.kind === "wait" && s.runs.r1.activeStep.checks >= 2, "wait polled after restart");
  assert.ok(observedDeadlines.every(d => d.deadline === expectedDeadline), "deadline must survive restart unchanged");

  // Flip condition and wake early via wakeWait -> host verifies and finishes!
  ready = true;
  await harness.commit(tx => workflows.wakeWait(tx, "r1", 1), ctx);
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "wait verified");
  assert.equal(doneDoc.runs.r1.run.results.hold.summary, "Host verified condition.");

  // Separate run: deadline expires across a restart while still pending -> times out and pauses!
  ready = false;
  root = await env.ensureCoordinator();
  await env.sayAs(root, "Start wait");
  await waitForDoc(harness, workflows.doc, s => s.runs.r2?.activeStep?.kind === "wait" && s.runs.r2.activeStep.checks >= 1, "wait r2 sleeping");
  env.advanceClock(31 * 60_000);
  ({ harness, workflows } = await env.reopen(makeHostOpts()));
  harness.resume();
  const timedOut = await waitForDoc(harness, workflows.doc, s => s.runs.r2?.run.status === "paused", "wait r2 timed out");
  assert.equal(timedOut.runs.r2.run.paused.cause, "timeout");
});

test("only a host-verified person can answer a paused run (bots/agents refused), and two reminders precede lost", async t => {
  let coderAttempts = 0;
  let remindersSeen = 0;
  const replies = [];
  const def = {
    description: "Block and remind",
    steps: [{ work: { agent: "coder" } }],
  };

  const env = await createTestEnv(t, {
    brain({ role, last, tool, isError }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "message_workflow") {
          replies.push({ isError, last });
          return "done";
        }
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Do it" }];
        if (last.includes("Answer")) return ["message_workflow", { run: "r1", message: "Proceed with option B." }];
        return "ok";
      }
      coderAttempts++;
      // First turn: ignore finish_step 3 times -> 2 reminders then paused (lost)
      if (coderAttempts <= 3) {
        if (last.includes("calling finish_step")) remindersSeen++;
        return "Still thinking without calling finish_step.";
      }
      // After person answers: verify reminder count reset and finish
      if (coderAttempts === 4) {
        assert.match(last, /Proceed with option B/);
        return "One more thought before finishing.";
      }
      return ["finish_step", { result: "done", summary: "Finished after person answered." }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "Start");

  const pausedDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "paused as lost");
  assert.equal(pausedDoc.runs.r1.run.paused.cause, "lost");
  assert.equal(coderAttempts, 3, "should run initial turn + 2 reminders");
  assert.equal(remindersSeen, 2);

  // Bot/agent message must NOT pass verifyPerson
  await env.sayAs(root, "Answer from bot", { actor: "bot", id: "bot-99" });
  assert.equal(replies.at(-1).isError, true);
  assert.match(replies.at(-1).last, /verified person/);

  // Real person passes verifyPerson
  await env.sayAs(root, "Answer from person", { actor: "person", id: "person-7" });
  assert.equal(replies.at(-1).isError, false);

  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "finished after person");
  assert.equal(doneDoc.runs.r1.run.results.work.summary, "Finished after person answered.");
});

test("crash at every phase boundary repeats no action and repeats release until it succeeds once", async t => {
  let actionRunCount = 0;
  let confirmCalls = [];
  let savedJobSeenInConfirm;
  let releaseAttempts = 0;
  let failReleaseFirst = true;
  let crashMode = "none";
  let crashedOnce = new Set();

  const def = {
    description: "Crash recovery",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { qualify: { action: "ci.qualify", uses: "change" } },
    ],
  };

  let triggerCrash = () => {};
  const makeOpts = (confirmMode = "done") => ({
    async handOver() { return { revision: "c1" }; },
    actions: {
      "ci.qualify": {
        async run(_input, actx) {
          actionRunCount++;
          await actx.saveJobId("ext-job-42");
          if (crashMode === "mid-action" && !crashedOnce.has("mid-action")) {
            crashedOnce.add("mid-action");
            // Simulate crash after external job started & jobId persisted, before commit!
            triggerCrash();
            await new Promise((_resolve, reject) => actx.signal.addEventListener("abort", () => reject(new Error("crashed")), { once: true }));
          }
          return { type: "done", summary: "CI passed directly" };
        },
        async confirm(_input, actx) {
          confirmCalls.push({ runId: actx.runId, turn: actx.turn, jobId: actx.jobId, rev: actx.revisions.change });
          savedJobSeenInConfirm = actx.jobId;
          if (confirmMode === "unknown") return "unknown";
          return { type: "done", summary: "CI confirmed after restart" };
        },
      },
    },
    async release(run, rctx) {
      releaseAttempts++;
      if (failReleaseFirst) {
        failReleaseFirst = false;
        triggerCrash();
        await new Promise((_resolve, reject) => rctx.abortSignal?.addEventListener("abort", () => reject(new Error("crashed")), { once: true }));
      }
      return { report: `Released ${run.id} on attempt ${releaseAttempts}` };
    },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Test crashes" }];
      return ["finish_step", { result: "done", summary: "Coded c1" }];
    },
  });

  // Scenario A: Crash mid-action after saveJobId + crash mid-release!
  crashMode = "mid-action";
  const env = await createTestEnv(t, makeOpts("done"));
  let crashResolve;
  let crashPromise = new Promise(resolve => { crashResolve = resolve; });
  triggerCrash = () => crashResolve();

  // Also crash right after start_workflow commits (before drain runs) AND right after send_agent commits!
  let reopenedOnStart = false;
  let { harness, workflows } = await env.open({
    ...makeOpts("done"),
    onCommit(pub) {
      if (!reopenedOnStart) {
        const createdRun = pub.changes.some(c => c.type === "task" && c.value.kind === "test.workflow-run" && c.value.state.status === "pending");
        if (createdRun) {
          reopenedOnStart = true;
          crashResolve();
        }
      }
    },
  });

  const root = await env.ensureCoordinator();
  // Fire start_workflow; wait for start commit crash trigger
  void root.submit({ type: "input", content: "go", entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } } }, ctx);
  await crashPromise;

  // Reopen #1: recovers from crash right after start_workflow commit -> advances to mid-action crash!
  crashPromise = new Promise(resolve => { crashResolve = resolve; });
  triggerCrash = () => crashResolve();
  ({ harness, workflows } = await env.reopen(makeOpts("done")));
  harness.resume();
  await crashPromise;

  // Reopen #2: recovers from mid-action crash -> MUST call confirm (NOT run again!), then hits mid-release crash!
  crashPromise = new Promise(resolve => { crashResolve = resolve; });
  triggerCrash = () => crashResolve();
  ({ harness, workflows } = await env.reopen(makeOpts("done")));
  harness.resume();
  await crashPromise;

  // Reopen #3: recovers from mid-release crash -> repeats release until it succeeds once and posts report!
  ({ harness, workflows } = await env.reopen(makeOpts("done")));
  harness.resume();
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "recovered finished");

  assert.equal(actionRunCount, 1, "action.run MUST NOT be called twice after restart");
  assert.equal(confirmCalls.length, 1, "action.confirm MUST be asked on restart");
  assert.equal(savedJobSeenInConfirm, "ext-job-42", "saved external job id must survive restart");
  assert.equal(doneDoc.runs.r1.run.results.qualify.summary, "CI confirmed after restart");
  assert.equal(releaseAttempts, 2, "release must repeat after crash until it succeeds once");
  assert.ok(env.posts.some(p => p.text.includes("Released r1 on attempt 2")));

  // Scenario B: Action crashes after started, and confirm returns "unknown" -> becomes lost and pauses!
  actionRunCount = 0;
  confirmCalls = [];
  crashedOnce = new Set();
  failReleaseFirst = false;
  crashPromise = new Promise(resolve => { crashResolve = resolve; });
  triggerCrash = () => crashResolve();
  ({ harness, workflows } = await env.reopen(makeOpts("unknown")));
  const root2 = await env.ensureCoordinator();
  void root2.submit({ type: "input", content: "go2", entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } } }, ctx);
  await crashPromise;

  ({ harness, workflows } = await env.reopen(makeOpts("unknown")));
  harness.resume();
  const unknownDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r2?.run.status === "paused", "unknown confirm pauses as lost");
  assert.equal(actionRunCount, 1, "action.run must not rerun when confirm returns unknown");
  assert.equal(unknownDoc.runs.r2.run.paused.cause, "lost");
});

// ============================================================================
// THE FIVE DEFECTS OF THE OLD ENGINE
// ============================================================================

test("Defect 1: finish_step refused while unread message waits; late message reported as too late with no orphaned run", async t => {
  // Part A: Message enters InboxDoc BEFORE finish_step commits -> finish_step is refused, agent reads message, no orphaned run!
  let holdHandover;
  const handoverPaused = new Promise(resolve => { holdHandover = resolve; });
  let releaseHandover;
  const handoverContinue = new Promise(resolve => { releaseHandover = resolve; });

  let handoverAttempt = 0;
  let coderSawMessage = false;
  let finishRefusedForUnread = false;
  const msgResults = [];

  const def = {
    description: "Race message vs finish",
    artifacts: { change: "git.commit" },
    steps: [{ code: { agent: "coder", produces: "change" } }],
  };

  const env = await createTestEnv(t, {
    async handOver() {
      handoverAttempt++;
      if (handoverAttempt === 1) {
        holdHandover();
        await handoverContinue;
      }
      return { revision: `c${handoverAttempt}` };
    },
    brain({ role, last, messages, tool, isError }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "message_workflow") {
          msgResults.push({ isError, last });
          return "sent";
        }
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Build it" }];
        if (last.includes("Send correction")) return ["message_workflow", { run: "r1", message: "Use strict mode!" }];
        if (last.includes("Late message")) return ["message_workflow", { run: "r1", message: "Way too late!" }];
        return "ok";
      }
      if (messages.some(m => m.role === "toolResult" && m.toolName === "finish_step" && m.isError && textOf(m).includes("message is waiting"))) {
        finishRefusedForUnread = true;
      }
      if (last.includes("Use strict mode!")) {
        coderSawMessage = true;
        return ["finish_step", { result: "done", summary: "Applied strict mode." }];
      }
      return ["finish_step", { result: "done", summary: "Initial attempt." }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "Start");

  // Wait until coder called finish_step and is mid-handOver (before finish_step's commit!)
  await handoverPaused;

  // Send message_workflow NOW -> lands in step's InboxDoc BEFORE finish_step commits!
  await env.sayAs(root, "Send correction");
  assert.equal(msgResults.at(-1).isError, false);
  assert.match(msgResults.at(-1).last, /Sent to code/);

  // Let finish_step proceed to its commit -> MUST be refused because unread message waits!
  releaseHandover();

  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "defect 1a finished");
  assert.equal(finishRefusedForUnread, true, "finish_step must be refused when an unread message waits in InboxDoc");
  assert.equal(coderSawMessage, true, "coder must receive and address the waiting message");
  assert.equal(doneDoc.runs.r1.run.results.code.summary, "Applied strict mode.");

  // Part B: Message sent AFTER finish_step accepted -> reported as too late, no orphaned run!
  await env.sayAs(root, "Late message");
  assert.equal(msgResults.at(-1).isError, true);
  assert.match(msgResults.at(-1).last, /Too late/);

  // Also test exact in-flight race: message arrives AFTER finish_step committed `reported`, while step conversation is STILL BUSY!
  let afterToolsEntered;
  const afterToolsWaiting = new Promise(resolve => { afterToolsEntered = resolve; });
  let releaseAfterTools;
  const afterToolsContinue = new Promise(resolve => { releaseAfterTools = resolve; });

  const holdAfterToolsExt = durable.defineExtension({
    name: "test.hold-after-tools",
    hooks: [
      durable.hook(durable.GenerationTask, {
        async afterTools(_a, _r, api) {
          // Hold the step conversation busy right after finish_step committed `reported` and before endToolRound runs!
          if (api.conversationId !== durable.ROOT_CONVERSATION_ID) {
            afterToolsEntered();
            await afterToolsContinue;
          }
        },
      }),
    ],
  });
  const env2b = await createTestEnv(t, {
    extraExtensions: [holdAfterToolsExt],
    roleExtensions: { coder: [holdAfterToolsExt] },
    async handOver() { return { revision: "c9" }; },
    brain({ role, last, tool, isError }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "message_workflow") {
          msgResults.push({ isError, last });
          return "checked";
        }
        if (last.includes("Start2")) return ["start_workflow", { definition: def, request: "Build 2" }];
        if (last.includes("RaceLate")) return ["message_workflow", { run: "r1", message: "Too late!" }];
        return "ok";
      }
      return ["finish_step", { result: "done", summary: "Already done." }];
    },
  });
  const { harness: h2, workflows: w2 } = await env2b.open();
  const root2 = await env2b.ensureCoordinator();
  await env2b.sayAs(root2, "Start2");
  await afterToolsWaiting;
  // Step conversation is STILL BUSY right now, while saved.reported IS ALREADY SET!
  await env2b.sayAs(root2, "RaceLate");
  releaseAfterTools();
  assert.equal(msgResults.at(-1).isError, true, "message after finish_step accepted (while conversation still busy) must be refused as too late");
  assert.match(msgResults.at(-1).last, /Too late/);
  await waitForDoc(h2, w2.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "defect 1b finished");
  // Verify NO orphaned run started in step's conversation
  const stepConvId = (await h2.snapshot(w2.doc, ctx)).runs.r1.conversations.code;
  const entries = await (await h2.conversation(stepConvId, ctx)).entries({ order: "ascending" }, 50, undefined, ctx);
  assert.ok(!entries.items.some(e => JSON.stringify(e).includes("Too late!")), "late message must never enter step conversation");
});

test("Defect 2: finish_step batched with other tool calls ends the turn immediately and first accepted result is final", async t => {
  let helperRuns = 0;
  let coderModelCalls = 0;
  const helperTool = durable.defineTool({
    name: "helper",
    description: "Side helper",
    parameters: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"], additionalProperties: false },
    async execute() {
      helperRuns++;
      return { output: [{ type: "text", text: "helper ran" }] };
    },
  });
  const helperExt = durable.defineExtension({ name: "test.helper", tools: [helperTool] });

  const def = {
    description: "Batched finish",
    steps: [
      { first: { agent: "coder" } },
      { second: { agent: "code-reviewer" } },
    ],
  };

  let reviewerModelCalls = 0;
  const env = await createTestEnv(t, {
    extraExtensions: [helperExt],
    roleExtensions: { coder: [helperExt], "code-reviewer": [helperExt] },
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Batch test" }];
      if (role === "coder") {
        coderModelCalls++;
        // Batch: helper THEN finish_step -> helper runs, finish_step runs, turn MUST terminate without a 2nd model call!
        return [
          ["helper", { tag: "before" }],
          ["finish_step", { result: "done", summary: "First step done." }],
        ];
      }
      if (role === "code-reviewer") {
        reviewerModelCalls++;
        // Batch: finish_step(done) THEN helper THEN finish_step(blocked) -> first result MUST win, trailing calls blocked, turn ends!
        return [
          ["finish_step", { result: "done", summary: "First accepted verdict." }],
          ["helper", { tag: "after" }],
          ["finish_step", { result: "blocked", summary: "Attempted overwrite!" }],
        ];
      }
      return "unexpected";
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "go");

  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "defect 2 finished");
  assert.equal(coderModelCalls, 1, "batched [helper, finish_step] must end the turn without another model call");
  assert.equal(reviewerModelCalls, 1, "batched [finish_step, helper, finish_step] must end the turn without another model call");
  assert.equal(helperRuns, 1, "helper after finish_step in the same batch must be blocked");
  assert.equal(doneDoc.runs.r1.run.results.second.summary, "First accepted verdict.", "first accepted result must be final");
});

test("Defect 3: replaying message_workflow after a crash never sends the answer twice", async t => {
  let coderMessages = [];
  let turn2AdmittedResolve;
  const turn2Admitted = new Promise(resolve => { turn2AdmittedResolve = resolve; });
  let crashTrigger;
  const crashReady = new Promise(resolve => { crashTrigger = resolve; });
  let releaseCoderTurn2;
  const coderTurn2Continue = new Promise(resolve => { releaseCoderTurn2 = resolve; });
  let coordinatorRepliedAfterReplay;
  const replayReturned = new Promise(resolve => { coordinatorRepliedAfterReplay = resolve; });
  let trappedOnce = false;

  const def = {
    description: "Pause then replay answer",
    steps: [{ work: { agent: "coder" } }],
  };

  const makeOpts = (trapCrash) => {
    const trapExt = durable.defineExtension({
      name: "test.trap-message-replay",
      hooks: [
        durable.hook(durable.ToolTask, {
          async afterTool(call, result, _api, hctx) {
            if (trapCrash && !trappedOnce && call.name === "message_workflow") {
              trappedOnce = true;
              // Wait until WorkflowRunTask has resumed turn 2, then crash BEFORE ToolTask commits message_workflow's result!
              await turn2Admitted;
              crashTrigger();
              await new Promise((_r, reject) => hctx.abortSignal?.addEventListener("abort", () => reject(new Error("crashed")), { once: true }));
            }
            return result;
          },
        }),
      ],
    });
    return {
      extraExtensions: [trapExt],
      coordinatorExtensions: [trapExt],
      ...(trapCrash ? {
        onCommit(pub, { workflows: wf }) {
          for (const c of pub.changes) {
            if (c.type === "document" && c.kind === "change" && c.record.kind === wf.doc.definition.kind) {
              const r1 = c.value?.runs?.r1;
              if (r1?.run?.status === "running" && r1?.activeStep?.turn === 2 && r1?.activeStep?.admitted === true) {
                turn2AdmittedResolve();
              }
            }
          }
        },
      } : {}),
      brain: async ({ role, last, tool }, signal) => {
        if (role === "coordinator") {
          if (tool === "start_workflow") return "started";
          if (tool === "message_workflow") {
            coordinatorRepliedAfterReplay();
            return "passed on";
          }
          if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Need input" }];
          if (last.includes("Use blue")) return ["message_workflow", { run: "r1", message: "Use blue." }];
          return "ok";
        }
        coderMessages.push(last);
        if (coderMessages.length === 1) {
          return ["finish_step", { result: "blocked", summary: "Which color?" }];
        }
        if (trapCrash) {
          await new Promise((_r, reject) => signal?.addEventListener("abort", () => reject(new Error("crashed")), { once: true }));
        } else {
          await coderTurn2Continue;
        }
        return ["finish_step", { result: "done", summary: "Painted blue." }];
      },
    };
  };

  const env = await createTestEnv(t, makeOpts(true));
  let { harness, workflows } = await env.open();
  let root = await env.ensureCoordinator();
  await env.sayAs(root, "Start");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "paused for color");

  // Person answers -> WorkflowRunTask resumes turn 2 -> crash BEFORE message_workflow's ToolTask commits its result!
  void root.submit({ type: "input", content: "Use blue", entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } } }, ctx);
  await crashReady;

  // Reopen SQLite: run r1 is NOW status="running" on turn 2 (busy!), and Pi Durable replays message_workflow (same api.taskId)!
  ({ harness, workflows } = await env.reopen(makeOpts(false)));
  harness.resume();
  await replayReturned;
  releaseCoderTurn2();

  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "defect 3 finished");
  await harness.waitForIdle(ctx);
  assert.equal(doneDoc.runs.r1.run.results.work.summary, "Painted blue.");

  // Check step's transcript: "Use blue." must appear EXACTLY ONCE (never sent a second time as a steer!)
  const stepConvId = doneDoc.runs.r1.conversations.work;
  const entries = await (await harness.conversation(stepConvId, ctx)).entries({ order: "ascending" }, 50, undefined, ctx);
  const blueEntries = entries.items.filter(e => durable.UserEntry.is(e) && textOf(e.model?.[0]).includes("Use blue."));
  assert.equal(blueEntries.length, 1, "replayed message_workflow must never send the answer twice");
});

test("Defect 4: stopping a paused run ends every conversation and background task it owns before reporting stopped", async t => {
  const bgEnded = [];
  let stopPostedWhileBgAlive = false;
  let bgAliveCount = 0;

  const BgTask = durable.defineTask({
    name: "test.bg-worker",
    version: 1,
    initial: () => ({ phase: "hold" }),
    phases: {
      async hold(task, runtime, context) {
        bgAliveCount++;
        try {
          await new Promise((_resolve, reject) => {
            runtime.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        } finally {
          // Wait for abort handler to decrement
        }
      },
    },
    async abort(task, runtime, context) {
      bgAliveCount--;
      bgEnded.push(task.input.label);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  const spawnBgTool = durable.defineTool({
    name: "spawn_bg",
    description: "Spawn a background task in this step's conversation",
    parameters: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false },
    async execute(args, api, context) {
      await api.createTask(BgTask, { label: args.label }, { ownership: { kind: "conversation" }, background: true }, context);
      return { output: [{ type: "text", text: "spawned" }] };
    },
  });
  const bgExt = durable.defineExtension({ name: "test.bg-ext", tasks: [BgTask], tools: [spawnBgTool] });

  const def = {
    description: "Paused run with background tasks",
    steps: [
      { first: { agent: "test-lead" } },
      { second: { agent: "coder" } },
    ],
  };

  let stopToolReturnBgAlive;
  const env = await createTestEnv(t, {
    extraExtensions: [bgExt],
    roleExtensions: { "test-lead": [bgExt], coder: [bgExt] },
    async release() {
      // By the time release runs, all background tasks MUST already be ended!
      if (bgAliveCount > 0) stopPostedWhileBgAlive = true;
      return { report: "Cleaned after stop." };
    },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "stop_workflow") {
          stopToolReturnBgAlive = bgAliveCount;
          return `Stopped: ${last}`;
        }
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Work" }];
        if (last.includes("Stop it")) return ["stop_workflow", { run: "r1" }];
        return "ok";
      }
      if (role === "test-lead") {
        if (tool === "spawn_bg") return ["finish_step", { result: "done", summary: "Step 1 done (left bg running)." }];
        return ["spawn_bg", { label: "step1-bg" }];
      }
      if (role === "coder") {
        if (tool === "spawn_bg") return ["finish_step", { result: "blocked", summary: "Need input (left bg running)." }];
        return ["spawn_bg", { label: "step2-bg" }];
      }
      return "ok";
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "Start");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "paused with bg tasks");
  assert.equal(bgAliveCount, 2, "both step 1 and step 2 background tasks should be running while paused");

  await env.sayAs(root, "Stop it");

  const stoppedDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "stopped" && s.runs.r1?.released?.done, "stopped and released");
  assert.equal(bgAliveCount, 0, "all owned background tasks must have ended");
  assert.deepEqual(bgEnded.sort(), ["step1-bg", "step2-bg"]);
  assert.equal(stopPostedWhileBgAlive, false, "release and stopped post must wait until all background tasks end");
  assert.equal(stopToolReturnBgAlive, 0, "stop_workflow must not return while background tasks are alive");
  assert.equal((await harness.inspect(ctx)).tasks.filter(t => t.record.kind === "test.bg-worker" || t.record.kind === "test.workflow-run").length, 0);
  assert.ok(env.posts.some(p => p.kind === "stopped" && p.text.includes("Cleaned after stop.")));
});

test("Defect 5: an action whose work landed right as stop arrived has its real outcome recorded", async t => {
  let mergeEntered;
  const mergeStarted = new Promise(resolve => { mergeEntered = resolve; });
  let remoteMergedCommit = null;

  const def = {
    description: "Stop during merge",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { merge: { action: "repo.merge", uses: "change" } },
    ],
  };

  const env = await createTestEnv(t, {
    async handOver() { return { revision: "c1" }; },
    actions: {
      "repo.merge": {
        async run(_input, actx) {
          // Simulate push landing on remote, then abort arriving before response returns
          remoteMergedCommit = actx.revisions.change;
          mergeEntered();
          await new Promise((_resolve, reject) => {
            actx.signal.addEventListener("abort", () => reject(new Error("aborted while waiting for push ack")), { once: true });
          });
          return { type: "done", summary: `Merged ${actx.revisions.change}` };
        },
        async confirm(_input, actx) {
          if (remoteMergedCommit === actx.revisions.change) {
            return { type: "done", summary: `Merged ${actx.revisions.change} (confirmed after stop)` };
          }
          return "not_started";
        },
      },
    },
    brain({ role, last, tool }) {
      if (role === "coordinator") {
        if (tool === "start_workflow") return "started";
        if (tool === "stop_workflow") return `Stop answer: ${last}`;
        if (last.includes("Start")) return ["start_workflow", { definition: def, request: "Merge c1" }];
        if (last.includes("Cancel")) return ["stop_workflow", { run: "r1" }];
        return "ok";
      }
      return ["finish_step", { result: "done", summary: "Ready c1" }];
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "Start");
  await mergeStarted;

  await env.sayAs(root, "Cancel");

  const stoppedDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "stopped" && s.runs.r1?.released?.done, "defect 5 stopped");
  const run = stoppedDoc.runs.r1.run;
  assert.equal(run.status, "stopped");
  assert.equal(run.results.merge?.summary, "Merged c1 (confirmed after stop)", "real merge outcome must be recorded despite stop");
  assert.ok(run.evidence.some(e => e.step === "merge" && e.verdict === "pass" && e.revisions.change === "c1"), "merge pass evidence must be recorded");
  assert.ok(
    env.posts.some(p => p.kind === "stopped" && p.text.includes("Stopped after merge ended: Merged c1 (confirmed after stop)")),
    "stopped post must report that merge finished",
  );
});

test("crashes between send_agent/admit, finish_step/tool-result, and action-terminal/run-settle repeat nothing", async t => {
  let handOverCalls = 0;
  let actionRunCalls = 0;
  let actionConfirmCalls = 0;
  let agentConvsCreated = 0;
  const hitBoundaries = new Set();

  const def = {
    description: "Every write boundary",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { qualify: { action: "ci.qualify", uses: "change" } },
    ],
  };

  let crashResolve;
  let crashPromise = new Promise(resolve => { crashResolve = resolve; });

  const makeOpts = (trapBoundary) => ({
    async prepareAgent({ continuing }) {
      if (!continuing) agentConvsCreated++;
      return { cwd: "/ws/r1" };
    },
    async handOver() {
      handOverCalls++;
      return { revision: "c1" };
    },
    actions: {
      "ci.qualify": {
        async run() {
          actionRunCalls++;
          return { type: "done", summary: "CI green" };
        },
        async confirm() {
          actionConfirmCalls++;
          return "unknown";
        },
      },
    },
    ...(trapBoundary ? {
      onCommit(pub, { workflows: wf }) {
        if (hitBoundaries.has(trapBoundary)) return;
        for (const c of pub.changes) {
          if (trapBoundary === "after-configure" && c.type === "document" && c.kind === "change"
            && c.record.kind === wf.doc.definition.kind
            && c.value?.runs?.r1?.activeStep?.kind === "agent" && c.value.runs.r1.activeStep.admitted === false) {
            hitBoundaries.add(trapBoundary);
            crashResolve();
          }
          if (trapBoundary === "after-reported" && c.type === "document" && c.kind === "change"
            && c.record.kind === wf.doc.definition.kind && c.value?.runs?.r1?.reported?.turn === 1) {
            hitBoundaries.add(trapBoundary);
            crashResolve();
          }
          if (trapBoundary === "after-action-terminal" && c.type === "task" && c.value.kind === "test.workflow-action"
            && c.value.state.status === "terminal") {
            hitBoundaries.add(trapBoundary);
            crashResolve();
          }
        }
      },
    } : {}),
    brain({ role, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Boundary crash test" }];
      return ["finish_step", { result: "done", summary: "Handed over c1." }];
    },
  });

  // Boundary 1: crash right after configureAgent committed send_agent, before child.admit!
  const env = await createTestEnv(t, makeOpts("after-configure"));
  let { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  void root.submit({ type: "input", content: "go", entry: { kind: PersonMsg.kind, data: { actor: "person", id: "p1" } } }, ctx);
  await crashPromise;

  // Boundary 2: reopen, then crash right after finish_step committed saved.reported, before ToolTask settles!
  crashPromise = new Promise(resolve => { crashResolve = resolve; });
  ({ harness, workflows } = await env.reopen(makeOpts("after-reported")));
  harness.resume();
  await crashPromise;

  // Boundary 3: reopen, then crash right after WorkflowActionTask committed terminal, before WorkflowRunTask settles!
  crashPromise = new Promise(resolve => { crashResolve = resolve; });
  ({ harness, workflows } = await env.reopen(makeOpts("after-action-terminal")));
  harness.resume();
  await crashPromise;

  // Final reopen: completes cleanly!
  ({ harness, workflows } = await env.reopen(makeOpts(null)));
  harness.resume();
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "all boundaries recovered");

  assert.deepEqual([...hitBoundaries].sort(), ["after-action-terminal", "after-configure", "after-reported"]);
  assert.equal(agentConvsCreated, 1, "send_agent recovery must not create a second conversation");
  assert.equal(handOverCalls, 1, "finish_step replay must not re-run handOver");
  assert.equal(actionRunCalls, 1, "action must run exactly once");
  assert.equal(actionConfirmCalls, 0, "already-terminal action must not re-run confirm");
  assert.equal(doneDoc.runs.r1.run.results.qualify.summary, "CI green");
});

test("continues flag controls conversation reuse: fresh conversation when revisions or settings change", async t => {
  const convLog = [];
  let rev = 0;
  const def = {
    description: "Check continues",
    artifacts: { change: "git.commit" },
    steps: [
      { code: { agent: "coder", produces: "change" } },
      { review: { agent: "code-reviewer", checks: "change", sendBackTo: "code", maxRounds: 3 } },
    ],
  };

  const env = await createTestEnv(t, {
    async prepareAgent({ step, continuing }) {
      convLog.push({ step: step.name, continuing });
      return { cwd: `/work/${step.name}` };
    },
    async handOver() { return { revision: `c${++rev}` }; },
    brain({ role, last, tool }) {
      if (role === "coordinator") return tool ? "ok" : ["start_workflow", { definition: def, request: "Check reuse" }];
      if (role === "coder") return ["finish_step", { result: "done", summary: `code ${rev + 1}` }];
      if (role === "code-reviewer") {
        return last.includes("change: c1")
          ? ["finish_step", { result: "changes", summary: "Fix bug" }]
          : ["finish_step", { result: "done", summary: "LGTM" }];
      }
      return "ok";
    },
  });

  const { harness, workflows } = await env.open();
  const root = await env.ensureCoordinator();
  await env.sayAs(root, "go");
  const doneDoc = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "finished" && s.runs.r1?.released?.done, "continues test finished");

  assert.deepEqual(convLog, [
    { step: "code", continuing: false },
    { step: "review", continuing: false },
    { step: "code", continuing: true },
    { step: "review", continuing: false },
  ]);
  // Verify review created 2 distinct conversations while code reused 1 conversation (total 3 conversations)
  assert.equal(doneDoc.runs.r1.allConversations.length, 3);
});

test("a review at work when the settings move to another repository cannot pass", async t => {
  let hold = true;
  const answers = [];
  const brain = async ({ role, tool, last, isError }, signal) => {
    if (role === "coordinator") return tool ? "Started." : ["start_workflow", { definition: { description: "Check it", artifacts: { change: "git.commit" },
      steps: [{ write: { agent: "coder", produces: "change" } }, { review: { agent: "code-reviewer", checks: "change" } }] }, request: "Check it" }];
    if (role === "coder") return ["finish_step", { result: "done", summary: "Written." }];
    if (hold) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    if (isError) { answers.push(last); return ["finish_step", { result: "blocked", summary: "The repository changed." }]; }
    return ["finish_step", { result: "done", summary: "Looks good." }];
  };
  const env = await createTestEnv(t, { brain, target: "example/app#main", async handOver() { return { revision: "c1" }; } });
  let { harness, workflows } = await env.open();
  await env.sayAs(await env.ensureCoordinator(), "Go");
  await waitForDoc(harness, workflows.doc, s => s.runs.r1?.activeStep?.step === "review" && s.runs.r1.activeStep.admitted, "the review at work");
  hold = false;
  ({ harness, workflows } = await env.reopen({ target: "example/other#main" }));
  harness.resume();
  const { runs } = await waitForDoc(harness, workflows.doc, s => s.runs.r1?.run.status === "paused", "a pause");
  assert.match(answers[0], /works on example\/app#main, but the settings are now for example\/other#main/);
  assert.equal(runs.r1.run.evidence.length, 0);
});
