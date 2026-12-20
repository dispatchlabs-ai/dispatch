import assert from "node:assert/strict";
import test from "node:test";
import { applyOutputPolicy, completedResponse, deliveryHash, findDelivery, responseText } from "../dist/responses.js";
import { fallbackText, replyChunk, streamText } from "../dist/text.js";

const NS = "ceod";
const CHANNEL = "CEXAMPLE1";
const THREAD = "1234567890.123456";
const BOT = "UOWNBOT01";
const HASH = deliveryHash("chat-1/1:response:1:0");

function fakeSlack(pages) {
  const calls = [];
  return {
    calls,
    conversations: {
      async replies(args) {
        calls.push(args);
        const index = args.cursor ? Number(args.cursor) : 0;
        const messages = pages[index] ?? [];
        return {
          ok: true,
          messages,
          response_metadata: index + 1 < pages.length ? { next_cursor: String(index + 1) } : {},
        };
      },
    },
  };
}

function makeMessage(overrides = {}) {
  return {
    ts: "1234567891.000001",
    user: BOT,
    channel: CHANNEL,
    thread_ts: THREAD,
    text: "Verified CSV export.",
    metadata: { event_type: `${NS}_agent_reply`, event_payload: { delivery: HASH } },
    ...overrides,
  };
}

test("findDelivery matches exact prior delivery across paginated replies", async () => {
  const client = fakeSlack([
    [makeMessage({ ts: "1234567890.500000", metadata: { event_type: `${NS}_agent_reply`, event_payload: { delivery: "other" } } })],
    [makeMessage()],
  ]);
  const found = await findDelivery(client, NS, { channel: CHANNEL, thread: THREAD }, HASH, {
    author: BOT,
    expected: "Verified CSV export.",
  });
  assert.equal(found, "1234567891.000001");
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0].include_all_metadata, true);
  assert.equal(client.calls[1].cursor, "1");
});

test("findDelivery matches block_id marker when metadata is absent", async () => {
  const client = fakeSlack([[
    makeMessage({
      metadata: undefined,
      blocks: [{ type: "section", block_id: `response-${HASH}`, text: { type: "mrkdwn", text: "Verified CSV export." } }],
    }),
  ]]);
  const found = await findDelivery(client, NS, { channel: CHANNEL, thread: THREAD }, HASH, {
    author: BOT,
    expected: "Verified CSV export.",
  });
  assert.equal(found, "1234567891.000001");
});

test("findDelivery rejects matching key when author, thread, channel, visibility, or text disagrees", async () => {
  const cases = [
    ["other author", { user: "UOTHER999" }],
    ["wrong thread", { thread_ts: "9999999999.000000" }],
    ["missing thread_ts", { thread_ts: undefined }],
    ["wrong channel", { channel: "COTHER999" }],
    ["hidden message", { hidden: true }],
    ["different content", { text: "Investigating." }],
  ];
  for (const [label, overrides] of cases) {
    const client = fakeSlack([[makeMessage(overrides)]]);
    const found = await findDelivery(client, NS, { channel: CHANNEL, thread: THREAD }, HASH, {
      author: BOT,
      expected: "Verified CSV export.",
    });
    assert.equal(found, undefined, `Expected rejection for ${label}`);
  }
});

test("responseText excludes thinking/tool payloads and completedResponse rejects incomplete stopReasons", () => {
  const msg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Internal reasoning" },
      { type: "toolCall", id: "1", name: "read_skill", arguments: {} },
      { type: "text", text: "First line." },
      { type: "text", text: "Second line." },
    ],
    stopReason: "stop",
  };
  assert.equal(responseText(msg), "First line.\nSecond line.");
  assert.equal(completedResponse(msg), true);
  for (const stopReason of ["error", "aborted", "pending", "deferred"]) {
    assert.equal(completedResponse({ ...msg, stopReason }), false, `stopReason=${stopReason}`);
  }
});

test("deliveryHash is deterministic and separates distinct keys", () => {
  const a = deliveryHash("chat-1/1:response:1:0");
  const b = deliveryHash("chat-1/1:response:1:0");
  const c = deliveryHash("chat-1/1:response:1:1");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, c);
});

test("fallbackText preserves mentions while escaping HTML, and streamText holds partial mentions", () => {
  assert.equal(fallbackText("Ping <@U123ABC> & check a < b > c"), "Ping <@U123ABC> &amp; check a &lt; b &gt; c");
  assert.equal(streamText("Hello <@U123"), "Hello ");
  assert.equal(streamText("Hello <@U123>"), "Hello <@U123>");
});

test("applyOutputPolicy filters alerts, exact suppressions, and incomplete outputs without touching defaults", () => {
  const policy = {
    alertPrefix: "ALERT:",
    suppressExact: ["NO_UPDATE"],
    suppressIncomplete: true,
  };
  const toolAlert = {
    role: "assistant",
    stopReason: "toolUse",
    content: [
      { type: "text", text: "ALERT: Pause import now.\nPrivate note." },
      { type: "toolCall", id: "1", name: "read_skill", arguments: {} },
    ],
  };
  assert.equal(applyOutputPolicy(toolAlert, policy), "Pause import now.");
  assert.equal(
    applyOutputPolicy({ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Still retrying." }] }, policy),
    "",
  );
  assert.equal(
    applyOutputPolicy({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "  NO_UPDATE  " }] }, policy),
    "",
  );
  assert.equal(
    applyOutputPolicy({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ALERT: All clear." }] }, policy),
    "All clear.",
  );
  assert.equal(
    applyOutputPolicy({ role: "assistant", stopReason: "length", content: [{ type: "text", text: "Truncated fragment" }] }, policy),
    "",
  );
  // Default (no policy) preserves raw assistant text.
  assert.equal(
    applyOutputPolicy({ role: "assistant", stopReason: "length", content: [{ type: "text", text: "Truncated fragment" }] }),
    "Truncated fragment",
  );
});

test("replyChunk concatenation recovers exact source without dropping bytes", () => {
  let seed = 0x9e3779b9;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  const alphabet = ["a", " ", "\n\n", "&", "<", ">", "`code`", "🚀", "é", "| a | b |\n"];
  for (let trial = 0; trial < 25; trial++) {
    const length = 10 + (next() % 180);
    let source = "";
    for (let i = 0; i < length; i++) source += alphabet[next() % alphabet.length];
    let offset = 0;
    let rebuilt = "";
    while (offset < source.length) {
      const chunk = replyChunk(source, offset, 40);
      assert.ok(chunk.length > 0, `stalled at offset ${offset}`);
      assert.ok(chunk.length <= source.length - offset);
      rebuilt += chunk;
      offset += chunk.length;
    }
    assert.equal(rebuilt, source);
  }
});
