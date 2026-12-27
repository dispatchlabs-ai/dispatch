// A checkout of a small repository whose origin is a stand-in for GitHub, and these agents' real host working in it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, globSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient, readClientConnection } from "@dispatch/runner/client";
import { readSession } from "./session.mjs";

const here = path => fileURLToPath(new URL(path, import.meta.url));
const app = here("..");
export const recording = name => here(`sessions/${name}.json`);
// A signal can't interrupt a synchronous command.
export const run = (command, args, options) => execFileSync(command, args, { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", ...options }).trim();

/** Play recording `name`, or let the real models work on it with `live`. `signal` ends the scene early. */
export async function openScene(name, { signal, live = false }) {
  // Socket paths have a short limit, and TMPDIR can be long.
  const folder = await realpath(await mkdtemp("/tmp/dispatch-agents-"));
  const closers = [() => rm(folder, { recursive: true, force: true })];
  const close = async () => { for (const closer of closers.splice(0).reverse()) await closer(); };
  try {
    // Git variables from a hook would point these commands at another repository. Without a sign-in,
    // the real GitHub CLI could do nothing if it ran by mistake. With the dates fixed, the same commits
    // get the same IDs in each run, so a recorded answer can name them.
    const inherited = Object.entries(process.env).filter(([key]) => !/^(GIT|GH|GITHUB)_/.test(key));
    const github = here("bin/gh");
    const env = { ...Object.fromEntries(inherited), PATH: `${dirname(github)}:${process.env.PATH}`, FAKE_GITHUB: folder,
      GH_CONFIG_DIR: join(folder, "gh"), GIT_CONFIG_GLOBAL: join(folder, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
    assert.equal(run("which", ["gh"], { env }), github);
    const checkout = join(folder, "dispatch");
    const git = (...args) => run("git", ["-C", checkout, ...args], { env });
    await writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n  name = Riley\n  email = riley@example.com\n[init]\n  defaultBranch = main\n"
      // Files in the person's own Git settings folder would otherwise still count.
      + "[core]\n  excludesFile = /dev/null\n  attributesFile = /dev/null\n");
    run("git", ["init", "-q", "--bare", "--object-format=sha1", join(folder, "origin.git")], { env });
    run("git", ["clone", "-q", join(folder, "origin.git"), checkout], { env, stdio: "pipe" });
    await mkdir(join(checkout, "scripts"));
    await writeFile(join(checkout, "USE_CASES.md"), "# Use cases\n\n- `sh greet.sh` prints a greeting.\n");
    await writeFile(join(checkout, "greet.sh"), 'echo "Hello!"\n');
    await writeFile(join(checkout, "scripts/check"), "#!/bin/sh\nset -e\nsh greet.sh | grep -q Hello\n", { mode: 0o755 });
    git("add", ".");
    git("commit", "-qm", "Say hello");
    git("push", "-q", "origin", "HEAD:main");
    if (name === "pushed-after-review") await writeFile(join(folder, "push-after-review"), "");

    // The definitions and host settings people use. Only where the work and its state live differs, and the models unless `live`.
    const local = join(app, "host.local.json");
    const settings = JSON.parse(await readFile(live && existsSync(local) ? local : join(app, "host.json"), "utf8"));
    if (!live) {
      const models = JSON.parse(run("dispatch", ["catalog", "--root", app], { env })).map(agent => agent.model);
      settings.modelProviders = settings.modelProviders.map(({ provider: id, ...more }) => {
        assert.deepEqual(more, {}, "Playing a recording would hide these settings of a model provider.");
        return { id, module: here("session.mjs"), export: "recordedModels",
          args: [[...new Set(models.filter(model => model.provider === id).map(model => model.id))], recording(name), folder] };
      });
    }
    const config = join(folder, "host.json");
    await writeFile(config, JSON.stringify({ ...settings, root: app, cwd: checkout, stateRoot: join(folder, "state"), socket: join(folder, "run", "host.sock") }));
    signal.throwIfAborted();
    const host = spawn("dispatch", ["serve", "--config", config], { env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(host, "exit");
    closers.push(async () => {
      host.kill("SIGTERM");
      const force = setTimeout(() => host.kill("SIGKILL"), 10_000);
      await exited.catch(() => {});
      clearTimeout(force);
    });
    let output = "";
    // Nothing waits for longer than the host runs or the time lasts.
    const over = new Promise((_, reject) => {
      exited.then(() => reject(new Error(`The host stopped:\n${output}`)), reject);
      signal.addEventListener("abort", () => reject(new Error(`Out of time:\n${output}`)));
      if (signal.aborted) reject(signal.reason);
    });
    over.catch(() => {});
    const during = step => Promise.race([step, over]);
    await during(new Promise(ready => {
      for (const stream of [host.stdout, host.stderr]) stream.on("data", data => { output += data; if (output.includes("Host ready:")) ready(); });
    }));
    const client = await during(connectClient(await readClientConnection(config), signal));
    closers.push(() => client.close().catch(() => {}));

    /** Ask the lead, and wait until neither it nor a workflow has anything left to do. Answers what the thread
     * showed and the file its session is saved in. */
    const ask = async words => {
      const chat = await client.create("lead", "web", name);
      const { submissionId } = await client.submit(chat.id, words, "request-1", "steer", "web");
      await client.wait(chat.id, submissionId, signal);
      const { messages } = await new Promise((idle, reject) => {
        client.watch(chat.id, snapshot => { if (!snapshot.running && !snapshot.background) idle(snapshot); }, signal)
          .then(watch => watch.closed.then(() => reject(new Error("The host stopped showing the conversation.")), reject), reject);
      });
      git("fetch", "-q", "origin");
      const [file] = globSync(join(folder, "state/lead/chats/*/session.sqlite"));
      return { posts: messages.filter(message => message.role === "assistant" && message.text).map(message => message.text), file };
    };
    return { git, close, ask: words => during(ask(words)),
      pulls: () => readFile(join(folder, "pulls.json"), "utf8").then(JSON.parse, () => []) };
  } catch (error) { await close(); throw error; }
}

/** Play recording `name` through the real host and tools, and read what the run left behind. */
export async function play(name, signal) {
  const { request, answers } = JSON.parse(await readFile(recording(name), "utf8"));
  const { ask, git, pulls, close } = await openScene(name, { signal });
  try {
    const { posts, file } = await ask(request);
    const session = readSession(file);
    // First, because a model that is asked once too often throws everything after it off.
    assert.deepEqual(session.errors, []);
    return { posts, answers, session, git, pulls: await pulls(), close };
  } catch (error) { await close(); throw error; }
}
