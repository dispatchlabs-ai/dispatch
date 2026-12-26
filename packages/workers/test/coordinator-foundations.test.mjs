// Characterization tests for pure & crypto foundations used by the cloud coordinator.
// Covers every field of Slack input identity (idempotency), StartupReview admission/size/block
// rules using real generated checkpoints, and ephemeral self-signed TLS generation.
import assert from "node:assert/strict";
import tls from "node:tls";
import { describe, it } from "node:test";
import { sameSlackInput } from "../dist/slack-receipt.js";
import { StartupReview } from "../dist/startup-review.js";
import { generateEphemeralTls } from "../dist/cloud-tls.js";

function baseSlackInput(overrides = {}) {
  return {
    team: "T1",
    channel: "C1",
    thread: "1700000000.000100",
    agent: "helper",
    key: "evt-1",
    user: "U1",
    timestamp: "1700000000.000200",
    editedMessageTs: undefined,
    runtimeWake: undefined,
    continuedUser: undefined,
    text: "hello world",
    direct: false,
    threaded: true,
    mentioned: true,
    parentUser: "U0",
    routed: true,
    profile: "default",
    files: [{ id: "file-1", name: "doc.txt" }],
    sharedFiles: [{ id: "F1", name: "a.txt", path: "/tmp/stage-1/a.txt" }],
    receivedAt: 1000,
    ...overrides,
  };
}

describe("sameSlackInput", () => {
  it("treats identical inputs as equal even when local admission metadata differs", () => {
    const a = baseSlackInput({
      receivedAt: 1000,
      sharedFiles: [{ id: "F1", name: "a.txt", path: "/tmp/1/a.txt" }],
    });
    const b = baseSlackInput({
      receivedAt: 9999,
      sharedFiles: [{ id: "F1", name: "a.txt", path: "/tmp/2/a.txt" }],
    });
    assert.strictEqual(sameSlackInput(a, b), true);
  });

  const mutations = [
    ["team", { team: "T2" }],
    ["channel", { channel: "C2" }],
    ["thread", { thread: "1700000000.999999" }],
    ["agent", { agent: "other" }],
    ["key", { key: "evt-2" }],
    ["user", { user: "U2" }],
    ["timestamp", { timestamp: "1700000000.000999" }],
    ["editedMessageTs", { editedMessageTs: "1700000000.000500" }],
    ["runtimeWake", { runtimeWake: true }],
    ["continuedUser", { continuedUser: "U9" }],
    ["text", { text: "hello again" }],
    ["direct", { direct: true }],
    ["threaded", { threaded: false }],
    ["mentioned", { mentioned: false }],
    ["parentUser", { parentUser: "U8" }],
    ["routed", { routed: false }],
    ["profile", { profile: "alt" }],
    ["files", { files: [{ id: "file-2", name: "doc.txt" }] }],
    ["sharedFiles id", { sharedFiles: [{ id: "F2", name: "a.txt", path: "/tmp/stage-1/a.txt" }] }],
  ];

  for (const [field, override] of mutations) {
    it(`rejects changes to ${field}`, () => {
      assert.strictEqual(sameSlackInput(baseSlackInput(), baseSlackInput(override)), false);
    });
  }
});

describe("StartupReview", () => {
  const futureIso = (ms) => new Date(Date.now() + ms).toISOString();

  it("rejects past deadlines and deadlines beyond one hour", () => {
    const ac = new AbortController();
    assert.throws(
      () => new StartupReview({ until: futureIso(-1000), readRelease: async () => undefined }, ac),
      /future ISO UTC deadline within one hour/,
    );
    assert.throws(
      () => new StartupReview({ until: futureIso(3_700_000), readRelease: async () => undefined }, ac),
      /future ISO UTC deadline within one hour/,
    );
  });

  it("enforces the 2048 item limit and aborts the startup controller", () => {
    const ac = new AbortController();
    using review = new StartupReview({ until: futureIso(60_000), readRelease: async () => undefined }, ac);
    for (let i = 0; i < 2048; i++) review.observe({ i });
    assert.throws(() => review.observe({ i: 2048 }), /admission limit exceeded/);
    assert.strictEqual(ac.signal.aborted, true);
  });

  it("enforces the 16 MiB byte limit and aborts the startup controller", () => {
    const ac = new AbortController();
    using review = new StartupReview({ until: futureIso(60_000), readRelease: async () => undefined }, ac);
    assert.throws(
      () => review.observe({ payload: "x".repeat(16 * 1024 * 1024) }),
      /admission limit exceeded/,
    );
    assert.strictEqual(ac.signal.aborted, true);
  });

  it("commits a valid released checkpoint when unblocked", async () => {
    const ac = new AbortController();
    let seenCheckpoint;
    const origLog = console.log;
    console.log = (line, ...rest) => {
      if (typeof line === "string" && line.startsWith("DISPATCH_STARTUP_REVIEW ")) {
        seenCheckpoint = JSON.parse(line.slice("DISPATCH_STARTUP_REVIEW ".length)).checkpoint;
        return;
      }
      origLog(line, ...rest);
    };
    try {
      using review = new StartupReview(
        { until: futureIso(60_000), readRelease: async () => seenCheckpoint },
        ac,
      );
      const candidate = await review.wait(() => true, async () => true);
      assert.strictEqual(candidate, seenCheckpoint);
      assert.doesNotThrow(() => review.commit(candidate));
    } finally {
      console.log = origLog;
    }
  });

  it("refuses to commit after invalidate() and stops wait() from releasing after block()", async () => {
    const origLog = console.log;
    const origError = console.error;
    let seenCheckpoint;
    console.log = (line, ...rest) => {
      if (typeof line === "string" && line.startsWith("DISPATCH_STARTUP_REVIEW ")) {
        seenCheckpoint = JSON.parse(line.slice("DISPATCH_STARTUP_REVIEW ".length)).checkpoint;
        return;
      }
      origLog(line, ...rest);
    };
    console.error = () => {};
    try {
      using invReview = new StartupReview(
        { until: futureIso(60_000), readRelease: async () => seenCheckpoint },
        new AbortController(),
      );
      const candidate = await invReview.wait(() => true, async () => true);
      invReview.invalidate();
      assert.throws(() => invReview.commit(candidate), /changed before release/);

      // After block(), wait() must never call readRelease or emit a fresh checkpoint
      // (proving `this.blocked` is set and checked independently of invalidate()).
      const blockAc = new AbortController();
      let readCalls = 0;
      using blockedReview = new StartupReview(
        {
          until: futureIso(60_000),
          readRelease: async () => {
            readCalls++;
            return seenCheckpoint;
          },
        },
        blockAc,
      );
      blockedReview.block("manual hold");
      const abortTimer = setTimeout(() => blockAc.abort(new Error("test stop")), 30);
      try {
        await assert.rejects(() => blockedReview.wait(() => true, async () => true), /test stop/);
      } finally {
        clearTimeout(abortTimer);
      }
      assert.strictEqual(readCalls, 0);
    } finally {
      console.log = origLog;
      console.error = origError;
    }
  });

  it("rejects mismatched checkpoint strings", () => {
    const ac = new AbortController();
    using review = new StartupReview({ until: futureIso(60_000), readRelease: async () => undefined }, ac);
    assert.throws(() => review.commit("not-the-checkpoint"), /changed before release/);
  });
});

describe("generateEphemeralTls", () => {
  it("produces PEM material accepted by node:tls", () => {
    const material = generateEphemeralTls(["127.0.0.1", "localhost"]);
    assert.ok(material.cert.includes("BEGIN CERTIFICATE"));
    assert.ok(material.key.includes("BEGIN PRIVATE KEY"));
    assert.strictEqual(material.ca, material.cert);
    const ctx = tls.createSecureContext({
      cert: material.cert,
      key: material.key,
      ca: material.ca,
    });
    assert.ok(ctx);
  });
});
