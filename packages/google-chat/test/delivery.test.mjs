import assert from "node:assert/strict";
import test from "node:test";
import { GoogleApiError, GoogleChatApi, messageChunk, messageId } from "../dist/index.js";

const SPACE = "spaces/sandbox";
const THREAD = `${SPACE}/threads/abc`;
const KEY = "turn:123";
const TEXT = "Export verified 50/50. No action needed.";

function makeApi(handler, { verifySender = false } = {}) {
  const calls = [];
  const api = Object.assign(Object.create(GoogleChatApi.prototype), {
    credentials: { project_id: "proj-test" },
    verifySender,
    async request(kind, path, method = "GET", body) {
      calls.push({ kind, path, method, body });
      return handler({ kind, path, method, body, callIndex: calls.length - 1 });
    },
  });
  return { api, calls };
}

function makePrior(overrides = {}) {
  return {
    name: `${SPACE}/messages/${messageId(KEY)}`,
    clientAssignedMessageId: messageId(KEY),
    thread: { name: THREAD },
    sender: { type: "BOT", name: "users/999" },
    text: TEXT,
    ...overrides,
  };
}

test("messageId is deterministic, length-bounded, and unique across keys", () => {
  const a = messageId("turn:1");
  const b = messageId("turn:1");
  const c = messageId("turn:2");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^client-[0-9a-f]{56}$/);
});

test("GoogleChatApi.message posts once with client-assigned ID and REPLY_MESSAGE_OR_FAIL", async () => {
  const { api, calls } = makeApi(async () => makePrior());
  const name = await api.message(SPACE, THREAD, TEXT, KEY);
  assert.equal(name, `${SPACE}/messages/${messageId(KEY)}`);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(
    calls[0].path,
    `${SPACE}/messages?messageId=${messageId(KEY)}&messageReplyOption=REPLY_MESSAGE_OR_FAIL`,
  );
  assert.deepEqual(calls[0].body, { text: TEXT, thread: { name: THREAD } });
});

test("GoogleChatApi.message verifies 409 conflict via GET readback and accepts exact prior delivery", async () => {
  const { api, calls } = makeApi(async ({ method }) => {
    if (method === "POST") throw new GoogleApiError(409, 30_000);
    return makePrior();
  });
  const name = await api.message(SPACE, THREAD, TEXT, KEY);
  assert.equal(name, `${SPACE}/messages/${messageId(KEY)}`);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].path, `${SPACE}/messages/${messageId(KEY)}`);
});

test("GoogleChatApi.message rejects 409 when GET readback disagrees on author, thread, content, or ID", async () => {
  const cases = [
    ["non-BOT author", { sender: { type: "HUMAN", name: "users/123" } }],
    ["wrong thread", { thread: { name: `${THREAD}-other` } }],
    ["different content", { text: "Investigating." }],
    ["wrong clientAssignedMessageId", { clientAssignedMessageId: "client-other" }],
    ["deleted prior message", { deleteTime: "2026-12-20T00:00:00Z" }],
  ];
  for (const [label, overrides] of cases) {
    const { api, calls } = makeApi(async ({ method }) => {
      if (method === "POST") throw new GoogleApiError(409, 30_000);
      return makePrior(overrides);
    });
    await assert.rejects(
      () => api.message(SPACE, THREAD, TEXT, KEY),
      /conflict|receipt|mismatch/i,
      `Expected rejection for ${label}`,
    );
    assert.equal(calls.length, 2, `Expected POST then GET without reposting for ${label}`);
  }
});

test("GoogleChatApi.message leaves ambiguous cold 409 pending when GET readback fails", async () => {
  const { api, calls } = makeApi(async ({ method }) => {
    if (method === "POST") throw new GoogleApiError(409, 30_000);
    throw new GoogleApiError(404, 30_000);
  });
  await assert.rejects(() => api.message(SPACE, THREAD, TEXT, KEY), GoogleApiError);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[1].method, "GET");
});

test("GoogleChatApi with verifySender pins sender identity across 409 conflicts and rejects cold starts", async () => {
  const cold = makeApi(async ({ method, path }) => {
    if (method === "POST") throw new GoogleApiError(409, 30_000);
    return makePrior({ clientAssignedMessageId: path.split("/").at(-1) });
  }, { verifySender: true });
  await assert.rejects(() => cold.api.message(SPACE, THREAD, TEXT, "cold-key"), /sender identity/i);
  assert.deepEqual(cold.calls.map(c => c.method), ["POST", "GET"]);

  let postCount = 0;
  let mode = "exact";
  const warm = makeApi(async ({ method, path }) => {
    if (method === "POST") {
      postCount++;
      if (postCount === 1) {
        return { name: `${SPACE}/messages/seed`, thread: { name: THREAD }, sender: { type: "BOT", name: "users/999" }, text: "seed" };
      }
      throw new GoogleApiError(409, 30_000);
    }
    const id = path.split("/").at(-1);
    const base = makePrior({ name: `${SPACE}/messages/${id}`, clientAssignedMessageId: id });
    if (mode === "other-bot") return { ...base, sender: { type: "BOT", name: "users/321" } };
    if (mode === "deleted") return { ...base, deleteTime: "2026-12-20T00:00:00Z" };
    return base;
  }, { verifySender: true });

  await warm.api.message(SPACE, THREAD, "seed", "seed-key");
  warm.calls.length = 0;
  await warm.api.message(SPACE, THREAD, TEXT, KEY);
  assert.deepEqual(warm.calls.map(c => c.method), ["POST", "GET"]);
  assert.match(warm.calls[0].path, /requestId=[0-9a-f-]{36}/);

  for (const bad of ["other-bot", "deleted"]) {
    mode = bad;
    warm.calls.length = 0;
    await assert.rejects(() => warm.api.message(SPACE, THREAD, TEXT, KEY), /Unverified Google Chat conflict/);
    assert.deepEqual(warm.calls.map(c => c.method), ["POST", "GET", "POST", "GET"], bad);
    assert.notEqual(warm.calls[0].path, warm.calls[2].path, `${bad} must retry with distinct requestId`);
  }
});

test("GoogleChatApi.message keeps edit=true PATCH reconciliation on 409", async () => {
  const { api, calls } = makeApi(async ({ method }) => {
    if (method === "POST") throw new GoogleApiError(409, 30_000);
    return makePrior();
  });
  await api.message(SPACE, THREAD, "Updated status", KEY, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "PATCH");
  assert.equal(calls[1].path, `${SPACE}/messages/${messageId(KEY)}?updateMask=text`);
  assert.deepEqual(calls[1].body, { text: "Updated status" });
});

test("GoogleChatApi.stopMessage falls back from 404 to POST and reconciles 409 with PATCH", async () => {
  const { api, calls } = makeApi(async ({ method }) => {
    if (method === "PATCH" && calls.length === 1) throw new GoogleApiError(404, 30_000);
    if (method === "POST") throw new GoogleApiError(409, 30_000);
    return {};
  });
  await api.stopMessage(`${SPACE}/messages/${messageId(KEY)}`, THREAD);
  assert.deepEqual(calls.map(c => c.method), ["PATCH", "POST", "PATCH"]);
});

test("messageChunk respects 32KB JSON limit and round-trips arbitrary Unicode deterministically", () => {
  let seed = 0x12345678;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  const alphabet = ["a", " ", "\n", '"', "\\", "é", "日", "🚀", "👨‍👩‍👧‍👦", "\u0007"];
  for (let trial = 0; trial < 12; trial++) {
    const length = 1_000 + (next() % 10_000);
    let source = "";
    for (let i = 0; i < length; i++) source += alphabet[next() % alphabet.length];
    let offset = 0;
    let rebuilt = "";
    while (offset < source.length) {
      const chunk = messageChunk(source, offset, THREAD);
      assert.ok(chunk.length > 0, `stalled at offset ${offset}`);
      const jsonBytes = Buffer.byteLength(JSON.stringify({ text: chunk, thread: { name: THREAD } }));
      assert.ok(jsonBytes <= 32_000, `chunk exceeded 32KB JSON limit: ${jsonBytes}`);
      // Ensure no lone UTF-16 surrogates at chunk boundary
      assert.equal(chunk.isWellFormed(), true, "chunk split a surrogate pair");
      rebuilt += chunk;
      offset += chunk.length;
    }
    assert.equal(rebuilt, source);
  }
});
