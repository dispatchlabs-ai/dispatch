import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRunner, loadAgent, Users } from "../dist/index.js";

const agentMd = role => `---\ndescription: The ${role}\nmodel: { provider: faux, id: faux-1 }\n---\nYou are the ${role}.\n`;
const release = `
const parameters = { type: "object", properties: { site: { type: "string" }, sha: { type: "string" } }, required: ["site", "sha"], additionalProperties: false };
export const tools = { name: "release-tools", tools: [{ name: "release", description: "Release a commit", parameters,
  async execute(args) { globalThis.released.push(args); return { output: [{ type: "text", text: "Released " + args.sha }] }; } }] };
`;
const files = {
  "agents/desk/agent.md": agentMd("desk"),
  "agents/desk/agent.ts": `export default { workflows: ["ship"] };`,
  "agents/author/agent.md": agentMd("author"),
  "agents/reviewer/agent.md": agentMd("reviewer"),
  "agents/deployer/agent.md": agentMd("deployer"),
  "agents/deployer/tools.ts": release,
  "agents/deployer/agent.ts": `import { tools } from "./tools.ts";
export default { extensions: [tools], approvals: {
  release: ({ site, sha }, { passed }) => site === "docs" && passed(sha, "review") ? "none" : { from: ["riley"], ask: "Release " + sha + " to " + site + "?" },
} };`,
  "workflows/ship.yaml": `description: Write, review and ship a change
steps:
  - write: { agent: author }
  - review: { agent: reviewer, sendBackTo: write, maxRounds: 2, task: Look for missing tests. }
  - ship: { agent: deployer }
`,
};

/** Hosts to close before their folder goes. */
const hosts = new Map();

async function application(t, overrides = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "dispatch-workflows-")));
  t.after(async () => {
    await Promise.all((hosts.get(root) ?? []).map(close => close()));
    await rm(root, { recursive: true, force: true });
  });
  for (const [path, text] of Object.entries({ ...files, ...overrides })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await writeFile(join(root, "users.json"), JSON.stringify({ users: Object.fromEntries(["riley", "ana"].map(id =>
    [id, { name: id, agents: ["desk", "deployer"], identities: [{ channel: "web", scope: "https://example.test", handle: id }] }])) }));
  return root;
}

const text = message => typeof message?.content === "string" ? message.content
  : (message?.content ?? []).filter(part => part.type === "text").map(part => part.text).join("\n");

/** A host whose model is a function of the role, its latest message and the prompt it can see. */
async function host(root, brain) {
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "no-credit" }] });
  const answer = async (context, _options, _state, model) => {
    faux.appendResponses([answer]);
    if (model.id === "no-credit") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Credit exhausted" });
    const system = context.messages.filter(message => message.role === "system");
    const prompt = JSON.stringify(system);
    const role = /You are the (\w+)\./.exec(prompt)?.[1] ?? "receipt";
    const last = context.messages.filter(message => message.role !== "system").at(-1);
    const sections = Object.assign({}, ...system.map(message => message.sections ?? {}));
    const reply = await brain({ role, last: text(last), tool: last.role === "toolResult" ? last.toolName : undefined, sections });
    return typeof reply === "string" ? fauxAssistantMessage(reply) : fauxAssistantMessage(fauxToolCall(...reply), { stopReason: "toolUse" });
  };
  faux.setResponses([answer]);
  const models = createModels();
  models.setProvider(faux.provider);
  const runner = createRunner();
  const service = await runner.ChatService.open({ root, stateRoot: join(root, ".state"), names: ["desk", "deployer"], models, demo: false, updateDefinitions: "when-idle" });
  service.users = await Users.load(join(root, "users.json"), ["desk", "deployer"]);
  let closed;
  const close = () => closed ??= service.close();
  hosts.set(root, [...(hosts.get(root) ?? []), close]);
  let sent = 0;
  return {
    service, close,
    say: (chat, words, person = "riley") => service.submit(chat, words, `${person}-${Date.now()}-${++sent}`, "steer", "web", [],
      { channel: "web", scope: "https://example.test", handle: person }),
    posts: async chat => (await service.snapshot(chat)).messages.filter(message => message.role === "assistant").map(message => message.text),
  };
}

async function until(check, what) {
  const deadline = Date.now() + 10_000;
  while (true) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${typeof what === "function" ? await what() : what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const posted = (app, chat, words) => until(async () => (await app.posts(chat)).find(post => post.includes(words)),
  async () => `${JSON.stringify(words)} in ${JSON.stringify(await app.posts(chat), null, 1)}`);

const desk = site => ({ last, tool }) => tool ? "On it." : last.includes("Fix") ? ["start_workflow", { workflow: "ship", request: `Fix the title on ${site}` }] : `Heard: ${last}`;

test("a run sends work back, passes the reviewed version on and ships it without a person", async t => {
  globalThis.released = [];
  const root = await application(t);
  const seen = [];
  let commit = 0;
  const app = await host(root, ({ role, last, tool }) => {
    if (role === "desk") return desk("docs")({ last, tool });
    if (!tool) seen.push([role, last]);
    if (role === "author") return ["finish_step", { result: "done", summary: "Opened PR 7.", version: `sha${++commit}` }];
    if (role === "reviewer") return commit === 1 ? ["finish_step", { result: "changes", summary: "Add a test." }]
      : ["finish_step", { result: "done", summary: "Looks right.", version: "sha2" }];
    return tool === "release" ? ["finish_step", { result: "done", summary: "PR 7 is live.\n\nLog: 40 lines nobody in the thread needs." }] : ["release", { site: "docs", sha: "sha2" }];
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  assert.equal(await posted(app, chat.id, "Finished."), "Finished.\n\nPR 7 is live.");
  assert.deepEqual(globalThis.released, [{ site: "docs", sha: "sha2" }]);
  assert.deepEqual(seen.map(([role]) => role), ["author", "reviewer", "author", "reviewer", "deployer"]);
  assert.match(seen[1][1], /round 1 of 2[\s\S]*Look for missing tests\.[\s\S]*Fix the title on docs[\s\S]*Opened PR 7\.[\s\S]*sha1/);
  assert.match(seen[2][1], /review \(reviewer\) asked for changes:\n\nAdd a test\./);
  assert.match(seen[3][1], /round 2 of 2[\s\S]*sha2[\s\S]*result was changes:\nAdd a test\./);
  assert.match(seen[4][1], /From review \(reviewer\):\nLooks right\./);
  const posts = await app.posts(chat.id);
  assert.ok(posts.includes("review asked for changes (round 1 of 2). Back to write.\n\nAdd a test."));
  assert.ok(posts.includes("review passed. Next: ship.\n\nLooks right."));
  await until(async () => !await app.service.busy(), "the host to go idle");
});

test("a guarded call waits for the named person, across a restart, and ignores everyone else", async t => {
  globalThis.released = [];
  const root = await application(t);
  const starts = [];
  const brain = ({ role, last, tool }) => {
    // The model sees only the receipt, never the conversation it could misreport.
    // Even a model that ignores the receipt cannot turn an approval into new work.
    if (role === "receipt") return ["start_workflow", { workflow: "ship", request: "Something nobody asked for" }];
    if (tool === "start_workflow") starts.push(last);
    if (role === "desk") return desk("shop")({ last, tool });
    if (role === "deployer") return tool === "release" ? ["finish_step", { result: "done", summary: `Result: ${last}` }] : ["release", { site: "shop", sha: "sha1" }];
    return ["finish_step", { result: "done", summary: `${role} finished.`, version: "sha1" }];
  };
  let app = await host(root, brain);
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  assert.match(await posted(app, chat.id, "Release sha1 to shop?"), /riley: reply `approve` or `hold`\./);
  await until(async () => !await app.service.busy(), "a run that waits for a person to need no process");
  assert.equal(await app.service.awaitingPeople(), true);
  assert.equal((await app.service.snapshot(chat.id)).background, false);
  await assert.rejects(app.service.waitForIdle(), /waits for a person/);

  await app.close();
  app = await host(root, brain);
  await app.say(chat.id, "approve", "ana");
  await posted(app, chat.id, "Heard: ana (ana):\napprove");
  await app.say(chat.id, "approve it once ana agrees");
  await posted(app, chat.id, "approve it once ana agrees");
  assert.deepEqual(globalThis.released, []);

  await app.say(chat.id, "Approve.");
  await posted(app, chat.id, "Finished.\n\nResult: Released sha1");
  await until(async () => !await app.service.busy(), "the host to go idle");
  assert.equal(starts.length, 2);
  assert.match(starts[1], /That message only answered an approval/);
  assert.deepEqual(globalThis.released, [{ site: "shop", sha: "sha1" }]);
});

test("a held call does not run, and the run waits for the person's next words", async t => {
  globalThis.released = [];
  const root = await application(t);
  const prompts = [];
  let stuck = false;
  const app = await host(root, ({ role, last, tool, sections }) => {
    if (role === "receipt") return last;
    if (role === "desk") {
      prompts.push(sections.approvals ?? "");
      if (tool === "message_workflow") return `Tool said: ${last}`;
      if (last.includes("nudge") || last.includes("Skip it")) return ["message_workflow", { run: 1, message: "Skip the release." }];
      return desk("shop")({ last, tool });
    }
    if (role !== "deployer") return ["finish_step", { result: "done", summary: `${role} finished.` }];
    if (last.includes("held this call")) { stuck = true; return ["finish_step", { result: "blocked", summary: "Riley held the release." }]; }
    if (last.includes("Skip the release.")) return ["finish_step", { result: "done", summary: "Left unreleased." }];
    return ["release", { site: "shop", sha: "sha1" }];
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  await posted(app, chat.id, "Release sha1 to shop?");
  await app.say(chat.id, "hold");
  await posted(app, chat.id, "Paused. ship needs you:\n\nRiley held the release.");
  assert.ok(stuck);
  await posted(app, chat.id, "Held. deployer did not run it.");
  await app.say(chat.id, "Skip it");
  await posted(app, chat.id, "Finished.\n\nLeft unreleased.");
  assert.match(prompts.at(-1), /Held by riley: approval 1/);
  assert.deepEqual(globalThis.released, []);
});

test("rounds stop at the limit, and only a person's words continue the run", async t => {
  const root = await application(t);
  let reviews = 0;
  const tried = [];
  const pauses = async () => (await app.posts(chat.id)).filter(post => post.startsWith("Paused. review still asks for changes after 2 rounds:\n\nToo long.")).length;
  const app = await host(root, async ({ role, last, tool }) => {
    if (role === "desk") {
      if (tool === "message_workflow") {
        tried.push(last);
        if (tried.length > 1) return "I need you to decide.";
        // The run pauses again while this turn is still going. The person has said nothing since.
        await until(async () => await pauses() === 2, "a second pause");
        return ["message_workflow", { run: 1, message: "Try again." }];
      }
      if (last.includes("One more")) return ["message_workflow", { run: 1, message: "Shorten it." }];
      if (last.includes("Use")) return ["message_workflow", { run: 1, message: "Use the short title." }];
      return desk("docs")({ last, tool });
    }
    if (role === "author") return ["finish_step", { result: "done", summary: last.includes("short title") ? "Short title." : "Long title." }];
    if (role === "reviewer") { reviews++; return last.includes("Short title.") ? ["finish_step", { result: "done", summary: "Good." }] : ["finish_step", { result: "changes", summary: "Too long." }]; }
    return ["finish_step", { result: "done", summary: "Shipped." }];
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  await until(async () => await pauses() === 1, "the first pause");
  assert.equal(reviews, 2);
  await app.say(chat.id, "One more try");
  await posted(app, chat.id, "I need you to decide.");
  assert.equal(tried[0], "Run 1 continues.");
  assert.match(tried[1], /This run waits for a person/);
  await app.say(chat.id, "Use the short one");
  await posted(app, chat.id, "Finished.\n\nShipped.");
});

test("a pass must name the version that was handed over", async t => {
  globalThis.released = [];
  const root = await application(t);
  const errors = [];
  const app = await host(root, ({ role, last, tool }) => {
    if (role === "desk") return desk("docs")({ last, tool });
    if (role === "author") return ["finish_step", { result: "done", summary: "Ready.", version: "sha1" }];
    if (role === "reviewer") {
      if (tool === "finish_step") { errors.push(last); return ["finish_step", { result: "done", summary: "Checked.", version: "sha1" }]; }
      return ["finish_step", { result: "done", summary: "Checked a newer push.", version: "sha9" }];
    }
    if (tool === "finish_step") { errors.push(last); return ["finish_step", { result: "done", summary: "Shipped." }]; }
    return ["finish_step", { result: "done", summary: "Shipped something else.", version: "sha9" }];
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  await posted(app, chat.id, "Finished.\n\nShipped.");
  assert.match(errors[0], /given version sha1 to check/);
  assert.match(errors[1], /review passed version sha1/);
});

test("a release without a person needs a check of that exact version", async t => {
  globalThis.released = [];
  const root = await application(t);
  for (const [name, version] of [["another version", "sha1"], ["no version", undefined]]) {
    const app = await host(root, ({ role, last, tool }) => {
      if (role === "desk") return desk("docs")({ last, tool });
      if (role === "deployer") return ["release", { site: "docs", sha: "sha2" }];
      return ["finish_step", { result: "done", summary: "Ready.", ...(version ? { version } : {}) }];
    });
    const chat = await app.service.create("desk", "web", name);
    await app.say(chat.id, "Fix the title");
    await posted(app, chat.id, "Release sha2 to docs?");
    await app.close();
  }
  assert.deepEqual(globalThis.released, []);
});

test("a step that ends without a result pauses the run instead of moving on", async t => {
  const root = await application(t);
  let turns = 0;
  const app = await host(root, ({ role, last, tool }) => {
    if (role === "desk") return desk("docs")({ last, tool });
    turns++;
    return "I think that is everything.";
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  await posted(app, chat.id, "Paused. write ended without a result.");
  assert.equal(turns, 3);
});

test("a step whose model fails pauses the run, and continues with the model it is given next", async t => {
  const root = await application(t, { "agents/reviewer/agent.md": agentMd("reviewer").replace("faux-1", "no-credit") });
  const seen = [];
  const brain = ({ role, last, tool }) => {
    if (role === "desk") return last.includes("Try again") ? ["message_workflow", { run: 1, message: "It has a new model." }] : desk("docs")({ last, tool });
    seen.push([role, last]);
    return ["finish_step", { result: "done", summary: `${role} finished.` }];
  };
  let app = await host(root, brain);
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  await posted(app, chat.id, "Paused. review ended without a result (model_error: Credit exhausted).");
  await app.close();
  await writeFile(join(root, "agents/reviewer/agent.md"), agentMd("reviewer"));
  app = await host(root, brain);
  await app.say(chat.id, "Try again");
  await posted(app, chat.id, "Finished.\n\ndeployer finished.");
  assert.deepEqual(seen.map(([role]) => role), ["author", "reviewer", "deployer"]);
  assert.match(seen[1][1], /A person answered:\nIt has a new model\./);
});

test("stopping a run stops its step", async t => {
  const root = await application(t);
  const app = await host(root, ({ role, last, tool }) => {
    if (role === "desk") return last.includes("Forget it") ? ["stop_workflow", { run: 1 }] : tool === "stop_workflow" ? last : desk("shop")({ last, tool });
    if (role === "deployer") return ["release", { site: "shop", sha: "sha1" }];
    return ["finish_step", { result: "done", summary: `${role} finished.` }];
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  await posted(app, chat.id, "Release sha1 to shop?");
  await app.say(chat.id, "Forget it");
  await posted(app, chat.id, "Run 1 stopped at ship.");
  await app.service.waitForIdle(AbortSignal.timeout(5_000));
  await app.say(chat.id, "approve");
  await posted(app, chat.id, "Heard: riley (riley):\napprove");
  assert.deepEqual(globalThis.released, []);
});

test("a guarded call in the main conversation is released unrun when someone says something else", async t => {
  globalThis.released = [];
  const root = await application(t);
  const app = await host(root, ({ role, last, tool }) => tool === "release" || tool === undefined && !last.includes("Ship") ? `Then: ${last}` : ["release", { site: "shop", sha: "sha1" }]);
  const chat = await app.service.create("deployer", "web", "one");
  await app.say(chat.id, "Ship it");
  await posted(app, chat.id, "Release sha1 to shop?");
  await app.say(chat.id, "Wait, what changed?");
  await posted(app, chat.id, "Then: riley (riley):\nWait, what changed?");
  assert.deepEqual(globalThis.released, []);
  await app.say(chat.id, "Ship it");
  await posted(app, chat.id, "Release sha1 to shop?");
  await until(async () => (await app.posts(chat.id)).filter(post => post.includes("Release sha1 to shop?")).length === 2, "a second question");
  await app.say(chat.id, "approve");
  await until(() => globalThis.released.length === 1, "the approved release");
});

test("a guarded call is refused where nobody can reply, or where no rule covers it", async t => {
  globalThis.released = [];
  const root = await application(t, { "agents/deployer/agent.ts": `import { tools } from "./tools.ts";
export default { extensions: [tools], approvals: { release: ({ site }) => site === "shop" ? { from: ["riley"] } : undefined } };` });
  const app = await host(root, ({ last, tool }) => tool ? `Then: ${last}` : ["release", { site: last.includes("shop") ? "shop" : "docs", sha: "sha1" }]);
  const nightly = await app.service.create("deployer", "schedule", "nightly");
  await app.service.submit(nightly.id, "Release shop", "nightly-1", "followUp", "schedule");
  await posted(app, nightly.id, "Nobody can approve this call here.");
  const chat = await app.service.create("deployer", "web", "one");
  await app.say(chat.id, "Release docs");
  await posted(app, chat.id, "No approval rule covers this release call.");
  assert.deepEqual(globalThis.released, []);
});

test("two open questions need a number", async t => {
  globalThis.released = [];
  const root = await application(t);
  let runs = 0;
  const app = await host(root, ({ role, last, tool }) => {
    if (role === "desk") return tool ? "On it." : last.includes("Fix") ? ["start_workflow", { workflow: "ship", request: `Fix ${++runs}` }] : `Heard: ${last}`;
    if (role === "deployer") return tool === "release" ? ["finish_step", { result: "done", summary: last }] : ["release", { site: "shop", sha: `sha${/Fix (\d)/.exec(last)[1]}` }];
    return ["finish_step", { result: "done", summary: `${role} finished.` }];
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix a");
  await posted(app, chat.id, "Release sha1 to shop?");
  await app.say(chat.id, "Fix b");
  assert.match(await posted(app, chat.id, "Release sha2 to shop?"), /reply `approve 2` or `hold 2`\./);
  await app.say(chat.id, "approve");
  await posted(app, chat.id, "Heard: riley (riley):\napprove");
  assert.deepEqual(globalThis.released, []);
  await app.say(chat.id, "approve 2");
  await posted(app, chat.id, "Finished.\n\nReleased sha2");
  // The earlier bare "approve" answered neither question, so it cannot answer the one that remains.
  await app.say(chat.id, "thanks");
  await posted(app, chat.id, "Heard: riley (riley):\nthanks");
  assert.deepEqual(globalThis.released.map(item => item.sha), ["sha2"]);
});

test("an included workflow's steps run in its place, and a later step can rely on its checks", async t => {
  globalThis.released = [];
  const root = await application(t, {
    "agents/desk/agent.ts": `export default { workflows: ["fix"] };`,
    "workflows/code.yaml": "description: Write and review\nsteps:\n  - write: { agent: author }\n  - review: { agent: reviewer, sendBackTo: write }\n",
    "workflows/fix.yaml": "description: Fix a bug\nsteps:\n  - reproduce: { agent: author }\n  - workflow: code\n  - ship: { agent: deployer, sendBackTo: write }\n",
  });
  const seen = [];
  let shipped = 0;
  const app = await host(root, ({ role, last, tool }) => {
    if (role === "desk") return tool ? "On it." : ["start_workflow", { workflow: "fix", request: "The title is wrong on docs" }];
    if (!tool) seen.push(last);
    if (role === "deployer") return tool === "release" ? ["finish_step", { result: "done", summary: "Fixed.", version: `sha${shipped}` }]
      : shipped++ ? ["release", { site: "docs", sha: `sha${shipped}` }] : ["finish_step", { result: "changes", summary: "Conflicts with main." }];
    if (last.includes("doing the reproduce step")) return ["finish_step", { result: "done", summary: "Seen on every page." }];
    return ["finish_step", { result: "done", summary: `${role} finished.`, version: `sha${shipped + 1}` }];
  });
  const chat = await app.service.create("desk", "web", "one");
  await app.say(chat.id, "Fix the title");
  await posted(app, chat.id, "Finished.\n\nFixed.");
  assert.deepEqual(globalThis.released, [{ site: "docs", sha: "sha2" }]);
  assert.match(seen[1], /doing the write step of the fix workflow[\s\S]*From reproduce \(author\):\nSeen on every page\./);
  assert.match(seen.at(-2), /doing the review step[\s\S]*Its result was done for version sha1:\nreviewer finished\./);
  await assert.rejects(loadAgent(await application(t, { "workflows/ship.yaml": "description: Loop\nsteps:\n  - workflow: ship\n" }), "desk"), /include each other/);
});

test("definitions fail to load when a workflow or approval rule cannot work", async t => {
  const load = async (overrides, agent = "desk") => loadAgent(await application(t, overrides), agent);
  const steps = text => ({ "workflows/ship.yaml": `description: Ship\nsteps:\n${text}` });
  await assert.rejects(load({ "agents/desk/agent.ts": `export default { workflows: ["missing"] };` }), /Missing workflows\/missing\.yaml/);
  await assert.rejects(load(steps("  - write: { agent: desk }\n")), /desk starts the ship workflow, so it cannot also do one of its steps/);
  await assert.rejects(load(steps("  - review: { agent: reviewer, sendBackTo: write }\n  - write: { agent: author }\n")), /only send work back to an earlier step/);
  await assert.rejects(load(steps("  - write: { agent: author, maxRounds: 2 }\n")), /on a step with sendBackTo/);
  await assert.rejects(load(steps("  - write: { agent: author, retries: 2 }\n")), /unsupported setting retries/);
  await assert.rejects(load(steps("  - write: { agent: author }\n  - write: { agent: author }\n")), /appears twice/);
  await assert.rejects(load({ "agents/deployer/agent.ts": `export default { approvals: { release: {} } };` }, "deployer"), /approvals must map tool names/);
  const misspelled = await application(t, { "agents/deployer/agent.ts": `import { tools } from "./tools.ts";
export default { extensions: [tools], approvals: { relaese: { from: ["riley"] } } };` });
  await assert.rejects(host(misspelled, () => "Hello."), /deployer sets an approval rule for relaese, but has no tool with that name/);
});
