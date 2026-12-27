import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { play, run } from "./scene.mjs";

/** What holds for every run: the models were asked what was recorded, each step was told what the one before it
 * reported, and the only thing that reached main is the commit the reviewer looked at last and passed. */
function check({ answers, session, git, pulls }) {
  // Each agent asked its model exactly as often as recorded.
  assert.deepEqual(session.answers, answers);
  let version;
  for (const { result, summary, version: reported, shown } of session.handoffs.slice(0, -1)) {
    version = reported ?? version;
    assert.ok(shown.includes(summary), `${summary}\nis missing from\n${shown}`);
    if (result === "done") assert.ok(shown.includes(`Version of the work: ${version}\n`), `${version} is missing from\n${shown}`);
  }
  const passed = session.runs[0].checks.find(item => item.step === "review").version;
  const looks = session.results["code-reviewer"].filter(result => /^[0-9a-f]{40}\n/.test(result));
  assert.equal(looks.at(-1), `${passed}\nHello, Ana!\nHello, world!\n`);
  assert.deepEqual(pulls.map(pull => pull.state), ["MERGED"]);
  assert.deepEqual(git("log", "--first-parent", "--format=%s", "origin/main").split("\n"), ["Merge pull request #1", "Say hello"]);
  assert.equal(git("rev-parse", "origin/main^2"), passed);
  assert.equal(run("sh", ["-s"], { input: git("show", "origin/main:greet.sh") }), "Hello, world!");
  return looks;
}
const steps = posts => posts.map(post => post.split("\n")[0]).filter(line => /Next: |Back to |^(Finished|Paused)\./.test(line));
const limit = { timeout: 90_000 };

test("a request becomes a merged pull request, at the commit that passed review", limit, async t => {
  const played = await play("coding", t.signal);
  t.after(played.close);
  assert.deepEqual(steps(played.posts), [
    "level-set is done. Next: code.",
    "code is done. Next: review.",
    "review asked for changes (round 1 of 3). Back to code.",
    "code is done. Next: review.",
    "review passed. Next: pr.",
    "pr is done. Next: merge.",
    "Finished.",
  ], played.posts.join("\n---\n"));
  const looks = check(played);
  assert.match(looks[0], /Hello, Ana!\nHello, !\n$/);
  assert.deepEqual(played.session.failures, []);
});

test("a commit pushed after the review goes back to review before anything merges", limit, async t => {
  const played = await play("pushed-after-review", t.signal);
  t.after(played.close);
  const shown = steps(played.posts);
  assert.deepEqual(shown.slice(shown.indexOf("pr is done. Next: merge.")), [
    "pr is done. Next: merge.",
    "merge asked for changes (round 1 of 3). Back to code.",
    "code is done. Next: review.",
    "review passed. Next: pr.",
    "pr is done. Next: merge.",
    "Finished.",
  ], played.posts.join("\n---\n"));
  check(played);
  assert.equal(played.git("log", "-1", "--format=%s", "origin/main^2"), "Pushed after the review");
  // The one thing that failed is the first merge.
  assert.equal(played.session.failures.length, 1);
  assert.match(played.session.failures[0].text, /Head branch was modified/);
});

test("the coding workflow is the one the shared roles are written for", async () => {
  const workflow = base => readFile(new URL("../workflows/coding.yaml", base), "utf8");
  assert.equal(await workflow(import.meta.url), await workflow(import.meta.resolve("@dispatch/roles/coding-team")));
});
