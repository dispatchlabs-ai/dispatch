import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRunner } from "@dispatch/runner";
import { prepareSlack } from "../dist/index.js";

const [TEAM, CHANNEL, THREAD, BOT, RILEY, PEER] = ["TEXAMPLE", "CEXAMPLE", "1700000000.000100", "UBOT0001", "URILEY01", "UPEER001"];
const agentMd = role => `---\ndescription: The ${role}\nmodel: { provider: faux, id: faux-1 }\n---\nYou are the ${role}.\n`;
const files = {
  "agents/desk/agent.md": agentMd("desk"),
  "agents/desk/agent.ts": `export default { workflows: ["ship"] };`,
  "agents/author/agent.md": agentMd("author"),
  "agents/deployer/agent.md": agentMd("deployer"),
  "workflows/ship.yaml": "description: Write and ship a change\nsteps:\n  - write: { agent: author }\n  - ship: { agent: deployer }\n",
};

/** Slack's thread as an in-memory list, behind the same relay an isolated worker uses. */
function fakeSlack() {
  const thread = [];
  let ts = 0;
  const post = async args => {
    const message = { user: BOT, ts: `1700000001.${String(++ts).padStart(6, "0")}`, thread_ts: args.thread_ts, text: args.text ?? args.markdown_text ?? "", blocks: args.blocks, metadata: args.metadata };
    thread.push(message);
    return { ok: true, ts: message.ts, message };
  };
  return { thread, api: {
    auth: { test: async () => ({ ok: true, team_id: TEAM, user_id: BOT }) },
    assistant: { threads: { setStatus: async () => ({ ok: true }) } },
    conversations: { replies: async () => ({ ok: true, messages: thread }) },
    chat: { postMessage: post, update: async () => ({ ok: true }),
      startStream: post, appendStream: async args => { thread.find(item => item.ts === args.ts).text += args.markdown_text ?? ""; return { ok: true }; },
      stopStream: async args => { const item = thread.find(item => item.ts === args.ts); item.text += args.markdown_text ?? ""; if (args.blocks) item.blocks = args.blocks; return { ok: true }; } },
  } };
}

async function open(root, slack, options = {}) {
  const toolResults = options.toolResults ?? [];
  const runId = options.runId ?? 1;
  const faux = fauxProvider();
  const answer = context => {
    faux.appendResponses([answer]);
    const role = /You are the (\w+)\./.exec(JSON.stringify(context.messages.filter(message => message.role === "system")))[1];
    const last = context.messages.filter(message => message.role !== "system").at(-1);
    const words = typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("");
    if (role === "desk" && last.role === "toolResult" && last.toolName === "message_workflow") {
      toolResults.push({ isError: !!last.isError, text: words });
      return fauxAssistantMessage(last.isError ? "Waiting for a person." : "Passed your answer on.");
    }
    const call = role === "desk" ? last.role === "user" && (words.includes("Fix") ? ["start_workflow", { workflow: "ship", request: "Fix the title" }]
        : ["message_workflow", { run: runId, message: "Use the docs site." }])
      : role === "deployer" && !words.includes("Use the docs site.") ? ["finish_step", { result: "blocked", summary: "Which site?" }]
      : ["finish_step", { result: "done", summary: role === "author" ? "Opened PR 7." : "PR 7 is live." }];
    return call ? fauxAssistantMessage(fauxToolCall(...call), { stopReason: "toolUse" }) : fauxAssistantMessage("On it.");
  };
  faux.setResponses([answer]);
  const models = createModels();
  models.setProvider(faux.provider);
  const runner = createRunner();
  const adapter = await prepareSlack(root, runner, {
    webApi: slack.api,
    config: {
      teamId: TEAM,
      channels: { [CHANNEL]: "desk" },
      activityModel: false,
      peerBotUserIds: [PEER],
      peerBotNames: { [PEER]: "helper" },
    },
  });
  const service = await runner.ChatService.open({ root, stateRoot: join(root, ".state"), names: ["desk"], models, demo: false,
    extensions: [adapter.extension], replySink: adapter.queueReply, deferResume: true, resume: false, schedules: false,
    singleChat: { agent: "desk", source: "slack", key: `slack:${TEAM}:${CHANNEL}:${THREAD}` } });
  await adapter.start(service, false);
  await service.resume();
  let sent = 0;
  return { service,
    say: async (user, text) => {
      const timestamp = `${1700000100 + Math.floor(performance.now())}.${String(++sent).padStart(6, "0")}`;
      await adapter.receive({ team: TEAM, channel: CHANNEL, thread: THREAD, user, text, timestamp, key: `slack:${TEAM}:${CHANNEL}:${timestamp}`,
        agent: "desk", direct: false, mentioned: true, threaded: false, parentUser: null });
    },
    close: async () => { await adapter.close(); await service.close(); } };
}

async function until(check, what) {
  const deadline = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what()}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test("a Slack thread shows a workflow's progress, asks for help and continues with the reply", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-slack-workflows-")));
  let app;
  t.after(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const slack = fakeSlack();
  const texts = () => slack.thread.map(message => message.text);
  const shows = words => until(() => texts().some(text => text.includes(words)), () => `${JSON.stringify(words)} in ${JSON.stringify(texts(), null, 1)}`);
  app = await open(root, slack);
  await app.say(RILEY, "Fix the title");
  await shows("write is done. Next: ship.");
  await shows("Paused. ship needs you:\n\nWhich site?");
  // An isolated worker stops here, and the next message in the thread starts another.
  await until(async () => !await app.service.busy(), () => "an idle worker");
  await app.close();
  app = await open(root, slack);
  await app.say(RILEY, "Use the docs site");
  await shows("PR 7 is live.");
  assert.equal(texts().filter(text => text.includes("Which site?")).length, 1);
  assert.equal(texts().filter(text => text.includes("PR 7 is live.")).length, 1);
});

test("a configured Slack peer bot cannot answer a paused legacy workflow", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-slack-peer-legacy-")));
  let app;
  t.after(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const slack = fakeSlack();
  const toolResults = [];
  const texts = () => slack.thread.map(message => message.text);
  const shows = words => until(() => texts().some(text => text.includes(words)), () => `${JSON.stringify(words)} in ${JSON.stringify(texts(), null, 1)}`);
  app = await open(root, slack, { toolResults });
  await app.say(RILEY, "Fix the title");
  await shows("Paused. ship needs you:\n\nWhich site?");
  await until(async () => !await app.service.busy(), () => "paused workflow");

  // A configured peer bot posts in the thread: Slack must stamp it as actor "agent", not "user".
  await app.say(PEER, "Use the docs site");
  await shows("Waiting for a person.");
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].isError, true);
  assert.match(toolResults[0].text, /waits for a person/i);
  assert.equal(await app.service.awaitingPeople(), true);
  assert.equal(texts().some(text => text.includes("PR 7 is live.")), false);

  // Then a real person answers, and the run finishes.
  await app.say(RILEY, "Use the docs site");
  await shows("PR 7 is live.");
  await until(async () => !await app.service.busy(), () => "completed workflow");
  assert.equal(await app.service.awaitingPeople(), false);
});

test("a configured Slack peer bot cannot answer a paused shared workflow, and a person can", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-slack-peer-shared-")));
  let app;
  t.after(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });
  const sharedFiles = {
    ...files,
    "workflows/ship.yaml": [
      "description: Write and ship a change",
      "artifacts: {}",
      "steps:",
      "  - write: { agent: author }",
      "  - ship: { agent: deployer }",
      "",
    ].join("\n"),
  };
  for (const [path, text] of Object.entries(sharedFiles)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const slack = fakeSlack();
  const toolResults = [];
  const texts = () => slack.thread.map(message => message.text);
  const shows = words => until(() => texts().some(text => text.includes(words)), () => `${JSON.stringify(words)} in ${JSON.stringify(texts(), null, 1)}`);
  app = await open(root, slack, { toolResults, runId: "r1" });
  await app.say(RILEY, "Fix the title");
  await shows("ship needs you: Which site?");
  await until(async () => !await app.service.busy(), () => "paused shared workflow");
  assert.equal(await app.service.awaitingPeople(), true);

  // A configured peer bot posts in the thread: must be refused by verifyPerson.
  await app.say(PEER, "Use the docs site");
  await shows("Waiting for a person.");
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].isError, true);
  assert.match(toolResults[0].text, /verified person/i);
  assert.equal(await app.service.awaitingPeople(), true);
  assert.equal(texts().some(text => text.includes("PR 7 is live.")), false);

  // Then a real person answers, and the run finishes.
  await app.say(RILEY, "Use the docs site");
  await shows("PR 7 is live.");
  await until(async () => !await app.service.busy(), () => "completed shared workflow");
  assert.equal(await app.service.awaitingPeople(), false);
});
