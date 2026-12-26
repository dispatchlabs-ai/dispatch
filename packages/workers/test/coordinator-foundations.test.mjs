// Characterization tests for pure & crypto foundations used by the cloud coordinator.
// Covers Slack input identity (idempotency), StartupReview admission/release rules,
// and ephemeral self-signed TLS generation without external credentials or Postgres.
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
    files: [],
    sharedFiles: [{ id: "F1", name: "a.txt", path: "/tmp/stage-1/a.txt" }],
    receivedAt: 1000,
    ...overrides,
  };
}

describe("sameSlackInput", () => {
  it("treats identical inputs as equal even when local admission metadata differs", () => {
    const a = baseSlackInput({ receivedAt: 1000, sharedFiles: [{ id: "F1", name: "a.txt", path: "/tmp/1/a.txt" }] });
    const b = baseSlackInput({ receivedAt: 9999, sharedFiles: [{ id: "F1", name: "a.txt", path: "/tmp/2/a.txt" }] });
    assert.strictEqual(sameSlackInput(a, b), true);
  });

  it("rejects changes to text, user, channel, or shared file IDs", () => {
    const a = baseSlackInput();
    assert.strictEqual(sameSlackInput(a, baseSlackInput({ text: "hello again" })), false);
    assert.strictEqual(sameSlackInput(a, baseSlackInput({ user: "U2" })), false);
    assert.strictEqual(sameSlackInput(a, baseSlackInput({ channel: "C2" })), false);
    assert.strictEqual(
      sameSlackInput(a, baseSlackInput({ sharedFiles: [{ id: "F2", name: "a.txt", path: "/tmp/1/a.txt" }] })),
      false,
    );
  });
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

  it("enforces item limit and aborts the startup controller on overflow", () => {
    const ac = new AbortController();
    using review = new StartupReview({ until: futureIso(60_000), readRelease: async () => undefined }, ac);
    for (let i = 0; i < 2048; i++) review.observe({ i });
    assert.throws(() => review.observe({ i: 2048 }), /admission limit exceeded/);
    assert.strictEqual(ac.signal.aborted, true);
  });

  it("refuses to commit a stale or blocked candidate", () => {
    const ac = new AbortController();
    using review = new StartupReview({ until: futureIso(60_000), readRelease: async () => undefined }, ac);
    assert.throws(() => review.commit("not-the-checkpoint"), /changed before release/);
    review.block("manual hold");
    assert.throws(() => review.commit("still-not-valid"), /changed before release/);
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
