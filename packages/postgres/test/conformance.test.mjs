import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import pg from "pg";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createStorageConformance } from "@earendil-works/pi-durable/testing";
import { RemoteStorage } from "@dispatch/remote";
import {
  PostgresStorage,
  PostgresStorageService,
  RemoteStorageConflict,
} from "../dist/index.js";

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

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function startDisposablePostgres() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-pg-test-"));
  const dataDir = join(dir, "data");
  const logFile = join(dir, "postgres.log");
  const port = await freePort();
  execFileSync(
    "initdb",
    ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-locale", "--encoding=UTF8"],
    { stdio: "ignore" },
  );
  execFileSync(
    "pg_ctl",
    [
      "-D",
      dataDir,
      "-l",
      logFile,
      "-o",
      `-h 127.0.0.1 -p ${port} -k ${dir}`,
      "start",
    ],
    { stdio: "ignore" },
  );
  return {
    port,
    connectionString: `postgres://postgres@127.0.0.1:${port}/postgres`,
    async stop() {
      try {
        execFileSync("pg_ctl", ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

let cluster;
let connectionString;
let pgPort;
let storeCounter = 0;

function nextStoreId(prefix) {
  return `${prefix}:${++storeCounter}`;
}

before(async () => {
  if (process.env.DATABASE_URL) {
    connectionString = process.env.DATABASE_URL;
    pgPort = Number(new URL(connectionString).port || 5432);
    return;
  }
  cluster = await startDisposablePostgres();
  connectionString = cluster.connectionString;
  pgPort = cluster.port;
});

after(async () => {
  if (cluster) await cluster.stop();
});

const pgCases = createStorageConformance({
  assertions,
  async withStorage(use) {
    const storeId = nextStoreId("conformance:pg");
    const storage = await PostgresStorage.open({ connectionString, storeId });
    try {
      await use(storage);
    } finally {
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    }
  },
});

for (const entry of pgCases) {
  test(`PostgresStorage: ${entry.name}`, async () => {
    await entry.run();
  });
}

const remotePgCases = createStorageConformance({
  assertions,
  async withStorage(use) {
    const storeId = nextStoreId("conformance:remote-pg");
    const service = new PostgresStorageService({ connectionString }, (id) => id === storeId);
    const storage = await RemoteStorage.open((request) => service.request(storeId, request));
    try {
      await use(storage);
    } finally {
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
      await service.close().catch(() => {});
    }
  },
});

const SANITIZED_EXHAUSTED_ID_CASE =
  "keeps one global record ID namespace and rejects exhausted ID minting";

for (const entry of remotePgCases) {
  if (entry.name === SANITIZED_EXHAUSTED_ID_CASE) continue;
  test(`RemoteStorage(PostgresStorageService): ${entry.name}`, async () => {
    await entry.run();
  });
}

// PostgresStorageService intentionally sanitizes fatal RPC errors instead of forwarding raw
// backend strings, and fails closed after a fatal mutation. Verify the same invariants here.
test(`RemoteStorage(PostgresStorageService): ${SANITIZED_EXHAUSTED_ID_CASE} (sanitized fatal error)`, async () => {
  const storeId = nextStoreId("conformance:remote-pg-ids");
  const service = new PostgresStorageService({ connectionString }, (id) => id === storeId);
  const storage = await RemoteStorage.open((request) => service.request(storeId, request));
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
      /Storage failed; retain executor identity and reconcile native receipts before recovery\./,
    );
    await assert.rejects(
      () => storage.mintId(),
      /Storage failed; retain executor identity and reconcile native receipts before recovery\./,
    );
  } finally {
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    await service.close().catch(() => {});
  }
});

// --- Fault, fencing, and remote receipt tests ---

test("PostgresStorage: dropped socket after COMMIT fails closed and preserves committed write once", async () => {
  const storeId = nextStoreId("fault:drop-commit");
  const commitFrame = Buffer.concat([
    Buffer.from([0x51, 0, 0, 0, 11]),
    Buffer.from("COMMIT\0", "utf8"),
  ]);
  let armed = false;
  let dropped = false;
  const sockets = new Set();

  const proxy = net.createServer((clientSocket) => {
    const upstream = net.connect(pgPort, "127.0.0.1");
    sockets.add(clientSocket);
    sockets.add(upstream);
    let sawCommit = false;
    let commitReplySeen = false;

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
    };
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);
    clientSocket.on("error", () => upstream.destroy());
    upstream.on("error", () => clientSocket.destroy());

    clientSocket.on("data", (chunk) => {
      if (armed && chunk.includes(commitFrame)) sawCommit = true;
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      // Wait for Postgres CommandComplete ('C') for COMMIT before cutting the client link.
      if (sawCommit && !commitReplySeen && chunk.includes(Buffer.from("COMMIT\0", "utf8"))) {
        commitReplySeen = true;
        dropped = true;
        clientSocket.destroy();
        upstream.end();
        return;
      }
      clientSocket.write(chunk);
    });
  });

  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxy.address().port;
  const proxiedUrl = `postgres://postgres@127.0.0.1:${proxyPort}/postgres`;

  const storage = await PostgresStorage.open({ connectionString: proxiedUrl, storeId });
  try {
    armed = true;
    const convId = 2;
    await assert.rejects(
      () =>
        storage.commit(
          [[{ type: "conversation", value: { id: convId } }]],
          () => {},
          BACKGROUND_CONTEXT,
        ),
      /COMMIT outcome is uncertain|connection|terminated/i,
    );
    assert.strictEqual(dropped, true, "proxy should have dropped the COMMIT reply");
    assert.strictEqual(storage.healthy, false, "storage must mark itself unhealthy");

    // Fenced writer must refuse subsequent writes and reads.
    await assert.rejects(
      () => storage.conversation(convId, BACKGROUND_CONTEXT),
      /COMMIT outcome is uncertain|connection|lost|ended/i,
    );

    // Wait until Postgres observes the disconnected session and releases its advisory lock.
    const probe = new pg.Client({ connectionString });
    await probe.connect();
    try {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const { rows } = await probe.query(
          "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND pid <> pg_backend_pid()",
        );
        if (rows[0].count === 0) break;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for advisory lock release (${rows[0].count} remaining)`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await probe.end();
    }

    // A healthy reader sees the committed conversation exactly once.
    const seen = await PostgresStorage.readSnapshot(
      { connectionString, storeId },
      (reader) => reader.conversation(convId, BACKGROUND_CONTEXT),
    );
    assert.deepEqual(seen, { id: convId });
  } finally {
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  }
});

test("PostgresStorage: remoteMutation replays cached receipt and rejects hash mismatch / out-of-order", async () => {
  const storeId = nextStoreId("fault:remote-receipt");
  const storage = await PostgresStorage.open({ connectionString, storeId });
  try {
    await storage.claimRemoteSession("sess-1");

    const batches1 = [[{ type: "conversation", value: { id: 2 } }]];
    const req1 = { attemptId: "sess-1", sessionId: "sess-1", sequence: 1, method: "commit", batches: batches1 };
    const first = await storage.remoteMutation(req1, () => {});
    assert.deepEqual(first, { stored: 1, seqs: [1] });

    // Exact replay returns cached receipt without double-committing or bumping next_seq.
    const replay = await storage.remoteMutation(req1, () => {});
    assert.deepEqual(replay, first);

    const batchesOther = [[{ type: "conversation", value: { id: 3 } }]];
    // Same sequence with different payload must conflict.
    await assert.rejects(
      () =>
        storage.remoteMutation(
          { attemptId: "sess-1", sessionId: "sess-1", sequence: 1, method: "commit", batches: batchesOther },
          () => {},
        ),
      RemoteStorageConflict,
    );

    // Out-of-order sequence must conflict.
    await assert.rejects(
      () =>
        storage.remoteMutation(
          { attemptId: "sess-1", sessionId: "sess-1", sequence: 3, method: "mintId" },
          () => {},
        ),
      RemoteStorageConflict,
    );

    // Second conversation was never written.
    assert.strictEqual(await storage.conversation(3, BACKGROUND_CONTEXT), undefined);

    // Reclaiming an active session that has made progress must conflict.
    await assert.rejects(() => storage.claimRemoteSession("sess-1"), RemoteStorageConflict);
    await assert.rejects(() => storage.claimRemoteSession("sess-2"), RemoteStorageConflict);
  } finally {
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
});

test("PostgresStorage: retireRemoteSession with openIntent never clobbers another active session", async () => {
  const storeId = nextStoreId("fault:retire-open-intent");
  const storage = await PostgresStorage.open({ connectionString, storeId });
  try {
    // 1. Unowned store: openIntent tombstones an interrupted opener.
    await storage.retireRemoteSession("aborted-open", { openIntent: true });
    await assert.rejects(() => storage.claimRemoteSession("aborted-open"), RemoteStorageConflict);

    // 2. A healthy session can still claim the store.
    await storage.claimRemoteSession("active-1");

    // 3. Neither default retirement nor openIntent may retire/clobber a different active session.
    await assert.rejects(
      () => storage.retireRemoteSession("other-session"),
      RemoteStorageConflict,
    );
    await assert.rejects(
      () => storage.retireRemoteSession("other-session", { openIntent: true }),
      RemoteStorageConflict,
    );

    // Active session remains valid.
    await storage.assertRemoteSession("active-1", "active-1");

    // 4. Retiring the exact active session closes it and allows a new session to take over.
    await storage.retireRemoteSession("active-1");
    await assert.rejects(
      () => storage.assertRemoteSession("active-1", "active-1"),
      RemoteStorageConflict,
    );
    await storage.claimRemoteSession("active-2");
    await storage.assertRemoteSession("active-2", "active-2");

    // Retired session can never reclaim.
    await assert.rejects(() => storage.claimRemoteSession("active-1"), RemoteStorageConflict);
  } finally {
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
});
