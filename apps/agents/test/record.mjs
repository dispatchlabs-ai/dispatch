#!/usr/bin/env node
// Save the model's side of a session for the tests to play back: a session on disk, or a new one with the real models.
import { readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { redact } from "@dispatch/runner/records";
import { openScene, play, recording } from "./scene.mjs";
import { readSession } from "./session.mjs";

const [name, saved, ...extra] = process.argv.slice(2);
if (!name || extra.length) throw new Error("Usage: npm run record NAME [SESSION.sqlite]");
const path = recording(name);
const before = await readFile(path, "utf8");

const save = async file => {
  const { requests, runs, answers, failures } = readSession(file);
  if (requests.length !== 1 || runs.length !== 1 || runs[0].status !== "finished") throw new Error("Not saved. A recording is one request and one workflow that finished.");
  const next = { request: requests[0], answers };
  if (!isDeepStrictEqual(redact(next), next)) throw new Error("Not saved. The session holds something that looks like a credential.");
  await writeFile(path, JSON.stringify(next, null, 2) + "\n");
  try {
    const played = await play(name, AbortSignal.timeout(600_000));
    await played.close();
    const calls = list => list.map(({ agent, call }) => `${agent} ${call}`);
    if (!isDeepStrictEqual(played.session.answers, answers)) throw new Error("The models were not asked for the same answers.");
    if (!isDeepStrictEqual(calls(played.session.failures), calls(failures))) throw new Error(`Other tool calls failed: ${JSON.stringify(played.session.failures, null, 1)}`);
  } catch (cause) {
    await writeFile(path, before);
    throw new Error("Not saved. The session doesn't play back the way it went.", { cause });
  }
  console.log(`Saved ${path}. This repository is public, so read it before you commit it.`);
};
if (saved) await save(saved);
else {
  const scene = await openScene(name, { signal: AbortSignal.timeout(3_600_000), live: true });
  try {
    const { posts, file } = await scene.ask(JSON.parse(before).request);
    console.log(posts.join("\n\n---\n\n"));
    await save(file);
  } finally { await scene.close(); }
}
