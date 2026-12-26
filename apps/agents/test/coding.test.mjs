import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { connectClient, readClientConnection } from "@dispatch/runner/client";

const app = fileURLToPath(new URL("..", import.meta.url));
const scripted = fileURLToPath(new URL("scripted-models.mjs", import.meta.url));
const github = fileURLToPath(new URL("bin/gh", import.meta.url));
// The test's own time limit can't interrupt a synchronous command.
const run = (command, args, options) => execFileSync(command, args, { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", ...options }).trim();

/** A checkout of a small repository whose origin is a fake GitHub, and these agents' real host working in it. */
async function start(t) {
  // Socket paths have a short limit, and TMPDIR can be long.
  const folder = await realpath(await mkdtemp("/tmp/dispatch-agents-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  // Git variables from a hook would point these commands at another repository. Without a sign-in,
  // the real GitHub CLI could do nothing if it ran by mistake.
  const inherited = Object.entries(process.env).filter(([name]) => !/^(GIT|GH|GITHUB)_/.test(name));
  const env = { ...Object.fromEntries(inherited), PATH: `${dirname(github)}:${process.env.PATH}`, FAKE_GITHUB: folder,
    GH_CONFIG_DIR: join(folder, "gh"), GIT_CONFIG_GLOBAL: join(folder, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  assert.equal(run("which", ["gh"], { env }), github);
  const checkout = join(folder, "dispatch");
  const git = (...args) => run("git", ["-C", checkout, ...args], { env });
  await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n  name = Riley\n  email = riley@example.com\n[init]\n  defaultBranch = main\n");
  run("git", ["init", "-q", "--bare", join(folder, "origin.git")], { env });
  run("git", ["clone", "-q", join(folder, "origin.git"), checkout], { env, stdio: "pipe" });
  await writeFile(join(checkout, "greet.sh"), 'echo "Hello!"\n');
  await writeFile(join(checkout, "check.sh"), "sh greet.sh Ana | grep -q Hello\n");
  git("add", ".");
  git("commit", "-qm", "Say hello");
  git("push", "-q", "origin", "HEAD:main");
  await mkdir(join(folder, "worktrees"));

  // The definitions and host settings people use. Only the models, the working directory and where state is kept differ.
  const settings = JSON.parse(await readFile(join(app, "host.json"), "utf8"));
  const agents = JSON.parse(run("dispatch", ["catalog", "--root", app], { env }));
  const modelsOf = provider => [...new Set(agents.map(agent => agent.model).filter(model => model.provider === provider).map(model => model.id))];
  const config = join(folder, "host.json");
  await writeFile(config, JSON.stringify({ ...settings, root: app, cwd: checkout, stateRoot: join(folder, "state"), socket: join(folder, "run", "host.sock"),
    modelProviders: settings.modelProviders.map(({ provider }) => ({ id: provider, module: scripted, export: "scriptedModels", args: [modelsOf(provider)] })) }));
  const host = spawn("dispatch", ["serve", "--config", config], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(host, "exit");
  let output = "";
  t.after(async () => {
    host.kill("SIGTERM");
    const force = setTimeout(() => host.kill("SIGKILL"), 10_000);
    await exited.catch(() => {});
    clearTimeout(force);
  });
  await new Promise((ready, reject) => {
    for (const stream of [host.stdout, host.stderr]) stream.on("data", data => { output += data; if (output.includes("Host ready:")) ready(); });
    exited.then(() => reject(new Error(`The host stopped:\n${output}`)), reject);
    t.signal.addEventListener("abort", () => reject(new Error(`The host did not start:\n${output}`)));
  });

  const client = await connectClient(await readClientConnection(config));
  t.after(() => client.close());
  const chat = await client.create("lead", "web", "greeting");
  return {
    folder, git,
    pulls: async () => JSON.parse(await readFile(join(folder, "pulls.json"), "utf8")),
    /** Ask the lead, then collect what the thread shows until the run finishes or pauses. */
    async ask(words) {
      await client.submit(chat.id, words, "greeting-1", "steer", "web");
      let posts = [];
      await new Promise((done, reject) => {
        t.signal.addEventListener("abort", () => reject(new Error(`The run did not finish:\n${posts.join("\n---\n")}\n${output}`)));
        client.watch(chat.id, snapshot => {
          posts = snapshot.messages.filter(message => message.role === "assistant" && message.text).map(message => message.text);
          if (posts.some(post => /^(Finished|Paused)\./.test(post))) done();
        }, t.signal).catch(reject);
      });
      git("fetch", "-q", "origin");
      return posts;
    },
  };
}

/** The commit the reviewer had checked out when it last passed the work. */
const reviewedIn = posts => /Both greetings are right at ([0-9a-f]{40})\.$/.exec(posts.findLast(post => post.startsWith("review passed.")))[1];
const limit = { timeout: 90_000 };

test("a request becomes a merged pull request, at the commit that passed review", limit, async t => {
  const { ask, git, pulls } = await start(t);
  const posts = await ask("Make greet.sh greet the name it is given.");
  const reviewed = reviewedIn(posts);
  assert.deepEqual(posts, [
    "On it.",
    "level-set is done. Next: code.\n\ncheck.sh proves the greeting. Worktree ../worktrees/greeting, branch greeting.",
    "code is done. Next: review.\n\ngreet.sh greets the name it is given.",
    "review asked for changes (round 1 of 3). Back to code.\n\ngreet.sh:1 greets nobody when it is run without a name.",
    "code is done. Next: review.\n\ngreet.sh greets the name it is given.",
    `review passed. Next: pr.\n\nBoth greetings are right at ${reviewed}.`,
    "pr is done. Next: merge.\n\nOpened https://github.com/dispatchlabs-ai/dispatch/pull/1",
    "Finished.\n\nMerged.",
  ]);
  const [pull] = await pulls();
  assert.equal(pull.state, "MERGED");
  assert.equal(git("rev-parse", "origin/main^2"), reviewed);
  // The commit that review rejected is only its parent.
  assert.deepEqual(git("log", "--format=%s", "--first-parent", reviewed).split("\n"), ["Greet the world without a name", "Greet people by name", "Say hello"]);
  assert.equal(run("sh", ["-s"], { input: git("show", "origin/main:greet.sh") }), "Hello, world!");
});

test("a commit pushed after the review goes back to review before anything merges", limit, async t => {
  const { folder, ask, git, pulls } = await start(t);
  await writeFile(join(folder, "push-after-review"), "");
  const posts = await ask("Make greet.sh greet the name it is given.");
  assert.deepEqual(posts.slice(6).map(post => post.split("\n")[0]), [
    "pr is done. Next: merge.",
    "merge asked for changes (round 1 of 3). Back to code.",
    "code is done. Next: review.",
    "review passed. Next: pr.",
    "pr is done. Next: merge.",
    "Finished.",
  ]);
  const [pull, ...others] = await pulls();
  assert.equal(pull.state, "MERGED");
  assert.deepEqual(others, []);
  assert.equal(git("rev-parse", "origin/main^2"), reviewedIn(posts));
  assert.equal(git("log", "-1", "--format=%s", "origin/main^2"), "Pushed after the review");
});

test("the coding workflow is the one the shared roles are written for", async () => {
  const workflow = base => readFile(new URL("../workflows/coding.yaml", base), "utf8");
  assert.equal(await workflow(import.meta.url), await workflow(import.meta.resolve("@dispatch/roles/coding-team")));
});
