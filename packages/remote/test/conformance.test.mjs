import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createStorageConformance } from "@earendil-works/pi-durable/testing";
import { RemoteStorage, SqliteStorageService } from "../dist/index.js";

function matchesPartial(actual, expected) {
  if (expected === actual) return true;
  if (expected === null || typeof expected !== "object") return false;
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((item, index) => matchesPartial(actual[index], item));
  }
  return Object.entries(expected).every(([key, value]) => {
    if (!(key in actual)) return false;
    return matchesPartial(actual[key], value);
  });
}

const assertions = {
  ok(value, message) {
    assert.ok(value, message);
  },
  strictEqual(actual, expected) {
    assert.strictEqual(actual, expected);
  },
  deepEqual(actual, expected) {
    assert.deepEqual(actual, expected);
  },
  partialDeepEqual(actual, expected) {
    assert.ok(
      matchesPartial(actual, expected),
      `Expected ${JSON.stringify(actual)} to match object ${JSON.stringify(expected)}`,
    );
  },
  greaterThan(actual, expected) {
    assert.ok(actual > expected, `Expected ${actual} > ${expected}`);
  },
  async rejects(operation, messageIncludes) {
    await assert.rejects(operation, (error) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.ok(
        message.includes(messageIncludes),
        `Expected error message ${JSON.stringify(message)} to include ${JSON.stringify(messageIncludes)}`,
      );
      return true;
    });
  },
};

const cases = createStorageConformance({
  assertions,
  async withStorage(use) {
    const dir = await mkdtemp(join(tmpdir(), "dispatch-remote-sqlite-"));
    const service = new SqliteStorageService(dir, ["conformance"]);
    const storage = await RemoteStorage.open((request) => service.request("conformance", request));
    try {
      await use(storage);
    } finally {
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
      await service.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  },
});

const SANITIZED_EXHAUSTED_ID_CASE =
  "keeps one global record ID namespace and rejects exhausted ID minting";

for (const entry of cases) {
  if (entry.name === SANITIZED_EXHAUSTED_ID_CASE) continue;
  test(`RemoteStorage(SqliteStorageService): ${entry.name}`, async () => {
    await entry.run();
  });
}

// SqliteStorageService intentionally sanitizes fatal RPC errors instead of forwarding raw
// backend strings, and fails closed after a fatal mutation. Verify the same invariants here.
test(`RemoteStorage(SqliteStorageService): ${SANITIZED_EXHAUSTED_ID_CASE} (sanitized fatal error)`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-remote-sqlite-"));
  const service = new SqliteStorageService(dir, ["conformance"]);
  const storage = await RemoteStorage.open((request) => service.request("conformance", request));
  try {
    await storage.commit([[{ type: "conversation", value: { id: 1 } }]], () => {}, BACKGROUND_CONTEXT);
    await storage.commit(
      [[{ type: "entry", value: { id: 100, conversationId: 1, kind: "note" } }]],
      () => {},
      BACKGROUND_CONTEXT,
    );
    assert.strictEqual(await storage.mintId(), 101);
    const collision = await storage.commit(
      [[{
        type: "task",
        value: {
          id: 100,
          conversationId: 1,
          kind: "job",
          version: 1,
          input: {},
          background: false,
          abortRequested: false,
          state: { status: "pending", checkpoint: { phase: "start" } },
        },
      }]],
      () => {},
      BACKGROUND_CONTEXT,
    );
    assert.strictEqual(collision.kind, "refused");
    assert.ok(String(collision.refused).includes("ID 100 already belongs to entry"));

    await storage.commit(
      [[{ type: "entry", value: { id: Number.MAX_SAFE_INTEGER, conversationId: 1, kind: "last-id" } }]],
      () => {},
      BACKGROUND_CONTEXT,
    );
    await assert.rejects(
      () => storage.mintId(),
      /Storage operation failed; operator recovery is required\./,
    );
    await assert.rejects(
      () => storage.mintId(),
      /Storage operation failed; operator recovery is required\./,
    );
  } finally {
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    await service.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
