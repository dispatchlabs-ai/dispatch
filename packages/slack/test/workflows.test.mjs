import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRunner } from "@dispatch/runner";
import { prepareSlack } from "../dist/index.js";

const [TEAM, CHANNEL, THREAD, BOT, RILEY, ANA] = ["TEXAMPLE", "CEXAMPLE", "1700000000.000100", "UBOT0001", "URILEY01", "UANA0001"];
const agentMd = role => `---\ndescription: The ${role}\nmodel: { provider: faux, id: faux-1 }\n---\nYou are the ${role}.\n`;
const files = {
  "agents/desk/agent.md": agentMd("desk"),
  "agents/desk/agent.ts": `export default { workflows: ["ship"] };`,
  "agents/author/agent.md": agentMd("author"),
  "agents/deployer/agent.md": agentMd("deployer"),
  "agents/deployer/agent.ts": `const release = { name: "release", description: "Release", parameters: { type: "object", properties: { sha: { type: "string" } }, required: ["sha"] },
  async execute({ sha }) { globalThis.released.push(sha); return { output: [{ type: "text", text: "Released " + sha }] }; } };
export default { extensions: [{ name: "release-tools", tools: [release] }],
  approvals: { release: ({ sha }) => ({ from: ["slack:${RILEY}"], ask: "Release " + sha + "?" }) } };`,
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

async function open(root, slack) {
  const faux = fauxProvider();
  const answer = context => {
    faux.appendResponses([answer]);
    const role = /You are the (\w+)\./.exec(JSON.stringify(context.messages.filter(message => message.role === "system")))[1];
    const last = context.messages.filter(message => message.role !== "system").at(-1);
    const words = typeof last.content === "string" ? last.content : last.content.map(part => part.text ?? "").join("");
    const call = role === "desk" ? last.role === "user" && words.includes("Fix") && ["start_workflow", { workflow: "ship", request: "Fix the title" }]
      : role === "deployer" && last.role === "user" ? ["release", { sha: "sha1" }]
      : ["finish_step", { result: "done", summary: role === "author" ? "Opened PR 7." : "PR 7 is live." }];
    return call ? fauxAssistantMessage(fauxToolCall(...call), { stopReason: "toolUse" }) : fauxAssistantMessage(last.role === "toolResult" ? "On it." : "Noted.");
  };
  faux.setResponses([answer]);
  const models = createModels();
  models.setProvider(faux.provider);
  const runner = createRunner();
  const adapter = await prepareSlack(root, runner, { webApi: slack.api, config: { teamId: TEAM, channels: { [CHANNEL]: "desk" }, activityModel: false } });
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

test("a Slack thread shows a workflow's progress, asks the approver and accepts only their reply", async t => {
  globalThis.released = [];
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
  await app.say(ANA, "Fix the title");
  await shows("write is done. Next: ship.");
  await shows(`Release sha1?`);
  assert.ok(texts().some(text => text.includes(`<@${RILEY}>: reply`)), "the question mentions the approver");
  // An isolated worker stops here, and the next message in the thread starts another.
  await until(async () => !await app.service.busy(), () => "an idle worker");
  await app.close();
  app = await open(root, slack);
  await app.say(ANA, "approve");
  await shows("Noted.");
  assert.deepEqual(globalThis.released, []);
  await app.say(RILEY, "approve");
  await shows("PR 7 is live.");
  assert.deepEqual(globalThis.released, ["sha1"]);
  assert.equal(texts().filter(text => text.includes("Release sha1?")).length, 1);
  assert.equal(texts().filter(text => text.includes("PR 7 is live.")).length, 1);
});
