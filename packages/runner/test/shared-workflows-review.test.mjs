import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { generateKeyPair } from "@dispatch/ci/receipt";
import { context, createRunner, sharedWorkflowDoc, Users } from "../dist/index.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const piDurableToolsUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-durable/tools"))).href;
const agentMd = (role) => `---\ndescription: The ${role}\nmodel: { provider: faux, id: faux-1 }\n---\nYou are the ${role}.\n`;

function runCmd(cmd, args, options = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", ...options }).trim();
}

async function until(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) {
      assert.fail(`Timed out waiting for ${typeof label === "function" ? await label() : label}`);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function makeModels(brain) {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const reply = async (context) => {
    faux.appendResponses([reply]);
    const system = JSON.stringify(context.messages.filter(m => m.role === "system"));
    const role = /You are the ([a-z-]+)\./.exec(system)?.[1] ?? "unknown";
    const last = context.messages.filter(m => m.role !== "system").at(-1);
    const lastText = typeof last?.content === "string"
      ? last.content
      : (last?.content ?? []).filter(p => p.type === "text").map(p => p.text).join("\n");
    const out = await brain({
      role,
      last: lastText,
      isTool: last?.role === "toolResult",
      toolName: last?.role === "toolResult" ? last.toolName : undefined,
      isError: last?.role === "toolResult" ? !!last.isError : false,
      system,
    });
    if (typeof out === "string") return fauxAssistantMessage(out);
    return fauxAssistantMessage(fauxToolCall(...out), { stopReason: "toolUse" });
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

test("Review #2: two agents in one delegation tree can both start shared workflows with their own lists and workflowPlans", { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-two-starters-")));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  });

  await writeTree(root, {
    "workflows/alpha.yaml": "description: Alpha flow\nartifacts: {}\nsteps:\n  - a: { agent: worker-a }\n",
    "workflows/beta.yaml": "description: Beta flow\nartifacts: {}\nsteps:\n  - b: { agent: worker-b }\n",
    "agents/boss/agent.md": agentMd("boss"),
    "agents/boss/agent.ts": `export default { workflows: ["alpha"], delegates: ["sublead"] };\n`,
    "agents/sublead/agent.md": agentMd("sublead"),
    "agents/sublead/agent.ts": `export default { workflows: ["beta"], workflowPlans: true };\n`,
    "agents/worker-a/agent.md": agentMd("worker-a"),
    "agents/worker-b/agent.md": agentMd("worker-b"),
  });

  const toolCalls = [];
  let bossStep = 0;
  let subleadStep = 0;
  const models = makeModels(({ role, last, isTool, toolName, isError }) => {
    if (isTool) toolCalls.push({ role, toolName, isError, text: last });
    if (role === "boss") {
      if (isTool && toolName === "start_workflow") {
        bossStep++;
        if (bossStep === 1) {
          // boss must NOT be allowed to start sublead's workflow "beta".
          return ["start_workflow", { workflow: "beta", request: "Not mine" }];
        }
        if (bossStep === 2) {
          // boss has workflowPlans off by default.
          return ["start_workflow", { definition: { description: "x", artifacts: {}, steps: [{ s: { agent: "worker-a" } }] }, request: "Inline" }];
        }
        return ["delegate", { agent: "sublead", task: "Run your beta and custom workflows" }];
      }
      if (isTool && toolName === "delegate") return "All delegated.";
      return ["start_workflow", { workflow: "alpha", request: "Do alpha" }];
    }
    if (role === "sublead") {
      if (isTool && toolName === "start_workflow") {
        subleadStep++;
        if (subleadStep === 1) {
          // sublead must NOT be allowed to start boss's workflow "alpha".
          return ["start_workflow", { workflow: "alpha", request: "Not sublead's" }];
        }
        if (subleadStep === 2) {
          // sublead must NOT be allowed to use boss's worker-a in an inline plan.
          return ["start_workflow", {
            definition: { description: "Steal boss worker", artifacts: {}, steps: [{ steal: { agent: "worker-a" } }] },
            request: "Not allowed",
          }];
        }
        if (subleadStep === 3) {
          // sublead HAS workflowPlans: true, so inline plan using its own worker-b works!
          return ["start_workflow", {
            definition: { description: "Custom beta", artifacts: {}, steps: [{ custom: { agent: "worker-b" } }] },
            request: "Do custom",
          }];
        }
        return "Sublead done.";
      }
      return ["start_workflow", { workflow: "beta", request: "Do beta" }];
    }
    return ["finish_step", { result: "done", summary: `${role} completed.` }];
  });

  const runner = createRunner();
  service = await runner.ChatService.open({ root, stateRoot: join(root, ".state"), names: ["boss"], models, demo: false });
  const chat = await service.create("boss", "web", "two-1");
  await service.submit(chat.id, "Start both", "req-1", "steer", "web");
  await service.waitForIdle(AbortSignal.timeout(15_000));

  const bossCalls = toolCalls.filter(c => c.role === "boss" && c.toolName === "start_workflow");
  assert.equal(bossCalls.length, 3);
  assert.equal(bossCalls[0].isError, false, "boss can start alpha");
  assert.equal(bossCalls[1].isError, true, "boss cannot start sublead's workflow beta");
  assert.equal(bossCalls[2].isError, true, "boss cannot write inline plans");

  const subCalls = toolCalls.filter(c => c.role === "sublead" && c.toolName === "start_workflow");
  assert.equal(subCalls.length, 4);
  assert.equal(subCalls[0].isError, false, "sublead can start beta");
  assert.equal(subCalls[1].isError, true, "sublead cannot start boss's workflow alpha");
  assert.equal(subCalls[2].isError, true, "sublead cannot use boss's worker-a in an inline plan");
  assert.equal(subCalls[3].isError, false, "sublead can write inline plans with its own worker-b");
});

/** Agents whose workflows all stop to ask, driven by one list of tool calls per agent. */
async function delegation(t, bossDefinition, calls) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-scope-")));
  let service;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  const flow = agent => `description: Ask\nartifacts: {}\nsteps:\n  - ask: { agent: ${agent} }\n`;
  await writeTree(root, {
    "workflows/alpha.yaml": flow("worker-a"), "workflows/beta.yaml": flow("worker-b"),
    "workflows/old.yaml": "description: Old\nsteps:\n  - ask: { agent: worker-a }\n",
    "agents/boss/agent.md": agentMd("boss"), "agents/boss/agent.ts": `export default ${bossDefinition};\n`,
    "agents/sublead/agent.md": agentMd("sublead"), "agents/sublead/agent.ts": `export default { workflows: ["beta"], workflowPlans: true };\n`,
    "agents/worker-a/agent.md": agentMd("worker-a"), "agents/worker-b/agent.md": agentMd("worker-b"),
  });
  const heard = { boss: [], sublead: [] }, tools = {};
  const models = makeModels(({ role, last, isTool, isError, system }) => {
    if (!heard[role]) return ["finish_step", { result: "blocked", summary: "Which one?" }];
    tools[role] ??= system;
    if (isTool) heard[role].push(`${isError ? "refused" : "ok"}: ${last}`);
    return calls[role].shift() ?? "Done.";
  });
  service = await createRunner().ChatService.open({ root, stateRoot: join(root, ".state"), names: ["boss"], models, demo: false });
  const chat = await service.create("boss", "web", "scope-1");
  const { submissionId } = await service.submit(chat.id, "Go", "req-1", "steer", "web");
  await service.wait(chat.id, submissionId, AbortSignal.timeout(15_000));
  return { heard, tools };
}
const plan = { base: "x", reason: "y", definition: { description: "z", artifacts: {}, steps: [{ ask: { agent: "worker-b" } }] } };

test("an agent controls only the runs it started, and the root agent may also see and stop its delegates' runs", { timeout: 30_000 }, async t => {
  const { heard } = await delegation(t, '{ workflows: ["alpha"], delegates: ["sublead"] }', {
    boss: [["start_workflow", { workflow: "alpha", request: "A" }], ["delegate", { agent: "sublead", task: "Go" }],
      ["workflow_status", {}], ["workflow_status", { run: "r2" }], ["message_workflow", { run: "r2", message: "Hi" }], ["stop_workflow", { run: "r2" }], ["stop_workflow", { run: "r1" }]],
    sublead: [["start_workflow", { workflow: "beta", request: "B" }], ["workflow_status", {}], ["workflow_status", { run: "r1" }],
      ["message_workflow", { run: "r1", message: "Hi" }], ["change_plan", { run: "r1", ...plan }], ["stop_workflow", { run: "r1" }], ["workflow_status", { run: "r2" }]],
  });
  assert.match(heard.sublead[1], /^ok: - r2 \(beta\)/);
  assert.doesNotMatch(heard.sublead[1], /r1/);
  for (const answer of heard.sublead.slice(2, 6)) assert.match(answer, /^refused: [\s\S]*Unknown run: r1/);
  assert.match(heard.sublead[6], /^ok: Run r2 \(beta\)/);
  assert.match(heard.boss[2], /^ok: - r1 \(alpha\)[^\n]*\n- r2 \(beta\)/);
  assert.match(heard.boss[3], /^ok: Run r2 \(beta\)/);
  assert.match(heard.boss[4], /^refused: [\s\S]*Run r2 was started by sublead/);
  assert.match(heard.boss[5], /^ok: Run r2 stopped\./);
  assert.match(heard.boss[6], /^ok: Run r1 stopped\./);
});

for (const [kind, definition, legacy] of [["no workflows", '{ delegates: ["sublead"] }', false], ["only old workflows", '{ workflows: ["old"], delegates: ["sublead"] }', true]])
  test(`a root agent with ${kind} of its own can still see and stop its delegates' runs`, { timeout: 30_000 }, async t => {
    const { heard, tools } = await delegation(t, definition, {
      boss: [["delegate", { agent: "sublead", task: "Go" }], ["workflow_status", {}], ["stop_workflow", { run: "r1" }], ...legacy ? [["start_workflow", { workflow: "old", request: "O" }], ["stop_workflow", { run: 1 }]] : []],
      sublead: [["start_workflow", { workflow: "beta", request: "B" }]],
    });
    assert.match(heard.boss[1], /^ok: - r1 \(beta\)/);
    assert.match(heard.boss[2], /^ok: Run r1 stopped\./);
    assert.equal(tools.boss.includes('"name":"start_workflow"'), legacy);
    if (legacy) assert.match(heard.boss[4], /^ok: Run 1 stopped/);
  });

test("Review #3: workflow step folder wins over coding/select_repository, and git workflows refuse custom env or chat workspace", { timeout: 45_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-env-win-")));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(folder, { recursive: true, force: true });
  });

  const originDir = join(folder, "origin.git");
  const checkoutDir = join(folder, "checkout");
  const otherRepoDir = join(folder, "other-repo");
  const worktreesDir = join(folder, "worktrees");
  const ciDir = join(folder, "ci");
  const appDir = join(folder, "app");
  await mkdir(worktreesDir, { recursive: true });
  await mkdir(ciDir, { recursive: true });
  await mkdir(appDir, { recursive: true });

  const inherited = Object.entries(process.env).filter(([k]) => !/^(GIT|GH|GITHUB)_/.test(k));
  const gitEnv = {
    ...Object.fromEntries(inherited),
    GIT_CONFIG_GLOBAL: join(folder, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  await writeFile(gitEnv.GIT_CONFIG_GLOBAL, "[user]\n  name = T\n  email = t@example.com\n[init]\n  defaultBranch = main\n");

  runCmd("git", ["init", "-q", "--bare", "--initial-branch=main", originDir], { env: gitEnv });
  runCmd("git", ["clone", "-q", originDir, checkoutDir], { env: gitEnv });
  await writeFile(join(checkoutDir, "file.txt"), "base\n");
  runCmd("git", ["-C", checkoutDir, "add", "."], { env: gitEnv });
  runCmd("git", ["-C", checkoutDir, "commit", "-qm", "base"], { env: gitEnv });
  runCmd("git", ["-C", checkoutDir, "push", "-q", "-u", "origin", "main"], { env: gitEnv });

  // A separate repo with a completely different HEAD commit.
  await mkdir(otherRepoDir, { recursive: true });
  runCmd("git", ["init", "-q", "--initial-branch=main", otherRepoDir], { env: gitEnv });
  await writeFile(join(otherRepoDir, "other.txt"), "decoy\n");
  runCmd("git", ["-C", otherRepoDir, "add", "."], { env: gitEnv });
  runCmd("git", ["-C", otherRepoDir, "commit", "-qm", "decoy"], { env: gitEnv });
  const decoySha = runCmd("git", ["-C", otherRepoDir, "rev-parse", "HEAD"], { env: gitEnv });

  const keys = generateKeyPair();
  const ciConfig = join(ciDir, "config.json");
  const pubKey = join(ciDir, "worker.pub");
  await writeFile(ciConfig, "{}");
  await writeFile(pubKey, keys.publicKeyPem);

  const repository = {
    name: "example/app",
    checkout: checkoutDir,
    worktrees: worktreesDir,
    requiredChecks: ["./scripts/check"],
    ci: ciConfig,
    trustedKeys: { worker: [pubKey] },
  };

  await writeTree(appDir, {
    "factory.yaml": `coding:\n  repositoriesDirectory: ${folder}\n  worktreesDirectory: ${join(folder, "coding-wt")}\n`,
    "workflows/review-only.yaml": [
      "description: Produce and review a commit",
      "workspace: git",
      "artifacts:",
      "  change: git.commit",
      "steps:",
      "  - code: { agent: coder, produces: change }",
      "  - review: { agent: reviewer, checks: change }",
      "",
    ].join("\n"),
    "agents/lead/agent.md": agentMd("lead"),
    "agents/lead/agent.ts": `export default { workflows: ["review-only"] };\n`,
    "agents/coder/agent.md": agentMd("coder"),
    "agents/coder/agent.ts": `import { CodingTools } from ${JSON.stringify(piDurableToolsUrl)};\nexport default { extensions: [CodingTools] };\n`,
    // Reviewer has `coding: true`! Its workflow step folder MUST win over codingEnvironment/select_repository.
    "agents/reviewer/agent.md": agentMd("reviewer"),
    "agents/reviewer/agent.ts": `export default { coding: true };\n`,
  });

  // 3a. Refusal when custom host env is supplied with git workflows.
  const runner = createRunner();
  const dummyModels = makeModels(() => "ok");
  await assert.rejects(
    runner.ChatService.open({
      root: appDir,
      stateRoot: join(folder, "state-custom-env"),
      names: ["lead"],
      models: dummyModels,
      demo: false,
      repository,
      env: () => new NodeExecutionEnv({ cwd: otherRepoDir }),
    }),
    /git workflow.*env|custom host env/i,
  );

  // 3b. Refusal when workspace: "chat" is combined with git workflows.
  const chatWsApp = join(folder, "chat-ws-app");
  await writeTree(chatWsApp, {
    "workflows/review-only.yaml": await readFile(join(appDir, "workflows/review-only.yaml"), "utf8"),
    "agents/lead/agent.md": agentMd("lead"),
    "agents/lead/agent.ts": `export default { workflows: ["review-only"], workspace: "chat" };\n`,
    "agents/coder/agent.md": agentMd("coder"),
    "agents/coder/agent.ts": `export default { workspace: "chat" };\n`,
    "agents/reviewer/agent.md": agentMd("reviewer"),
    "agents/reviewer/agent.ts": `export default { workspace: "chat" };\n`,
  });
  await assert.rejects(
    runner.ChatService.open({
      root: chatWsApp,
      stateRoot: join(folder, "state-chat-ws"),
      names: ["lead"],
      models: dummyModels,
      demo: false,
      repository,
      workspace: {
        controller: { transport: "http", url: "http://127.0.0.1:1" },
        image: { name: "test", digest: "sha256:0" },
      },
    }),
    /workspace.*chat.*git workflow|git workflow.*chat workspace/i,
  );

  // 3c. Reviewer with `coding: true` runs `git rev-parse HEAD` via real shell tool and sees the exact assigned commit!
  let chat;
  let producedSha = "";
  let reviewerSeenSha = "";
  let reviewerTriedSelect = false;
  let selectResultError = false;
  const models = makeModels(async ({ role, last, isTool, toolName, isError }) => {
    if (role === "lead") {
      return isTool ? "Started." : ["start_workflow", { workflow: "review-only", request: "Add feature" }];
    }
    if (role === "coder") {
      if (!isTool) {
        return ["bash", {
          command: `GIT_CONFIG_GLOBAL=${JSON.stringify(gitEnv.GIT_CONFIG_GLOBAL)} GIT_CONFIG_NOSYSTEM=1 sh -c 'echo feature > file.txt && git add file.txt && git commit -qm "feature" && git rev-parse HEAD'`,
        }];
      }
      producedSha = last.trim().split(/\s+/).at(-1);
      return ["finish_step", { result: "done", summary: "Committed feature." }];
    }
    if (role === "reviewer") {
      if (!isTool) {
        reviewerTriedSelect = true;
        // Try calling select_repository to switch away to decoy other-repo!
        return ["select_repository", { repository: "other-repo" }];
      }
      if (toolName === "select_repository") {
        selectResultError = isError;
        // Even if the Workspace doc is directly populated with decoy other-repo,
        // runtime.ts must prefer workflowStepCwd over codingEnvironment!
        const chatHost = (await service.stores()).find(s => s.chat === chat.id)?.host;
        const { sharedWorkflowDoc, context: bgCtx } = await import("../dist/index.js");
        const wfDoc = await chatHost.harness.snapshot(sharedWorkflowDoc("dispatch"), bgCtx);
        const revConvId = wfDoc.runs.r1.activeStep.conversationId;
        await chatHost.harness.commit(async tx => {
          const ws = await tx.doc(runner.Workspace, revConvId);
          ws.selected = "decoy";
          ws.checkouts.decoy = {
            path: otherRepoDir,
            repository: otherRepoDir,
            branch: "main",
            gitDir: join(otherRepoDir, ".git"),
            commonDir: join(otherRepoDir, ".git"),
          };
        }, bgCtx);
        return ["bash", { command: "git rev-parse HEAD" }];
      }
      if (toolName === "bash") {
        reviewerSeenSha = last.trim().split(/\s+/).at(-1);
        return ["finish_step", { result: "done", summary: `Verified ${reviewerSeenSha}` }];
      }
    }
    return "ok";
  });

  service = await runner.ChatService.open({
    root: appDir,
    stateRoot: join(folder, "state-live"),
    names: ["lead"],
    models,
    demo: false,
    cwd: otherRepoDir, // Even host cwd points to decoy repo!
    repository,
  });
  chat = await service.create("lead", "web", "rev-1");
  await service.submit(chat.id, "Run review", "req-rev", "steer", "web");
  await service.waitForIdle(AbortSignal.timeout(20_000));

  assert.match(producedSha, /^[0-9a-f]{40}$/);
  assert.equal(reviewerTriedSelect, true);
  assert.equal(selectResultError, true, "select_repository must not be offered to a workflow step with an assigned folder");
  assert.notEqual(reviewerSeenSha, decoySha, "reviewer must never land in decoy/host cwd repo");
  assert.equal(reviewerSeenSha, producedSha, "reviewer shell tool ran at the exact assigned commit");
});

test("Review #6: workspace: git on a host without repository is refused by readDefinition for inline plans, and a wrong file stops the start", { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-no-repo-")));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  });

  // 6a. A workflow that no settings could make right still stops the start.
  const predefinedRoot = join(root, "predefined");
  await writeTree(predefinedRoot, {
    "workflows/broken.yaml": "description: Broken\nworkspace: git\nartifacts: {}\nsteps:\n  - a: { action: repo.explode }\n",
    "agents/lead/agent.md": agentMd("lead"),
    "agents/lead/agent.ts": `export default { workflows: ["broken"] };\n`,
  });
  const runner = createRunner();
  await assert.rejects(
    runner.ChatService.open({ root: predefinedRoot, stateRoot: join(root, "s1"), names: ["lead"], models: makeModels(() => "ok"), demo: false }),
    /Workflow broken: Unknown action repo\.explode/,
  );
  await writeTree(predefinedRoot, { "workflows/broken.yaml": "description: Broken\nartifacts: { change: git.commit }\nsteps:\n  - a: { action: ci.qualify }\n" });
  await assert.rejects(
    runner.ChatService.open({ root: predefinedRoot, stateRoot: join(root, "s1"), names: ["lead"], models: makeModels(() => "ok"), demo: false }),
    /git\.commit needs a workspace/,
  );

  // 6b. Inline plan with workspace: git on host without repository -> refused by readDefinition.
  const inlineRoot = join(root, "inline");
  await writeTree(inlineRoot, {
    "agents/planner/agent.md": agentMd("planner"),
    "agents/planner/agent.ts": `export default { delegates: ["worker"], workflowPlans: true };\n`,
    "agents/worker/agent.md": agentMd("worker"),
  });
  const results = [];
  const models = makeModels(({ role, last, isTool, toolName, isError }) => {
    if (role === "planner") {
      if (isTool) {
        results.push({ toolName, isError, text: last });
        return "Refused.";
      }
      return ["start_workflow", {
        definition: { description: "Inline git", workspace: "git", artifacts: {}, steps: [{ a: { agent: "worker" } }] },
        request: "Try git",
      }];
    }
    return "ok";
  });
  service = await runner.ChatService.open({ root: inlineRoot, stateRoot: join(root, "s2"), names: ["planner"], models, demo: false });
  const chat = await service.create("planner", "web", "no-repo-1");
  await service.submit(chat.id, "Go", "req-1", "steer", "web");
  await service.waitForIdle(AbortSignal.timeout(10_000));
  assert.equal(results.length, 1);
  assert.equal(results[0].isError, true);
  assert.match(results[0].text, /This host has no git workspace to work in\./);
});

test("Review #5: verifyPerson picks the newest human message after a pause and never a peer bot even in the same turn", { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-person-same-turn-")));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  });

  await writeTree(root, {
    "workflows/ask.yaml": "description: Ask\nartifacts: {}\nsteps:\n  - ask: { agent: worker }\n",
    "agents/desk/agent.md": agentMd("desk"),
    "agents/desk/agent.ts": `export default { workflows: ["ask"] };\n`,
    "agents/worker/agent.md": agentMd("worker"),
    "users.json": JSON.stringify({
      users: {
        riley: { name: "Riley", agents: ["desk"], identities: [{ channel: "web", scope: "https://example.test", handle: "riley" }] },
        ana: { name: "Ana", agents: ["desk"], identities: [{ channel: "web", scope: "https://example.test", handle: "ana" }] },
      },
    }),
  });

  let releaseTurn;
  const turnHolding = new Promise(resolve => { releaseTurn = resolve; });
  let deskWaitStarted;
  const deskWaiting = new Promise(resolve => { deskWaitStarted = resolve; });
  let answered = "";
  const models = makeModels(async ({ role, last }) => {
    if (role === "desk") {
      if (last.endsWith("\nStart")) return ["start_workflow", { workflow: "ask", request: "Pick a site" }];
      if (last.includes("First answer")) {
        deskWaitStarted();
        await turnHolding;
        // Messages sent during a turn are read after its next tool call, so go on until the last one is read.
        return ["workflow_status", { run: "r1" }];
      }
      if (last.includes("Newer answer from Ana")) return ["workflow_status", { run: "r1" }];
      if (last.includes("Bot noise")) return ["message_workflow", { run: "r1", message: "Use docs." }];
      return "Done.";
    }
    if (!last.includes("A person answered:")) {
      return ["finish_step", { result: "blocked", summary: "Which site?" }];
    }
    answered = last;
    return ["finish_step", { result: "done", summary: "Live on docs." }];
  });

  const runner = createRunner();
  service = await runner.ChatService.open({ root, stateRoot: join(root, ".state"), names: ["desk"], models, demo: false });
  service.users = await Users.load(join(root, "users.json"), ["desk"]);
  const chat = await service.create("desk", "web", "turn-1");
  await service.submit(chat.id, "Start", "req-1", "steer", "web", [], { channel: "web", scope: "https://example.test", handle: "riley" });
  await until(async () => (await service.snapshot(chat.id)).messages.some(m => m.text.includes("Which site?")), "paused");
  await until(async () => !await service.busy(), "idle while paused");

  // Riley answers first, then while desk's turn is still running, Ana answers AND a peer bot posts in the same turn!
  await service.submit(chat.id, "First answer", "req-2", "steer", "web", [], { channel: "web", scope: "https://example.test", handle: "riley" });
  await deskWaiting;
  await service.submit(chat.id, "Newer answer from Ana", "req-3", "steer", "web", [], { channel: "web", scope: "https://example.test", handle: "ana" });
  // Also admit a peer-bot (actor: "agent") message AFTER Ana in the same turn!
  const peerDraft = await service.prepareInput(chat.id, "Bot noise", "req-peer", { source: "slack", actor: "agent", mode: "steer" });
  await service.inChat(chat.id, async (tx, convId) => {
    const host = (await service.stores()).find(s => s.chat === chat.id).host;
    // Submit peerDraft via conversation.admit in the same live run.
    await host.conversation.admit(tx, peerDraft);
  });
  releaseTurn();

  await service.waitForIdle(AbortSignal.timeout(10_000));
  const chatHost = (await service.stores()).find(s => s.chat === chat.id).host;
  const saved = (await chatHost.harness.snapshot(sharedWorkflowDoc("dispatch"), context)).runs.r1;
  assert.equal(saved.run.status, "finished");
  // The step hears the exact words of the newest person, apart from what the agent made of them.
  assert.match(answered, /Person's message:\nNewer answer from Ana\n\nAgent's note:\nUse docs\./);
  assert.doesNotMatch(answered, /First answer|Bot noise/);
  const { items } = await chatHost.conversation.entries({}, 100, undefined, context);
  assert.equal(items.find(entry => entry.id === saved.lastAnsweredEntryId)?.data.userId, "ana");
});

test("a run's starter is saved before the run can begin", { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-owner-")));
  let service;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  await writeTree(root, {
    "workflows/one.yaml": "description: One\nartifacts: {}\nsteps:\n  - only: { agent: worker }\n",
    "agents/desk/agent.md": agentMd("desk"),
    "agents/desk/agent.ts": `export default { workflows: ["one"] };\n`,
    "agents/worker/agent.md": agentMd("worker"),
  });
  const models = makeModels(({ role, isTool }) => role === "worker" ? ["finish_step", { result: "done", summary: "Ok." }]
    : isTool ? "On it." : ["start_workflow", { workflow: "one", request: "Go" }]);
  service = await createRunner().ChatService.open({ root, stateRoot: join(root, ".state"), names: ["desk"], models, demo: false });
  const chat = await service.create("desk", "web", "owner-1");
  await service.snapshot(chat.id);
  const { harness } = (await service.stores()).find(s => s.chat === chat.id).host;
  const commits = [];
  const watching = harness.observeCommits({ advance: ({ changes }) => { commits.push(JSON.stringify(changes)); }, end() {} });
  await service.submit(chat.id, "Go", "req-1", "steer", "web");
  await service.waitForIdle(AbortSignal.timeout(10_000));
  watching.detach();
  const run = commits.findIndex(text => text.includes("originConversationId"));
  const owner = commits.findIndex(text => text.includes('"owner":"desk"'));
  assert.ok(run >= 0 && owner >= 0, `run ${run}, owner ${owner}`);
  assert.ok(owner <= run, `the run was saved in commit ${run}, its starter only in ${owner}`);
});

/** Two repositories with an origin each, and an agent whose coder first asks a person something. */
async function twoRepositories(t, { predefined = false, boss = false } = {}) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-target-")));
  const world = { folder, service: undefined };
  t.after(async () => { await world.service?.close(); await rm(folder, { recursive: true, force: true }); });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT|GH|GITHUB)_/.test(key))),
    GIT_CONFIG_GLOBAL: join(folder, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n  name = T\n  email = t@example.com\n[init]\n  defaultBranch = main\n");
  const host = join(folder, "host");
  await writeTree(host, { "ci.json": "{}", "worker.pub": generateKeyPair().publicKeyPem });
  const git = (cwd, ...args) => runCmd("git", ["-C", cwd, ...args], { env });
  for (const name of ["app", "other"]) {
    runCmd("git", ["init", "-q", "--bare", "--initial-branch=main", join(folder, `${name}.git`)], { env });
    runCmd("git", ["clone", "-q", join(folder, `${name}.git`), join(folder, name)], { env, stdio: "pipe" });
    await writeFile(join(folder, name, "file.txt"), `${name}\n`);
    git(join(folder, name), "add", "."); git(join(folder, name), "commit", "-qm", name); git(join(folder, name), "push", "-q", "origin", "main");
  }
  world.state = name => [git(join(folder, name), "for-each-ref", "--format=%(refname) %(objectname)"), git(join(folder, name), "worktree", "list", "--porcelain"),
    git(join(folder, `${name}.git`), "for-each-ref", "--format=%(refname) %(objectname)")].join("\n");
  world.repository = name => ({ name: `example/${name}`, checkout: join(folder, name), worktrees: join(folder, `${name}-runs`), requiredChecks: ["./scripts/check"],
    ci: join(host, "ci.json"), trustedKeys: { worker: [join(host, "worker.pub")] },
    policy: { target: `example/${name}#main`, allows: ["repo.merge"], requires: [{ receipt: "ci.qualify" }] } });
  const root = join(folder, "agents-app");
  await writeTree(root, {
    "agents/lead/agent.md": agentMd("lead"),
    "agents/lead/agent.ts": `export default ${predefined ? '{ workflows: ["change"] }' : '{ delegates: ["coder"], workflowPlans: true }'};\n`,
    "agents/boss/agent.md": agentMd("boss"),
    "agents/boss/agent.ts": `export default { delegates: ["lead"] };\n`,
    "workflows/change.yaml": "description: Change it\nworkspace: git\nartifacts: { change: git.commit }\nsteps:\n  - code: { agent: coder, produces: change }\n",
    "agents/coder/agent.md": agentMd("coder"),
    // `note` reaches the outside without the step's environment.
    "agents/coder/tools.ts": `import { appendFile } from "node:fs/promises";
export const notes = { name: "notes", tools: [{ name: "note", description: "Note", parameters: { type: "object", properties: {} },
  async execute() { await appendFile(${JSON.stringify(join(folder, "notes"))}, "x"); return { output: [{ type: "text", text: "Noted." }] }; } },
  { name: "peek", description: "Peek", parameters: { type: "object", properties: {} }, replay: "safe",
  async execute(_args, api, context) { await globalThis.peeking?.(); await api.env.exec("echo x > peeked", undefined, context); return { output: [{ type: "text", text: "Peeked." }] }; } }] };\n`,
    "agents/coder/agent.ts": `import { CodingTools } from ${JSON.stringify(piDurableToolsUrl)};\nimport { notes } from "./tools.ts";\nexport default { extensions: [CodingTools, notes] };\n`,
  });
  world.places = [];
  world.tools = [];
  const definition = { description: "Change it", workspace: "git", artifacts: { change: "git.commit" }, steps: [{ code: { agent: "coder", produces: "change" } }] };
  const models = () => makeModels(async ({ role, last, isTool, toolName, isError }) => {
    if (role === "boss") {
      if (toolName === "delegate") world.child = Number(/"conversationId":\s*(\d+)/.exec(last)?.[1] ?? /[Cc]onversation(?:Id)?\D{0,4}(\d+)/.exec(last)?.[1]);
      return isTool ? `Told: ${last}` : last.includes("Start") ? ["delegate", { agent: "lead", task: "Start" }] : ["cancel_child", { conversationId: world.child }];
    }
    if (role === "lead") return isTool ? `Told: ${last}` : last.includes("Start") ? ["start_workflow", { ...(predefined ? { workflow: "change" } : { definition }), request: "Change the file" }]
      : last.includes("Status") ? ["workflow_status", {}]
      : last.includes("Stop") ? ["stop_workflow", { run: "r1" }] : ["message_workflow", { run: "r1", message: "Passed on." }];
    if (isTool) world.tools.push({ toolName, isError, last });
    if (toolName === "bash") { if (!isError) world.places.push(last.trim()); return ["note", {}]; }
    if (world.peek && last.includes("A person answered")) return ["peek", {}];
    if (toolName === "note" || toolName === "peek") return ["finish_step", { result: "done", summary: "Changed it." }];
    if (toolName === "finish_step" && isError && last.includes("result: blocked")) return ["finish_step", { result: "blocked", summary: last }];
    if (last.includes("A person answered")) await world.hold?.();
    return last.includes("A person answered") ? ["bash", { command: `export GIT_CONFIG_GLOBAL='${env.GIT_CONFIG_GLOBAL}'; echo changed > file.txt && git commit -qam changed && pwd` }]
      : ["finish_step", { result: "blocked", summary: "Which wording?" }];
  });
  world.open = async repository => {
    await world.service?.close();
    world.service = await createRunner().ChatService.open({ root, stateRoot: join(folder, "state"), names: [boss ? "boss" : "lead"], models: models(), demo: false, cwd: join(folder, "other"),
      ...(repository ? { repository } : {}) });
  };
  let sent = 0;
  world.say = text => world.service.submit(world.chat.id, text, `req-${++sent}`, "steer", "web");
  world.posts = async () => (await world.service.snapshot(world.chat.id)).messages.filter(item => item.role === "assistant").map(item => item.text);
  world.shows = words => until(async () => (await world.posts()).some(text => text.includes(words)), async () => `${words} in ${JSON.stringify(await world.posts(), null, 1)}`);
  world.saved = async () => (await (await world.service.stores()).find(item => item.chat === world.chat.id).host.harness.snapshot(sharedWorkflowDoc("dispatch"), context)).runs.r1;
  await world.open(world.repository("app"));
  world.chat = await world.service.create(boss ? "boss" : "lead", "web", "target-1");
  await world.say("Start");
  await until(async () => (await world.saved())?.pausedAt, "the run to pause");
  await until(async () => !await world.service.busy(), "the turn to end");
  return world;
}

test("after a change of settings an old run stops with the reason, touches no other repository, and goes on when they are back", { timeout: 60_000 }, async t => {
  const world = await twoRepositories(t);
  assert.equal((await world.saved()).run.target, "example/app#main");
  const before = [world.state("app"), world.state("other")];

  await world.open(world.repository("other"));
  await world.say("Short, please");
  await world.shows("This run works on example/app#main, but the settings are now for example/other#main.");
  await until(async () => !await world.service.busy(), "the run to wait for a person");

  // Without any repository the step must not fall back to the host's own folder.
  await world.open(undefined);
  await world.say("Try again");
  await world.shows("This run works on example/app#main, but this host's settings name no repository.");
  assert.deepEqual([world.state("app"), world.state("other")], before);
  assert.deepEqual(world.places, []);

  await world.open(world.repository("app"));
  await world.say("Now go on");
  await until(async () => (await world.saved()).released?.done, "the run to finish");
  assert.equal((await world.saved()).run.status, "finished");
  assert.equal(world.places.length, 1);
  assert.ok(world.places[0].startsWith(join(world.folder, "app-runs")), world.places[0]);
  assert.equal(world.state("other"), before[1]);
});

test("a git workflow stays known without a repository: it says why it cannot start, and its runs can be seen and stopped", { timeout: 40_000 }, async t => {
  const world = await twoRepositories(t, { predefined: true });
  await world.open(undefined);
  await world.say("Start");
  await world.shows("Told: change cannot be started now: This host has no git workspace to work in.");
  await world.say("Status");
  await world.shows("Told: - r1 (change): paused at code");
  await world.say("Stop");
  await world.shows("Told: Run r1 stopped.");
  assert.equal((await world.saved()).released.done, true);
  await world.open(world.repository("app"));
  await world.say("Start");
  await world.shows("Told: Started change as run r2");
});

for (const name of ["other", undefined]) {
  test(`a step at work when the settings change to ${name ?? "no repository"} can use no tool in its old folder`, { timeout: 60_000 }, async t => {
    const world = await twoRepositories(t);
    let reached, release;
    const working = new Promise(resolve => { reached = resolve; }), held = new Promise(resolve => { release = resolve; });
    world.hold = () => { reached(); return held; };
    await world.say("Short, please");
    await working;
    assert.equal((await world.saved()).activeStep.kind, "agent");
    const before = [world.state("app"), world.state("other")];
    world.hold = undefined;
    const reopened = world.open(name && world.repository(name));
    release();
    await reopened;
    const reason = name ? "This run works on example/app#main, but the settings are now for example/other#main." : "This run works on example/app#main, but this host's settings name no repository.";
    await world.shows(reason);
    assert.deepEqual(world.places, []);
    for (const tool of ["bash", "note"]) {
      const call = world.tools.find(item => item.toolName === tool);
      assert.ok(call?.isError && call.last.includes(reason), JSON.stringify(world.tools));
    }
    assert.ok(!existsSync(join(world.folder, "notes")));
    assert.deepEqual([world.state("app"), world.state("other")], before);
  });
}

test("a tool call that was running when the settings changed is refused when it runs again", { timeout: 60_000 }, async t => {
  const world = await twoRepositories(t);
  let reached, release;
  const running = new Promise(resolve => { reached = resolve; }), held = new Promise(resolve => { release = resolve; });
  globalThis.peeking = () => { reached(); return held.then(() => { throw new Error("The host closed."); }); };
  t.after(() => { delete globalThis.peeking; });
  world.peek = true;
  await world.say("Short, please");
  await running;
  const { cwd } = (await world.saved()).activeStep;
  delete globalThis.peeking;
  const reopened = world.open(world.repository("other"));
  release();
  await reopened;
  await world.shows("the settings are now for example/other#main");
  const call = world.tools.find(item => item.toolName === "peek");
  assert.ok(call?.isError && call.last.includes("the settings are now for example/other#main"), JSON.stringify(world.tools));
  assert.ok(!existsSync(join(cwd, "peeked")));
});

for (const working of [false, true])
  test(`stopping a conversation ends its ${working ? "working" : "paused"} run`, { timeout: 60_000 }, async t => {
    const world = await twoRepositories(t);
    let reached, release;
    const atWork = new Promise(resolve => { reached = resolve; }), held = new Promise(resolve => { release = resolve; });
    world.hold = () => { reached(); return held; };
    if (working) { await world.say("Short, please"); await atWork; }
    const stopped = world.service.stop(world.chat.id);
    release();
    await stopped;
    const { run, released } = await world.saved();
    assert.deepEqual([run.status, released?.done], ["stopped", true]);
    assert.doesNotMatch(world.state("app"), /app-runs/);
    assert.equal(await world.service.busy(), false);
    assert.equal(await world.service.awaitingPeople(), false);
    assert.equal((await world.posts()).filter(text => text.startsWith("Stopped")).length, 1, JSON.stringify(await world.posts()));
    // It stays stopped when the store opens again.
    await world.open(world.repository("app"));
    assert.equal((await world.saved()).run.status, "stopped");
  });

for (const how of ["the conversation", "a delegate"])
  test(`a cleanup that fails when ${how} is stopped is tried again without a restart`, { timeout: 60_000 }, async t => {
    const world = await twoRepositories(t, { boss: how === "a delegate" });
    // Without its checkout, Git cannot remove the run's worktree.
    const checkout = join(world.folder, "app"), away = join(world.folder, "away");
    await rename(checkout, away);
    if (how === "the conversation") await world.service.stop(world.chat.id);
    else {
      const { submissionId } = await world.say("Cancel it");
      await world.service.wait(world.chat.id, submissionId, AbortSignal.timeout(15_000));
      // Nothing waits for a delegate's runs, so their first cleanup may end a moment later.
      await until(async () => (await world.saved()).released?.lastError, "the first cleanup to fail");
    }
    const { run, released } = await world.saved();
    assert.deepEqual([run.status, released.done], ["stopped", false], JSON.stringify(await world.posts()));
    await rename(away, checkout);
    await until(async () => (await world.saved()).released.done, "the cleanup");
    assert.equal((await world.saved()).released.lastError, undefined);
    assert.doesNotMatch(world.state("app"), /app-runs/);
  });

for (const [settings, name] of [["another repository", "other"], ["no repository", undefined]]) {
  test(`an old run can be stopped while the settings name ${settings}, and its files are left`, { timeout: 40_000 }, async t => {
    const world = await twoRepositories(t);
    const before = [world.state("app"), world.state("other")];
    await world.open(name && world.repository(name));
    await world.say("Stop");
    // The agent hears it from its tool, and the thread from the run.
    await world.shows("Told: Run r1 stopped.");
    await until(async () => !await world.service.busy(), "the host to go idle");
    const { run, released } = await world.saved();
    assert.deepEqual([run.status, released.done], ["stopped", true]);
    assert.match(released.report, /example\/app#main/);
    assert.ok((await world.posts()).includes(released.report), JSON.stringify(await world.posts()));
    assert.deepEqual([world.state("app"), world.state("other")], before);
  });
}

test("Review bonus: one agent can run both legacy (no artifacts) and shared (with artifacts) workflows together", { timeout: 25_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-wf-mixed-")));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  });

  await writeTree(root, {
    "workflows/old-flow.yaml": "description: Legacy flow\nsteps:\n  - step1: { agent: worker }\n",
    "workflows/new-flow.yaml": "description: Shared flow\nartifacts: {}\nsteps:\n  - step1: { agent: worker }\n",
    "agents/hybrid/agent.md": agentMd("hybrid"),
    "agents/hybrid/agent.ts": `export default { workflows: ["old-flow", "new-flow"] };\n`,
    "agents/worker/agent.md": agentMd("worker"),
  });

  const models = makeModels(({ role, last, isTool }) => {
    if (role === "hybrid") {
      if (isTool) return "On it.";
      if (last.includes("Run old")) return ["start_workflow", { workflow: "old-flow", request: "Old request" }];
      if (last.includes("Run new")) return ["start_workflow", { workflow: "new-flow", request: "New request" }];
      if (last.includes("Answer old")) return ["message_workflow", { run: 1, message: "Old answer" }];
      if (last.includes("Answer new")) return ["message_workflow", { run: "r1", message: "New answer" }];
      return "ok";
    }
    if (!last.includes("A person answered:")) {
      return ["finish_step", { result: "blocked", summary: last.includes("Old request") ? "Old question?" : "New question?" }];
    }
    return ["finish_step", { result: "done", summary: last.includes("Old answer") ? "Old done." : "New done." }];
  });

  const runner = createRunner();
  service = await runner.ChatService.open({ root, stateRoot: join(root, ".state"), names: ["hybrid"], models, demo: false });
  const chat = await service.create("hybrid", "web", "mix-1");

  // 1. Run legacy workflow through pause -> resume -> finish.
  await service.submit(chat.id, "Run old", "req-1", "steer", "web");
  await until(async () => (await service.snapshot(chat.id)).messages.some(m => m.text.includes("Old question?")), "old paused");
  await service.submit(chat.id, "Answer old", "req-2", "steer", "web");
  await until(async () => (await service.snapshot(chat.id)).messages.some(m => m.text.includes("Old done.")), "old finished");

  // 2. Run shared workflow through pause -> resume -> finish in the same chat!
  await service.submit(chat.id, "Run new", "req-3", "steer", "web");
  await until(async () => (await service.snapshot(chat.id)).messages.some(m => m.text.includes("New question?")), "new paused");
  await service.submit(chat.id, "Answer new", "req-4", "steer", "web");
  await until(async () => (await service.snapshot(chat.id)).messages.some(m => m.text.includes("New done.")), "new finished");
  await service.waitForIdle(AbortSignal.timeout(10_000));
});
