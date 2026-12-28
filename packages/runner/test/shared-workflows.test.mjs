import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createCliCiClient } from "@dispatch/ci/client";
import { localCommand } from "@dispatch/ci/command";
import { generateKeyPair } from "@dispatch/ci/receipt";
import { createRunner, prepareHostRepository } from "../dist/index.js";
import { connectClient, readClientConnection } from "../dist/client.js";
import { enableGatewayUsage, gatewayUsageHeader } from "../dist/gateway-usage.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const runnerDist = join(here, "..", "dist");
const serviceCli = join(runnerDist, "service-cli.js");
const ciCliPath = join(here, "..", "..", "ci", "dist", "cli.js");
const codingWorkflowPath = join(here, "..", "..", "workflow", "workflows", "coding.yaml");
const codingWorkflowYaml = await readFile(codingWorkflowPath, "utf8");
const piDurableToolsUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-durable/tools"))).href;
const fauxProviderUrl = pathToFileURL(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/providers/faux"))).href;

const REPO_NAME = "example/app";
const WORKER_NAME = "test-worker";

function runCmd(cmd, args, options = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", ...options }).trim();
}

async function until(check, label, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) {
      const detail = typeof label === "function" ? await label() : label;
      assert.fail(`Timed out waiting for ${detail}`);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const agentMd = (role, extra = "") => `---\ndescription: The ${role}\nmodel: { provider: faux, id: faux-1 }\n---\nYou are the ${role}.${extra ? `\n${extra}` : ""}\n`;

/** Stand-in `gh` CLI supporting `pr create` and `pr list` over the local bare repo. */
const fakeGhScript = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const folder = process.env.FAKE_GITHUB;
const origin = join(folder, "origin.git");
const file = join(folder, "pulls.json");
const pulls = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
const save = () => writeFileSync(file, JSON.stringify(pulls, null, 2));
const git = (...args) => execFileSync("git", ["-C", origin, ...args], { encoding: "utf8" }).trim();
const fail = msg => { console.error(msg); process.exit(1); };

const { values, positionals: [area, action] } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    base: { type: "string" },
    head: { type: "string" },
    title: { type: "string" },
    body: { type: "string" },
    state: { type: "string" },
    limit: { type: "string" },
    json: { type: "string" },
  },
});

if (area !== "pr") fail("Unexpected gh command: " + process.argv.slice(2).join(" "));

if (action === "create") {
  const existing = pulls.find(item => item.headRefName === values.head && item.state === "OPEN");
  if (existing) {
    console.log(existing.url);
    process.exit(0);
  }
  git("rev-parse", "--verify", "refs/heads/" + values.head);
  const number = pulls.length + 1;
  const pull = {
    number,
    url: "https://github.com/" + values.repo + "/pull/" + number,
    state: "OPEN",
    headRefName: values.head,
    baseRefName: values.base ?? "main",
  };
  pulls.push(pull);
  save();
  // Optional trigger: move origin/main right after the PR opens to test behind/updateFromBase.
  const moveFlag = join(folder, "move-main-on-pr");
  if (existsSync(moveFlag)) {
    rmSync(moveFlag);
    const parent = git("rev-parse", "refs/heads/main");
    const blob = execFileSync("git", ["-C", origin, "hash-object", "-w", "--stdin"], { input: "Concurrent main change\\n", encoding: "utf8" }).trim();
    const lsTree = git("ls-tree", parent);
    const newTree = execFileSync("git", ["-C", origin, "mktree"], {
      input: lsTree + "\\n100644 blob " + blob + "\\tconcurrent.txt\\n",
      encoding: "utf8",
    }).trim();
    const nextMain = git("commit-tree", newTree, "-p", parent, "-m", "Concurrent change on main");
    git("update-ref", "refs/heads/main", nextMain, parent);
    writeFileSync(join(folder, "moved-main-sha"), nextMain);
  }
  console.log(pull.url);
} else if (action === "list") {
  const matches = pulls
    .filter(item => (!values.head || item.headRefName === values.head) && (!values.state || values.state === "all" || item.state.toLowerCase() === values.state.toLowerCase()))
    .reverse()
    .slice(0, values.limit ? Number(values.limit) : 10)
    .map(item => {
      let headRefOid = "";
      try { headRefOid = git("rev-parse", "refs/heads/" + item.headRefName); } catch { headRefOid = ""; }
      return { number: item.number, url: item.url, headRefOid, state: item.state };
    });
  console.log(JSON.stringify(matches));
} else {
  fail("Unexpected gh pr action: " + action);
}
`;

/** Scripted Pi faux provider module loaded by the real `dispatch-service` process via `host.json`. */
const scriptedProviderSource = `
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(fauxProviderUrl)};

const textOf = msg => typeof msg?.content === "string"
  ? msg.content
  : (msg?.content ?? []).filter(part => part.type === "text").map(part => part.text).join("\\n");

function readState(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { coderAttempt: 0, reviewCount: 0, briefs: [] };
}
function writeState(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2));
}

export function scriptedProvider(folder, scenario) {
  const stateFile = join(folder, "script-state.json");
  const toolLogFile = join(folder, "tool-results.jsonl");
  const reviewLogFile = join(folder, "reviewer-observations.jsonl");
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });

  const reply = async (context) => {
    faux.appendResponses([reply]);
    const system = JSON.stringify(context.messages.filter(m => m.role === "system"));
    const roleMatch = /You are the ([a-z-]+)\\./.exec(system);
    const role = roleMatch ? roleMatch[1] : "unknown";
    const nonSystem = context.messages.filter(m => m.role !== "system");
    const last = nonSystem.at(-1);
    const lastText = textOf(last);
    const isTool = last?.role === "toolResult";
    const toolName = isTool ? last.toolName : undefined;
    const state = readState(stateFile);

    if (role === "lead" || role === "quiet-lead") {
      if (isTool) {
        appendFileSync(toolLogFile, JSON.stringify({ role, toolName, isError: !!last.isError, text: lastText }) + "\\n");
        if (toolName === "start_workflow" && last.isError && !state.triedChangePlan) {
          state.triedChangePlan = true;
          writeState(stateFile, state);
          return fauxAssistantMessage(fauxToolCall("change_plan", {
            run: "r1",
            base: "deadbeef",
            reason: "try to change plan",
            definition: { description: "x", artifacts: {}, steps: [{ s: { agent: "coder" } }] },
          }), { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("Handled: " + lastText);
      }
      if (lastText.includes("Try inline plan")) {
        return fauxAssistantMessage(fauxToolCall("start_workflow", {
          definition: {
            description: "Inline without permission",
            workspace: "git",
            artifacts: { change: "git.commit" },
            steps: [{ code: { agent: "coder", produces: "change" } }],
          },
          request: "Inline attempt",
        }), { stopReason: "toolUse" });
      }
      if (lastText.includes("Stop it")) {
        return fauxAssistantMessage(fauxToolCall("stop_workflow", { run: "r1" }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("start_workflow", { workflow: "coding", request: lastText }), { stopReason: "toolUse" });
    }

    if (role === "planner") {
      if (isTool) {
        appendFileSync(toolLogFile, JSON.stringify({ role, toolName, isError: !!last.isError, text: lastText }) + "\\n");
        return fauxAssistantMessage("Started custom plan.");
      }
      return fauxAssistantMessage(fauxToolCall("start_workflow", {
        definition: {
          description: "Skip review and try to merge",
          workspace: "git",
          artifacts: { change: "git.commit", pr: "github.pull-request" },
          steps: [
            { tests: { agent: "test-lead", produces: "change" } },
            { code: { agent: "coder", produces: "change" } },
            { qualify: { action: "ci.qualify", uses: "change", sendBackTo: { failed: "code" }, maxRounds: 2 } },
            { open: { agent: "pr-maker", uses: "change", produces: "pr" } },
            { merge: { action: "repo.merge", uses: ["change", "pr"], sendBackTo: "code", maxRounds: 2 } },
          ],
        },
        request: lastText,
      }), { stopReason: "toolUse" });
    }

    if (role === "test-lead") {
      if (!isTool) {
        state.briefs.push({ role, text: lastText });
        writeState(stateFile, state);
        const sleepLine = scenario === "kill-during-ci"
          ? "sleep 0.9\\n"
          : scenario === "stop-during-ci"
            ? "sleep 20\\n"
            : "";
        const script = "#!/bin/sh\\nset -e\\n" + sleepLine + 'sh greet.sh | grep -qx "Hello, world!"\\n';
        const cmd = [
          "cat <<'EOF' > scripts/check",
          script.trimEnd(),
          "EOF",
          "chmod +x scripts/check",
          "git add scripts/check",
          'git commit -qm "Add greeting check"',
          "git rev-parse HEAD",
        ].join("\\n");
        return fauxAssistantMessage(fauxToolCall("bash", { command: cmd }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("finish_step", {
        result: "done",
        summary: "Added greeting check.\\n\\nFull test details: scripts/check requires exact output Hello, world!.",
      }), { stopReason: "toolUse" });
    }

    if (role === "coder") {
      if (!isTool) {
        state.briefs.push({ role, text: lastText });
        state.coderAttempt += 1;
        const attempt = state.coderAttempt;
        writeState(stateFile, state);
        let greet;
        let msg;
        if (scenario === "full-rejections" && attempt === 1) {
          greet = 'echo "Hello, wrong!"\\n';
          msg = "Buggy greeting for CI rejection";
        } else if (scenario === "full-rejections" && attempt === 2) {
          greet = '# TODO: remove debug\\necho "Hello, world!"\\n';
          msg = "Working greeting with TODO for review rejection";
        } else {
          greet = 'echo "Hello, world!"\\n';
          msg = "Clean greeting implementation";
        }
        const cmd = [
          "cat <<'EOF' > greet.sh",
          greet.trimEnd(),
          "EOF",
          "git add greet.sh",
          'git commit -qm "' + msg + '"',
          "git rev-parse HEAD",
        ].join("\\n");
        return fauxAssistantMessage(fauxToolCall("bash", { command: cmd }), { stopReason: "toolUse" });
      }
      const sha = lastText.trim().split(/\\s+/).at(-1);
      return fauxAssistantMessage(fauxToolCall("finish_step", {
        result: "done",
        summary: "Committed " + sha.slice(0, 12) + ".\\n\\nFull coder notes for attempt " + state.coderAttempt + " (commit " + sha + ").",
      }), { stopReason: "toolUse" });
    }

    if (role === "code-reviewer") {
      if (!isTool) {
        state.briefs.push({ role, text: lastText });
        writeState(stateFile, state);
        return fauxAssistantMessage(fauxToolCall("bash", {
          command: 'printf "HEAD=%s\\nBRANCH=%s\\n" "$(git rev-parse HEAD)" "$(git branch --show-current)" && cat greet.sh',
        }), { stopReason: "toolUse" });
      }
      const head = /HEAD=([0-9a-f]{40})/.exec(lastText)?.[1] ?? "";
      const branch = /BRANCH=(.*)/.exec(lastText)?.[1] ?? "";
      appendFileSync(reviewLogFile, JSON.stringify({ head, branch, text: lastText }) + "\\n");
      if (lastText.includes("TODO: remove debug")) {
        return fauxAssistantMessage(fauxToolCall("finish_step", {
          result: "changes",
          summary: "Remove the TODO debug comment.\\n\\nFull review findings: greet.sh still has # TODO: remove debug at " + head + ".",
        }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("finish_step", {
        result: "done",
        summary: "Review passed for " + head.slice(0, 12) + ".\\n\\nFull review sign-off for " + head + ".",
      }), { stopReason: "toolUse" });
    }

    if (role === "pr-maker") {
      if (!isTool) {
        state.briefs.push({ role, text: lastText });
        writeState(stateFile, state);
        const cmd = [
          'BRANCH=$(git branch --show-current)',
          'git push -q -u origin "$BRANCH"',
          'if ! gh pr list --repo ${REPO_NAME} --head "$BRANCH" --state open --limit 1 --json number | grep -q \\'"number"\\'; then',
          '  gh pr create --repo ${REPO_NAME} --head "$BRANCH" --base main --title "Greet world" --body "Implements greeting"',
          'fi',
        ].join("\\n");
        return fauxAssistantMessage(fauxToolCall("bash", { command: cmd }), { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(fauxToolCall("finish_step", {
        result: "done",
        summary: "Pull request is up to date.\\n\\nFull PR details for merge step.",
      }), { stopReason: "toolUse" });
    }

    return fauxAssistantMessage("ok");
  };

  faux.setResponses([reply]);
  return faux.provider;
}
`;

const defaultPolicy = {
  target: `${REPO_NAME}#main`,
  allows: ["repo.merge"],
  requires: [
    { receipt: "ci.qualify" },
    { review: "code-reviewer", independent: true },
  ],
};

/** Set up an isolated test scene: real bare Git repo, real checkout, real @dispatch/ci config & Ed25519 keys,
 * stand-in `gh`, application with verbatim `coding.yaml`, and helpers to spawn/kill/reopen `dispatch-service`. */
async function setupScene(t, options = {}) {
  const scenario = options.scenario ?? "clean";
  const folder = await realpath(await mkdtemp(join(tmpdir(), "dispatch-shared-wf-")));
  const processes = new Set();
  const clients = new Set();

  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    for (const child of processes) {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit").catch(() => {});
      }
    }
    await rm(folder, { recursive: true, force: true });
  });

  const binDir = join(folder, "bin");
  const appDir = join(folder, "app");
  const ciDir = join(folder, "ci");
  const ciStateDir = join(ciDir, "state");
  const originDir = join(folder, "origin.git");
  const checkoutDir = join(folder, "checkout");
  const worktreesDir = join(folder, "worktrees");
  const stateRoot = join(folder, "state");
  const socketPath = join(folder, "run", "host.sock");

  await mkdir(binDir, { recursive: true });
  await mkdir(appDir, { recursive: true });
  await mkdir(ciStateDir, { recursive: true });
  await mkdir(worktreesDir, { recursive: true });

  const ghPath = join(binDir, "gh");
  await writeFile(ghPath, fakeGhScript, { mode: 0o755 });

  const inherited = Object.entries(process.env).filter(([k]) => !/^(GIT|GH|GITHUB)_/.test(k));
  const env = {
    ...Object.fromEntries(inherited),
    PATH: `${binDir}:${process.env.PATH}`,
    FAKE_GITHUB: folder,
    GH_CONFIG_DIR: join(folder, "gh-config"),
    GIT_CONFIG_GLOBAL: join(folder, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  await writeFile(
    env.GIT_CONFIG_GLOBAL,
    "[user]\n  name = Test Bot\n  email = test@example.com\n[init]\n  defaultBranch = main\n[core]\n  excludesFile = /dev/null\n  attributesFile = /dev/null\n",
  );

  // Real local bare Git repository + clone + post-receive hook.
  runCmd("git", ["init", "-q", "--bare", "--initial-branch=main", originDir], { env });
  runCmd("git", ["clone", "-q", originDir, checkoutDir], { env });
  await mkdir(join(checkoutDir, "scripts"), { recursive: true });
  await writeFile(join(checkoutDir, "README.md"), "# Example App\n");
  await writeFile(join(checkoutDir, "greet.sh"), 'echo "Hello"\n');
  await writeFile(join(checkoutDir, "scripts/check"), '#!/bin/sh\nset -e\nsh greet.sh | grep -q Hello\n', { mode: 0o755 });
  runCmd("git", ["-C", checkoutDir, "add", "."], { env });
  runCmd("git", ["-C", checkoutDir, "commit", "-qm", "Initial commit"], { env });
  runCmd("git", ["-C", checkoutDir, "push", "-q", "-u", "origin", "main"], { env });

  const postReceivePath = join(originDir, "hooks", "post-receive");
  const mergePushLog = join(folder, "merge-pushes.log");
  const killOnMergeFile = join(folder, "kill-on-merge");
  await writeFile(
    postReceivePath,
    [
      "#!/bin/sh",
      "while read oldrev newrev refname; do",
      '  if [ "$refname" = "refs/heads/main" ]; then',
      `    echo "$oldrev $newrev $refname" >> ${JSON.stringify(mergePushLog)}`,
      `    if [ -f ${JSON.stringify(killOnMergeFile)} ]; then`,
      `      PID=$(cat ${JSON.stringify(killOnMergeFile)})`,
      `      rm -f ${JSON.stringify(killOnMergeFile)}`,
      '      kill -9 "$PID" 2>/dev/null || true',
      "    fi",
      "  fi",
      "done",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  // Real @dispatch/ci Ed25519 keypair and worker config (strictly outside checkout, worktrees, and app/cwd).
  const keyPair = generateKeyPair();
  const privKeyPath = join(ciDir, "worker.key");
  const pubKeyPath = join(ciDir, "worker.pub");
  const ciConfigPath = join(ciDir, "config.json");
  await writeFile(privKeyPath, keyPair.privateKeyPem, { mode: 0o600 });
  await writeFile(pubKeyPath, keyPair.publicKeyPem, { mode: 0o644 });
  await writeFile(ciConfigPath, JSON.stringify({
    worker: WORKER_NAME,
    state: ciStateDir,
    keyFile: privKeyPath,
    repositories: [{ name: REPO_NAME, check: "./scripts/check" }],
    tools: {},
    timeoutMs: 30_000,
    maxAttempts: 2,
    shareNet: false,
    useSystemdRun: false,
  }, null, 2));

  // Application files with packages/workflow/workflows/coding.yaml copied VERBATIM unchanged.
  const codingAgentTs = `import { CodingTools } from ${JSON.stringify(piDurableToolsUrl)};\nexport default { extensions: [CodingTools] };\n`;
  const appFiles = {
    "workflows/coding.yaml": codingWorkflowYaml,
    "agents/lead/agent.md": agentMd("lead"),
    "agents/lead/agent.ts": `export default { workflows: ["coding"] };\n`,
    "agents/quiet-lead/agent.md": agentMd("quiet-lead"),
    "agents/quiet-lead/agent.ts": `export default { workflows: ["coding"], progressNotes: false };\n`,
    "agents/planner/agent.md": agentMd("planner"),
    "agents/planner/agent.ts": `export default { workflows: ["coding"], workflowPlans: true };\n`,
    "agents/test-lead/agent.md": agentMd("test-lead"),
    "agents/test-lead/agent.ts": codingAgentTs,
    "agents/coder/agent.md": agentMd("coder"),
    "agents/coder/agent.ts": codingAgentTs,
    "agents/code-reviewer/agent.md": agentMd("code-reviewer"),
    "agents/code-reviewer/agent.ts": codingAgentTs,
    "agents/pr-maker/agent.md": agentMd("pr-maker"),
    "agents/pr-maker/agent.ts": codingAgentTs,
  };
  for (const [rel, content] of Object.entries(appFiles)) {
    const full = join(appDir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }

  const providerPath = join(folder, "provider.mjs");
  await writeFile(providerPath, scriptedProviderSource);

  const policy = options.policy === null ? undefined : (options.policy ?? defaultPolicy);
  const hostConfigPath = join(folder, "host.json");
  await writeFile(hostConfigPath, JSON.stringify({
    root: appDir,
    cwd: appDir,
    stateRoot,
    socket: socketPath,
    names: ["lead", "quiet-lead", "planner"],
    modelProviders: [
      { id: "faux", module: providerPath, export: "scriptedProvider", args: [folder, scenario] },
    ],
    repository: {
      name: REPO_NAME,
      checkout: checkoutDir,
      remote: "origin",
      base: "main",
      worktrees: worktreesDir,
      requiredChecks: ["./scripts/check"],
      ci: ciConfigPath,
      trustedKeys: { [WORKER_NAME]: [pubKeyPath] },
      ...(policy ? { policy } : {}),
    },
  }, null, 2));

  async function clearDeadOwnerLocks() {
    // proper-lockfile uses an mtime-based directory lock (10s stale window); clear it after confirming the crashed PID exited.
    const walk = async dir => {
      if (!existsSync(dir)) return;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.name === ".owner.lock") await rm(full, { recursive: true, force: true });
        else if (entry.isDirectory()) await walk(full);
      }
    };
    await walk(stateRoot);
  }

  async function startHost() {
    const child = spawn(process.execPath, [serviceCli, hostConfigPath, "serve"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    processes.add(child);
    let logs = "";
    const exited = once(child, "exit");
    await new Promise((resolveReady, rejectReady) => {
      const onData = chunk => {
        logs += chunk.toString("utf8");
        if (logs.includes('"service-started"')) resolveReady();
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      exited.then(([code, sig]) => rejectReady(new Error(`Service exited (${code}/${sig}) before ready:\n${logs}`)), rejectReady);
    });
    const client = await connectClient(await readClientConnection(hostConfigPath));
    clients.add(client);
    return {
      child,
      pid: child.pid,
      client,
      get logs() { return logs; },
      async killHard() {
        await client.close().catch(() => {});
        clients.delete(client);
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await exited;
        }
        processes.delete(child);
        await clearDeadOwnerLocks();
      },
      async stopGracefully() {
        await client.close().catch(() => {});
        clients.delete(client);
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await exited;
        }
        processes.delete(child);
      },
    };
  }

  const originTip = () => runCmd("git", ["-C", originDir, "rev-parse", "refs/heads/main"], { env });
  const checkoutHead = () => runCmd("git", ["-C", checkoutDir, "rev-parse", "HEAD"], { env });
  const originShow = spec => runCmd("git", ["-C", originDir, "show", spec], { env });
  const originBranches = () => runCmd("git", ["-C", originDir, "for-each-ref", "--format=%(refname:short)", "refs/heads"], { env }).split("\n").filter(Boolean);
  const localBranches = () => runCmd("git", ["-C", checkoutDir, "for-each-ref", "--format=%(refname:short)", "refs/heads"], { env }).split("\n").filter(Boolean);

  const ciClient = createCliCiClient({ configPath: ciConfigPath, command: localCommand(), env });
  async function readCiStatuses() {
    const jobsDir = join(ciStateDir, "jobs");
    if (!existsSync(jobsDir)) return [];
    const ids = await readdir(jobsDir);
    const out = [];
    for (const id of ids) {
      if (!/^[0-9a-f]{64}$/.test(id)) continue;
      try { out.push(await ciClient.status(id)); } catch { /* mid-write */ }
    }
    return out;
  }

  return {
    folder,
    env,
    appDir,
    ciDir,
    ciStateDir,
    ciConfigPath,
    pubKeyPath,
    originDir,
    checkoutDir,
    worktreesDir,
    hostConfigPath,
    mergePushLog,
    killOnMergeFile,
    clearDeadOwnerLocks,
    startHost,
    originTip,
    checkoutHead,
    originShow,
    originBranches,
    localBranches,
    readCiStatuses,
    readScriptState: () => readFile(join(folder, "script-state.json"), "utf8").then(JSON.parse),
    readToolLog: () => readFile(join(folder, "tool-results.jsonl"), "utf8")
      .then(s => s.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)), () => []),
    readReviews: () => readFile(join(folder, "reviewer-observations.jsonl"), "utf8")
      .then(s => s.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)), () => []),
  };
}

async function postsOf(client, chatId) {
  const snap = await client.command({ method: "snapshot", id: chatId });
  return snap.messages.filter(m => m.role === "assistant" && m.text).map(m => m.text);
}

async function waitForIdleSnapshot(client, chatId, timeoutMs = 45_000) {
  return until(async () => {
    const snap = await client.command({ method: "snapshot", id: chatId });
    return !snap.running && !snap.background ? snap : false;
  }, async () => `idle snapshot: ${JSON.stringify(await postsOf(client, chatId), null, 1)}`, timeoutMs);
}

test("E2E coding.yaml unchanged: CI rejects commit 1, review rejects commit 2, exact commit 3 lands on main", { timeout: 90_000 }, async t => {
  const scene = await setupScene(t, { scenario: "full-rejections" });
  const initialMain = scene.originTip();
  const host = await scene.startHost();

  const chat = await host.client.command({ method: "create", agent: "lead", key: "e2e-1", title: "Greeting" });
  await host.client.command({ method: "send", id: chat.id, text: "Make greet.sh say Hello, world!", requestId: "req-1" });

  await until(async () => (await postsOf(host.client, chat.id)).some(p => p.includes("Merged ")), () => postsOf(host.client, chat.id), 45_000);
  await waitForIdleSnapshot(host.client, chat.id);

  const finalMain = scene.originTip();
  assert.notEqual(finalMain, initialMain);
  assert.equal(scene.checkoutHead(), finalMain, "person's checkout synced to merged main");
  assert.equal(scene.originShow("main:greet.sh"), 'echo "Hello, world!"');

  // Verify the reviewer inspected exact detached commits and passed finalMain.
  const reviews = await scene.readReviews();
  assert.equal(reviews.length, 2, "reviewer should run twice: reject TODO commit, pass clean commit");
  assert.equal(reviews[0].branch, "", "review runs on detached HEAD");
  assert.equal(reviews[1].branch, "", "review runs on detached HEAD");
  assert.notEqual(reviews[0].head, finalMain);
  assert.equal(reviews[1].head, finalMain, "exact commit that passed review landed on main");

  // Verify real @dispatch/ci ran 3 jobs (1 failed, 2 passed) and the passing job matches finalMain.
  const ciJobs = await scene.readCiStatuses();
  assert.equal(ciJobs.length, 3);
  assert.equal(ciJobs.filter(j => j.outcome === "failed").length, 1);
  assert.equal(ciJobs.filter(j => j.outcome === "passed").length, 2);
  assert.ok(ciJobs.some(j => j.commit === finalMain && j.outcome === "passed"), "CI passed the exact landed commit");

  // People see opening paragraph only; next steps received the full multi-paragraph summaries.
  const posts = await postsOf(host.client, chat.id);
  assert.ok(posts.some(p => p.includes("tests: Added greeting check.")), "opening paragraph posted");
  assert.ok(!posts.some(p => p.includes("Full test details:")), "second paragraph hidden from thread");
  assert.ok(!posts.some(p => p.includes("Full coder notes")), "second paragraph hidden from thread");
  assert.ok(!posts.some(p => p.includes("Full review findings:")), "second paragraph hidden from thread");

  const scriptState = await scene.readScriptState();
  const coderBriefs = scriptState.briefs.filter(b => b.role === "coder");
  assert.ok(coderBriefs[0].text.includes("Full test details: scripts/check requires exact output Hello, world!."), "coder received full test-lead summary");
  assert.ok(coderBriefs[2].text.includes("Full review findings:"), "coder received full reviewer summary on sendBack");

  // Worktree and merged local branch were cleaned up.
  assert.deepEqual(scene.localBranches(), ["main"]);
  const remainingWorktrees = await readdir(scene.worktreesDir);
  for (const runDir of remainingWorktrees) {
    assert.deepEqual(await readdir(join(scene.worktreesDir, runDir)), []);
  }

  // Test progressNotes: false on quiet-lead (only final result posted, no step progress updates).
  const quietChat = await host.client.command({ method: "create", agent: "quiet-lead", key: "quiet-1", title: "Quiet" });
  await host.client.command({ method: "send", id: quietChat.id, text: "Run coding quietly", requestId: "req-quiet" });
  await until(async () => (await postsOf(host.client, quietChat.id)).some(p => p.includes("Merged ")), () => postsOf(host.client, quietChat.id), 45_000);
  await waitForIdleSnapshot(host.client, quietChat.id);
  const quietPosts = await postsOf(host.client, quietChat.id);
  assert.ok(!quietPosts.some(p => p.startsWith("tests:") || p.startsWith("code:") || p.startsWith("qualify:")), "progressNotes: false suppresses progress posts");

  await host.stopGracefully();
});

test("E2E main moves before merge: updateFromBase makes new commit, re-runs CI and review, lands updated commit", { timeout: 90_000 }, async t => {
  const scene = await setupScene(t, { scenario: "clean" });
  await writeFile(join(scene.folder, "move-main-on-pr"), "1");
  const host = await scene.startHost();

  const chat = await host.client.command({ method: "create", agent: "lead", key: "moved-1", title: "Moved main" });
  await host.client.command({ method: "send", id: chat.id, text: "Make greet.sh say Hello, world!", requestId: "req-moved" });

  await until(async () => (await postsOf(host.client, chat.id)).some(p => p.includes("Merged ")), () => postsOf(host.client, chat.id), 45_000);
  await waitForIdleSnapshot(host.client, chat.id);

  const movedMainSha = (await readFile(join(scene.folder, "moved-main-sha"), "utf8")).trim();
  const finalMain = scene.originTip();
  assert.notEqual(finalMain, movedMainSha);
  // Both the concurrent main change AND our greeting change are present on finalMain.
  assert.equal(scene.originShow("main:concurrent.txt"), "Concurrent main change");
  assert.equal(scene.originShow("main:greet.sh"), 'echo "Hello, world!"');

  // Verify CI and review BOTH ran again on the updated commit (2 CI jobs, 2 reviews).
  const ciJobs = await scene.readCiStatuses();
  assert.equal(ciJobs.length, 2, "CI ran before and after updateFromBase");
  assert.ok(ciJobs.some(j => j.commit === finalMain && j.outcome === "passed"));
  const reviews = await scene.readReviews();
  assert.equal(reviews.length, 2, "review ran before and after updateFromBase");
  assert.equal(reviews[1].head, finalMain);

  const posts = await postsOf(host.client, chat.id);
  assert.ok(posts.some(p => p.includes("main has moved to")), "posted notice that main moved");

  await host.stopGracefully();
});

test("E2E kill and reopen service during CI check and during merge: recovers and merges exactly once", { timeout: 90_000 }, async t => {
  const scene = await setupScene(t, { scenario: "kill-during-ci" });
  let host = await scene.startHost();

  const chat = await host.client.command({ method: "create", agent: "lead", key: "crash-1", title: "Crash recovery" });
  await host.client.command({ method: "send", id: chat.id, text: "Make greet.sh say Hello, world!", requestId: "req-crash" });

  // 1. Wait until the real @dispatch/ci job is running, then SIGKILL the service process!
  await until(async () => (await scene.readCiStatuses()).some(j => j.state === "running"), "CI job running", 30_000);
  const statusDuringCi = await host.client.command({ method: "status" });
  assert.equal(statusDuringCi.busy, true, "service is busy while waiting for CI");
  await host.killHard();

  // Reopen the service on the same stateRoot, and arm the post-receive hook to SIGKILL it mid-merge!
  host = await scene.startHost();
  await writeFile(scene.killOnMergeFile, String(host.pid));

  // 2. Wait until the post-receive hook kills the service right after refs/heads/main moved!
  await until(() => host.child.exitCode !== null || host.child.signalCode !== null, "service killed during merge", 45_000);
  await host.killHard();
  const landedDuringCrash = scene.originTip();
  assert.equal(scene.originShow("main:greet.sh"), 'echo "Hello, world!"');

  // Reopen a third time: WorkflowActionTask.confirm() detects isMerged() === true and finishes without pushing again!
  host = await scene.startHost();
  await until(async () => (await postsOf(host.client, chat.id)).some(p => p.includes("Merged ")), () => postsOf(host.client, chat.id), 30_000);
  await waitForIdleSnapshot(host.client, chat.id);

  assert.equal(scene.originTip(), landedDuringCrash);
  const mergePushes = (await readFile(scene.mergePushLog, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(mergePushes.length, 1, "exact commit merged once across crash recovery");

  await host.stopGracefully();
});

test("E2E stop during CI cancels the CI job, releases worktree, keeps unmerged branch", { timeout: 90_000 }, async t => {
  const scene = await setupScene(t, { scenario: "stop-during-ci" });
  const initialMain = scene.originTip();
  const host = await scene.startHost();

  const chat = await host.client.command({ method: "create", agent: "lead", key: "stop-ci-1", title: "Stop CI" });
  await host.client.command({ method: "send", id: chat.id, text: "Make greet.sh say Hello, world!", requestId: "req-stop-1" });

  await until(async () => (await scene.readCiStatuses()).some(j => j.state === "running"), "long CI job running", 30_000);
  const statusDuringCi = await host.client.command({ method: "status" });
  assert.equal(statusDuringCi.busy, true);

  // Ask lead to stop the workflow while CI is in flight.
  await host.client.command({ method: "send", id: chat.id, text: "Stop it", requestId: "req-stop-2" });
  await waitForIdleSnapshot(host.client, chat.id, 30_000);

  const ciJobs = await scene.readCiStatuses();
  assert.equal(ciJobs.length, 1);
  assert.equal(ciJobs[0].state, "cancelled", "stopping a run during CI cancels the CI job");
  assert.equal(scene.originTip(), initialMain, "main is untouched after stop");

  const posts = await postsOf(host.client, chat.id);
  assert.ok(posts.some(p => p.includes("Stopped at qualify.")), `expected stopped post in ${JSON.stringify(posts)}`);
  assert.ok(posts.some(p => p.includes("was kept, because it is not merged")), "unmerged branch kept notice posted");
  assert.ok(scene.localBranches().some(b => b.startsWith("workflow/")), "unmerged workflow branch was kept");

  await host.stopGracefully();
});

test("E2E agent-written plan without review is refused at merge, and workflowPlans is off by default", { timeout: 90_000 }, async t => {
  const scene = await setupScene(t, { scenario: "clean" });
  const initialMain = scene.originTip();
  const host = await scene.startHost();

  // 1. Default agent (`lead`, no `workflowPlans`) is refused when trying to write an inline plan or call change_plan.
  const leadChat = await host.client.command({ method: "create", agent: "lead", key: "no-plans-1", title: "Default off" });
  await host.client.command({ method: "send", id: leadChat.id, text: "Try inline plan", requestId: "req-inline-refused" });
  await waitForIdleSnapshot(host.client, leadChat.id);
  const leadLogs = (await scene.readToolLog()).filter(entry => entry.role === "lead");
  assert.ok(leadLogs.some(entry => entry.toolName === "start_workflow" && entry.isError && /definition: unknown field|not allowed to write workflow plans/i.test(entry.text)),
    `expected inline plan refusal, got ${JSON.stringify(leadLogs)}`);
  assert.ok(leadLogs.some(entry => entry.toolName === "change_plan" && entry.isError),
    `expected change_plan refusal, got ${JSON.stringify(leadLogs)}`);

  // 2. Agent with `workflowPlans: true` (`planner`) writes a plan skipping review -> refused at merge by target policy!
  const plannerChat = await host.client.command({ method: "create", agent: "planner", key: "skip-review-1", title: "Skip review" });
  await host.client.command({ method: "send", id: plannerChat.id, text: "Ship without review", requestId: "req-skip-review" });
  await until(async () => (await postsOf(host.client, plannerChat.id)).some(p => p.includes("code-reviewer has not checked")), () => postsOf(host.client, plannerChat.id), 45_000);
  await waitForIdleSnapshot(host.client, plannerChat.id);

  assert.equal(scene.originTip(), initialMain, "unreviewed commit never landed on main");

  await host.stopGracefully();
});

test("E2E no policy in host.json means nothing merges", { timeout: 90_000 }, async t => {
  const scene = await setupScene(t, { scenario: "clean", policy: null });
  const initialMain = scene.originTip();
  const host = await scene.startHost();

  const chat = await host.client.command({ method: "create", agent: "lead", key: "no-policy-1", title: "No policy" });
  await host.client.command({ method: "send", id: chat.id, text: "Make greet.sh say Hello, world!", requestId: "req-no-policy" });

  await until(async () => (await postsOf(host.client, chat.id)).some(p => p.includes("No policy covers this target")), () => postsOf(host.client, chat.id), 45_000);
  await waitForIdleSnapshot(host.client, chat.id);
  assert.equal(scene.originTip(), initialMain, "nothing merges without a host policy");

  await host.stopGracefully();
});

test("the service does not start with a policy for another target", { timeout: 30_000 }, async t => {
  const scene = await setupScene(t, { policy: { ...defaultPolicy, target: "example/other#main" } });
  await assert.rejects(scene.startHost(), /policy is for example\/other#main, but this repository's target is example\/app#main/);
});

test("busy(), awaitingPeople(), waitForIdle() for wait: time vs paused for a person, plus usage inheritance", { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-shared-wait-")));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true });
  });

  const testFiles = {
    "workflows/timed.yaml": [
      "description: Wait for a short time then run a step",
      "artifacts: {}",
      "steps:",
      "  - hold: { wait: time, timeout: 1s }",
      "  - finish: { agent: worker }",
      "",
    ].join("\n"),
    "workflows/ask.yaml": [
      "description: Ask a person",
      "artifacts: {}",
      "steps:",
      "  - ask: { agent: worker }",
      "",
    ].join("\n"),
    "agents/desk/agent.md": agentMd("desk"),
    "agents/desk/agent.ts": `export default { workflows: ["timed", "ask"] };\n`,
    "agents/worker/agent.md": agentMd("worker"),
  };
  for (const [rel, content] of Object.entries(testFiles)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }

  const usageHeaders = [];
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const answer = (context, options) => {
    faux.appendResponses([answer]);
    const header = gatewayUsageHeader(options?.signal);
    const system = JSON.stringify(context.messages.filter(m => m.role === "system"));
    const role = /You are the (\w+)\./.exec(system)?.[1] ?? "unknown";
    if (header) usageHeaders.push({ role, ...JSON.parse(Buffer.from(header, "base64url").toString("utf8")) });
    const last = context.messages.filter(m => m.role !== "system").at(-1);
    const words = typeof last.content === "string" ? last.content : last.content.map(p => p.text ?? "").join("");
    if (role === "desk") {
      if (last.role === "toolResult") return fauxAssistantMessage("On it.");
      if (words.includes("Timed")) return fauxAssistantMessage(fauxToolCall("start_workflow", { workflow: "timed", request: "Wait a second" }), { stopReason: "toolUse" });
      if (words.includes("Ask")) return fauxAssistantMessage(fauxToolCall("start_workflow", { workflow: "ask", request: "Need answer" }), { stopReason: "toolUse" });
      return fauxAssistantMessage(fauxToolCall("message_workflow", { run: "r1", message: words }), { stopReason: "toolUse" });
    }
    if (words.includes("Need answer") && !words.includes("A person answered:")) {
      return fauxAssistantMessage(fauxToolCall("finish_step", { result: "blocked", summary: "What color?" }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(fauxToolCall("finish_step", { result: "done", summary: "All set." }), { stopReason: "toolUse" });
  };
  faux.setResponses([answer]);
  const models = createModels();
  models.setProvider(faux.provider);
  enableGatewayUsage(models);

  const runner = createRunner();
  service = await runner.ChatService.open({ root, stateRoot: join(root, ".state"), names: ["desk"], models, demo: false });

  // 1. Run waiting on `wait: time` is busy, not awaitingPeople, and waitForIdle waits until it finishes.
  const timedChat = await service.create("desk", "web", "timed-1");
  await service.submit(timedChat.id, "Timed run", "req-t1", "steer", "web");
  await until(async () => (await service.snapshot(timedChat.id)).background === true, "timed workflow active");
  assert.equal(await service.busy(), true, "run waiting for a time is busy");
  assert.equal(await service.awaitingPeople(), false, "run waiting for a time is not awaiting people");
  await service.waitForIdle(AbortSignal.timeout(10_000));
  const timedPosts = (await service.snapshot(timedChat.id)).messages.filter(m => m.role === "assistant").map(m => m.text);
  assert.ok(timedPosts.some(p => p.includes("All set.")));

  // Verify usage accounting: worker inherited the same work reference as desk and recorded executor="worker".
  const deskUsage = usageHeaders.find(u => u.role === "desk");
  const workerUsage = usageHeaders.find(u => u.role === "worker");
  assert.ok(deskUsage?.work, "desk recorded usage work");
  assert.equal(workerUsage?.executor, "worker", "worker recorded its own executor role");
  assert.equal(workerUsage?.work, deskUsage.work, "worker inherited parent turn work reference");

  // 2. Run waiting for a person is NOT busy, awaitingPeople is true, and waitForIdle rejects.
  const askChat = await service.create("desk", "web", "ask-1");
  await service.submit(askChat.id, "Ask run", "req-a1", "steer", "web");
  await until(async () => (await service.snapshot(askChat.id)).messages.some(m => m.text.includes("What color?")), "paused on ask");
  await until(async () => !await service.busy(), "paused run is not busy");
  assert.equal(await service.awaitingPeople(), true, "paused run awaits people");
  assert.equal((await service.snapshot(askChat.id)).background, false);
  await assert.rejects(service.waitForIdle(), /waits for a person/);

  await service.submit(askChat.id, "Blue", "req-a2", "steer", "web");
  await service.waitForIdle(AbortSignal.timeout(10_000));
  assert.equal(await service.awaitingPeople(), false);
});

test("host repository settings validation rejects invalid config and host files inside working folders", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-repo-validate-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const checkout = join(root, "checkout");
  const worktrees = join(root, "worktrees");
  const hostDir = join(root, "host");
  const cwdDir = join(root, "agent-cwd");
  await mkdir(checkout, { recursive: true });
  await mkdir(worktrees, { recursive: true });
  await mkdir(hostDir, { recursive: true });
  await mkdir(cwdDir, { recursive: true });
  runCmd("git", ["init", "-q", checkout]);

  const keys = generateKeyPair();
  const pubKey = join(hostDir, "worker.pub");
  const ciConfig = join(hostDir, "ci.json");
  await writeFile(pubKey, keys.publicKeyPem);
  await writeFile(ciConfig, "{}");

  const valid = {
    name: "example/app",
    checkout,
    worktrees,
    requiredChecks: ["./scripts/check"],
    ci: ciConfig,
    trustedKeys: { worker: [pubKey] },
    policy: defaultPolicy,
  };

  // Valid config succeeds.
  const prepared = await prepareHostRepository(valid, { workingDirs: [cwdDir] });
  assert.equal(prepared.name, "example/app");
  assert.equal(prepared.remote, "origin");
  assert.equal(prepared.base, "main");

  // Valid config with explicit ci.command succeeds; invalid ci.command rejected.
  const preparedWithCmd = await prepareHostRepository({ ...valid, ci: { config: ciConfig, command: [process.execPath, ciCliPath] } }, { workingDirs: [cwdDir] });
  assert.deepEqual(preparedWithCmd.ciCommand, [process.execPath, ciCliPath]);
  await assert.rejects(prepareHostRepository({ ...valid, ci: { config: ciConfig, command: [] } }), /non-empty list/);

  // Invalid name
  await assert.rejects(prepareHostRepository({ ...valid, name: "not-a-repo" }), /owner\/name/);
  // Worktrees inside checkout
  await assert.rejects(prepareHostRepository({ ...valid, worktrees: join(checkout, "wt") }), /outside repository\.checkout/);
  // Non-git checkout
  await assert.rejects(prepareHostRepository({ ...valid, checkout: cwdDir }), /not a Git repository/);
  // Invalid Ed25519 key
  const badKey = join(hostDir, "bad.pub");
  await writeFile(badKey, "not a key");
  await assert.rejects(prepareHostRepository({ ...valid, trustedKeys: { worker: [badKey] } }), /not a valid Ed25519 public key/);
  // Invalid policy
  await assert.rejects(prepareHostRepository({ ...valid, policy: { target: "main", allows: ["repo.merge"], requires: [{ receipt: "a", review: "b" }] } }), /exactly one of receipt or review/);
  // A policy must be for this repository and base
  await assert.rejects(prepareHostRepository({ ...valid, policy: { ...defaultPolicy, target: "main" } }), /policy is for main, but this repository's target is example\/app#main/);
  await assert.rejects(prepareHostRepository({ ...valid, base: "release" }), /policy is for example\/app#main, but this repository's target is example\/app#release/);
  // CI config inside checkout
  const ciInCheckout = join(checkout, "ci.json");
  await writeFile(ciInCheckout, "{}");
  await assert.rejects(prepareHostRepository({ ...valid, ci: ciInCheckout }), /must not live inside an agent working folder/);
  // Trusted key inside agent cwd
  const keyInCwd = join(cwdDir, "worker.pub");
  await writeFile(keyInCwd, keys.publicKeyPem);
  await assert.rejects(prepareHostRepository({ ...valid, trustedKeys: { worker: [keyInCwd] } }, { workingDirs: [cwdDir] }), /must not live inside an agent working folder/);
  // Host config file inside checkout
  await assert.rejects(prepareHostRepository(valid, { configFile: join(checkout, "host.json") }), /Host settings file.*must not live inside/);
});
