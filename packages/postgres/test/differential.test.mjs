import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import * as fc from "fast-check";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { PostgresStorage, RemoteStorageConflict } from "../dist/index.js";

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
  const dir = await mkdtemp(join(tmpdir(), "dispatch-pg-pbt-"));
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
    ["-D", dataDir, "-l", logFile, "-o", `-h 127.0.0.1 -p ${port} -k ${dir}`, "start"],
    { stdio: "ignore" },
  );
  return {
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
let storeCounter = 0;

before(async () => {
  if (process.env.DATABASE_URL) {
    connectionString = process.env.DATABASE_URL;
    return;
  }
  cluster = await startDisposablePostgres();
  connectionString = cluster.connectionString;
});

after(async () => {
  if (cluster) await cluster.stop();
});

async function drainScan(scan, query, limit = 2) {
  const items = [];
  let cursor;
  for (let guard = 0; guard < 100; guard++) {
    const page = await scan(query, limit, cursor, BACKGROUND_CONTEXT);
    items.push(...page.items);
    if (page.cursor === undefined) return items;
    assert.notDeepEqual(page.cursor, cursor, "scan cursor did not advance");
    cursor = page.cursor;
  }
  throw new Error("scan did not terminate");
}

function summarizeCommitResult(result, seqs) {
  return {
    kind: result.kind,
    stored: result.stored,
    seqs: seqs.slice(0, result.stored),
  };
}

async function applyStep(pg, sq, op, model) {
  const kind = op.kind;

  if (kind === "mintId") {
    const [pgId, sqId] = await Promise.all([pg.mintId(), sq.mintId()]);
    assert.strictEqual(pgId, sqId, "mintId diverged");
    model.mintedIds.push(pgId);
    return;
  }

  let batches = [];

  if (kind === "createConversation") {
    const id = await mintBoth(pg, sq);
    const parentConv = model.convs.length && op.fork
      ? model.convs[op.parentIdx % model.convs.length]
      : undefined;
    const convEntries = parentConv ? model.entriesByConv.get(parentConv) ?? [] : [];
    const ownerConv = model.convs.length && op.hasOwner
      ? model.convs[op.ownerConvIdx % model.convs.length]
      : undefined;
    const ownerTask = ownerConv ? model.tasksByConv.get(ownerConv)?.[0] : undefined;
    const value = {
      id,
      ...(parentConv && convEntries.length
        ? { parent: { conversationId: parentConv, at: convEntries[op.forkAtIdx % convEntries.length] } }
        : {}),
      ...(ownerConv && ownerTask !== undefined
        ? { owner: { conversationId: ownerConv, taskId: ownerTask } }
        : {}),
    };
    batches = [[{ type: "conversation", value }]];
    await commitBoth(pg, sq, batches, model, (seqs) => {
      model.convs.push(id);
      model.entriesByConv.set(id, []);
      model.tasksByConv.set(id, []);
      model.usedIds.push(id);
      model.seqs.push(...seqs);
    });
    return;
  }

  if (kind === "appendEntry") {
    const convId = model.convs[op.convIdx % model.convs.length];
    const id = await mintBoth(pg, sq);
    const existing = model.entriesByConv.get(convId) ?? [];
    const head = op.setHead
      ? (existing.length && op.headOld ? existing[op.headIdx % existing.length] : id)
      : undefined;
    const value = {
      id,
      conversationId: convId,
      kind: op.entryKind,
      data: { text: op.payload, count: op.num },
      ...(head !== undefined ? { head } : {}),
    };
    batches = [[{ type: "entry", value }]];
    await commitBoth(pg, sq, batches, model, (seqs) => {
      existing.push(id);
      model.entriesByConv.set(convId, existing);
      model.entries.push({ id, convId });
      model.usedIds.push(id);
      model.seqs.push(...seqs);
    });
    return;
  }

  if (kind === "writeTask") {
    const convId = model.convs[op.convIdx % model.convs.length];
    const existingTasks = model.tasksByConv.get(convId) ?? [];
    const replacing = existingTasks.length > 0 && op.replace;
    const id = replacing ? existingTasks[op.taskIdx % existingTasks.length] : await mintBoth(pg, sq);
    const status = op.status;
    const state =
      status === "waiting"
        ? { status: "waiting", checkpoint: { phase: "wait", n: op.num }, on: [], policy: "all" }
        : status === "sleeping"
          ? { status: "sleeping", checkpoint: { phase: "sleep", n: op.num }, until: 1000 + op.num }
          : status === "completing"
            ? { status: "completing", outcome: { status: "completed", result: { ok: true } } }
            : status === "terminal"
              ? { status: "terminal", outcome: { status: "failed", error: { message: op.payload } } }
              : { status, checkpoint: { phase: "run", n: op.num } };
    const value = {
      id,
      conversationId: convId,
      kind: op.taskKind,
      version: 1,
      input: { text: op.payload },
      background: op.background,
      abortRequested: op.abortRequested,
      state,
      ...(status === "completing" || status === "terminal" ? {} : { memos: { note: op.payload } }),
    };
    batches = [[{ type: "task", value }]];
    await commitBoth(pg, sq, batches, model, (seqs) => {
      if (!replacing) {
        existingTasks.push(id);
        model.tasksByConv.set(convId, existingTasks);
        model.tasks.push(id);
        model.usedIds.push(id);
      }
      model.seqs.push(...seqs);
    });
    return;
  }

  if (kind === "writeSubmission") {
    const convId = model.convs[op.convIdx % model.convs.length];
    const existing = model.submissionsByConv.get(convId) ?? [];
    const replacing = existing.length > 0 && op.replace;
    const id = replacing ? existing[op.subIdx % existing.length].id : await mintBoth(pg, sq);
    const requestId = op.hasRequestId ? op.requestId : undefined;
    const entryIds = model.entriesByConv.get(convId) ?? [];
    const entryId = entryIds.length ? entryIds[0] : undefined;
    let value;
    if (op.subType === "continue") {
      value = {
        id,
        conversationId: convId,
        type: "continue",
        ...(requestId !== undefined ? { requestId } : {}),
        ...(op.subStatus === "done" && entryId !== undefined
          ? { status: "done", answer: entryId }
          : op.subStatus === "unanswered"
            ? { status: "unanswered", reason: op.payload }
            : { status: "placed" }),
      };
    } else if (op.subType === "write") {
      value = {
        id,
        conversationId: convId,
        type: "write",
        ...(requestId !== undefined ? { requestId } : {}),
        ...(op.subStatus === "done" && entryId !== undefined
          ? { status: "done", entry: entryId }
          : op.subStatus === "unanswered"
            ? { status: "unanswered", reason: op.payload }
            : { status: "queued" }),
      };
    } else {
      value = {
        id,
        conversationId: convId,
        type: "input",
        ...(requestId !== undefined ? { requestId } : {}),
        ...(op.subStatus === "done" && entryId !== undefined
          ? { status: "done", entry: entryId, answer: entryId }
          : op.subStatus === "placed" && entryId !== undefined
            ? { status: "placed", entry: entryId }
            : op.subStatus === "unanswered"
              ? { status: "unanswered", reason: op.payload }
              : { status: "queued" }),
      };
    }
    batches = [[{ type: "submission", value }]];
    await commitBoth(pg, sq, batches, model, (seqs) => {
      if (!replacing) {
        existing.push({ id, requestId });
        model.submissionsByConv.set(convId, existing);
        model.submissions.push(id);
        model.usedIds.push(id);
      }
      if (requestId !== undefined) model.requestIds.add(`${convId}\0${requestId}`);
      model.seqs.push(...seqs);
    });
    return;
  }

  if (kind === "createDocument") {
    const convId = model.convs[op.convIdx % model.convs.length];
    const id = await mintBoth(pg, sq);
    const scope = op.sessionScope
      ? { kind: "session" }
      : { kind: "conversation", conversationId: convId };
    const key = op.keyed ? op.docKey : undefined;
    const record = {
      id,
      kind: op.docKind,
      ...(key !== undefined ? { key } : {}),
      scope,
      ...(scope.kind === "conversation"
        ? { history: op.rewindable ? "rewindable" : "latest", fork: op.rewindable ? "asOf" : "initial" }
        : {}),
    };
    const content = {
      version: 1,
      kind: "base",
      value: { count: op.num, note: op.payload },
    };
    batches = [[{ type: "document.create", record, content }]];
    const keyId = `${scope.kind}:${scope.conversationId ?? ""}:${op.docKind}:${key ?? ""}`;
    await commitBoth(pg, sq, batches, model, (seqs) => {
      model.docs.set(id, { id, record, retired: false, keyId, version: 1, rewindable: scope.kind === "conversation" && op.rewindable });
      model.docAddresses.push({ kind: op.docKind, scope, ...(key !== undefined ? { key } : {}) });
      model.usedIds.push(id);
      model.seqs.push(...seqs);
    });
    return;
  }

  if (kind === "changeDocument") {
    const activeDocs = [...model.docs.values()].filter((d) => !d.retired);
    if (activeDocs.length === 0) return;
    const doc = activeDocs[op.docIdx % activeDocs.length];
    const content = op.asBase
      ? { version: doc.version + (op.bumpVersion ? 1 : 0), kind: "base", value: { count: op.num, note: op.payload } }
      : { kind: "delta", version: doc.version, ops: [["s", ["count"], op.num], ["s", ["note"], op.payload]] };
    batches = [[{ type: "document.change", id: doc.id, content }]];
    await commitBoth(pg, sq, batches, model, (seqs) => {
      if (op.asBase && op.bumpVersion) doc.version += 1;
      model.seqs.push(...seqs);
    });
    return;
  }

  if (kind === "retireDocument") {
    const activeDocs = [...model.docs.values()].filter((d) => !d.retired);
    if (activeDocs.length === 0) return;
    const doc = activeDocs[op.docIdx % activeDocs.length];
    batches = [[{ type: "document.retire", id: doc.id }]];
    await commitBoth(pg, sq, batches, model, (seqs) => {
      doc.retired = true;
      model.seqs.push(...seqs);
    });
    return;
  }

  if (kind === "groupedCommit") {
    const convId = model.convs[op.convIdx % model.convs.length];
    const goodId = await mintBoth(pg, sq);
    const secondId = op.injectCollision && model.usedIds.length > 0
      ? model.usedIds[op.collisionIdx % model.usedIds.length]
      : await mintBoth(pg, sq);
    const batch1 = [{ type: "entry", value: { id: goodId, conversationId: convId, kind: "batch-1", data: { text: op.payload } } }];
    // Inject a colliding task ID into batch 2 when requested (should keep batch 1 and refuse batch 2).
    const batch2 = [
      {
        type: "task",
        value: {
          id: secondId,
          conversationId: convId,
          kind: "batch-2",
          version: 1,
          input: {},
          background: false,
          abortRequested: false,
          state: { status: "pending", checkpoint: { phase: "p" } },
        },
      },
    ];
    batches = [batch1, batch2];
    const pgSeqs = [];
    const sqSeqs = [];
    const [pgRes, sqRes] = await Promise.all([
      pg.commit(batches, (i, seq) => { pgSeqs[i] = seq; }, BACKGROUND_CONTEXT),
      sq.commit(batches, (i, seq) => { sqSeqs[i] = seq; }, BACKGROUND_CONTEXT),
    ]);
    assert.deepEqual(
      summarizeCommitResult(pgRes, pgSeqs),
      summarizeCommitResult(sqRes, sqSeqs),
      "groupedCommit outcome diverged",
    );
    if (pgRes.stored >= 1) {
      const existing = model.entriesByConv.get(convId) ?? [];
      existing.push(goodId);
      model.entriesByConv.set(convId, existing);
      model.entries.push({ id: goodId, convId });
      model.usedIds.push(goodId);
    }
    if (pgRes.stored >= 2) {
      const existingTasks = model.tasksByConv.get(convId) ?? [];
      existingTasks.push(secondId);
      model.tasksByConv.set(convId, existingTasks);
      model.tasks.push(secondId);
      model.usedIds.push(secondId);
    }
    model.seqs.push(...pgSeqs.slice(0, pgRes.stored));
  }
}

async function mintBoth(pg, sq) {
  const [pgId, sqId] = await Promise.all([pg.mintId(), sq.mintId()]);
  assert.strictEqual(pgId, sqId, "mintId diverged");
  return pgId;
}

async function commitBoth(pg, sq, batches, model, onStored) {
  const pgSeqs = [];
  const sqSeqs = [];
  const [pgRes, sqRes] = await Promise.all([
    pg.commit(batches, (i, seq) => { pgSeqs[i] = seq; }, BACKGROUND_CONTEXT),
    sq.commit(batches, (i, seq) => { sqSeqs[i] = seq; }, BACKGROUND_CONTEXT),
  ]);
  assert.deepEqual(
    summarizeCommitResult(pgRes, pgSeqs),
    summarizeCommitResult(sqRes, sqSeqs),
    `commit result diverged for ${JSON.stringify(batches)}`,
  );
  if (pgRes.kind === "stored") onStored(pgSeqs);
}

async function assertStoresEquivalent(pg, sq, model) {
  // Conversations: direct reads + ascending/descending scans
  for (const id of model.convs) {
    assert.deepEqual(
      await pg.conversation(id, BACKGROUND_CONTEXT),
      await sq.conversation(id, BACKGROUND_CONTEXT),
      `conversation(${id}) diverged`,
    );
  }
  for (const order of ["ascending", "descending"]) {
    assert.deepEqual(
      await drainScan((q, l, c, ctx) => pg.scanConversations(q, l, c, ctx), { order }),
      await drainScan((q, l, c, ctx) => sq.scanConversations(q, l, c, ctx), { order }),
      `scanConversations(${order}) diverged`,
    );
  }

  // Entries: direct reads, fork-aware scans, latest head markers
  for (const { id, convId } of model.entries) {
    assert.deepEqual(
      await pg.entry(id, BACKGROUND_CONTEXT),
      await sq.entry(id, BACKGROUND_CONTEXT),
      `entry(${id}) diverged`,
    );
    assert.deepEqual(
      await pg.entry(convId, id, BACKGROUND_CONTEXT),
      await sq.entry(convId, id, BACKGROUND_CONTEXT),
      `entry(${convId}, ${id}) diverged`,
    );
  }
  for (const convId of model.convs) {
    for (const order of ["ascending", "descending"]) {
      assert.deepEqual(
        await drainScan((q, l, c, ctx) => pg.scanEntries(q, l, c, ctx), { conversationId: convId, order }),
        await drainScan((q, l, c, ctx) => sq.scanEntries(q, l, c, ctx), { conversationId: convId, order }),
        `scanEntries(${convId}, ${order}) diverged`,
      );
    }
    assert.deepEqual(
      await pg.findLatestHeadMarker(convId, undefined, BACKGROUND_CONTEXT),
      await sq.findLatestHeadMarker(convId, undefined, BACKGROUND_CONTEXT),
      `findLatestHeadMarker(${convId}) diverged`,
    );
  }

  // Tasks: direct reads + filtered scans
  for (const id of model.tasks) {
    assert.deepEqual(
      await pg.task(id, BACKGROUND_CONTEXT),
      await sq.task(id, BACKGROUND_CONTEXT),
      `task(${id}) diverged`,
    );
  }
  for (const status of [undefined, "pending", "running", "waiting", "sleeping", "completing", "terminal"]) {
    const query = status ? { status, order: "ascending" } : { order: "descending" };
    assert.deepEqual(
      await drainScan((q, l, c, ctx) => pg.scanTasks(q, l, c, ctx), query),
      await drainScan((q, l, c, ctx) => sq.scanTasks(q, l, c, ctx), query),
      `scanTasks(${status}) diverged`,
    );
  }

  // Submissions: direct reads, requestId lookup, scans
  for (const id of model.submissions) {
    assert.deepEqual(
      await pg.submission(id, BACKGROUND_CONTEXT),
      await sq.submission(id, BACKGROUND_CONTEXT),
      `submission(${id}) diverged`,
    );
  }
  for (const key of model.requestIds) {
    const [convStr, requestId] = key.split("\0");
    const convId = Number(convStr);
    assert.deepEqual(
      await pg.submissionByRequest(convId, requestId, BACKGROUND_CONTEXT),
      await sq.submissionByRequest(convId, requestId, BACKGROUND_CONTEXT),
      `submissionByRequest(${convId}, ${JSON.stringify(requestId)}) diverged`,
    );
  }
  assert.deepEqual(
    await drainScan((q, l, c, ctx) => pg.scanSubmissions(q, l, c, ctx), { order: "ascending" }),
    await drainScan((q, l, c, ctx) => sq.scanSubmissions(q, l, c, ctx), { order: "ascending" }),
    "scanSubmissions diverged",
  );

  // Documents: current + historical snapshots on rewindable docs + scans
  const sampleSeqs = model.seqs.length
    ? [model.seqs[0], model.seqs[Math.floor(model.seqs.length / 2)], model.seqs[model.seqs.length - 1]]
    : [];
  for (const doc of model.docs.values()) {
    assert.deepEqual(
      await pg.document(doc.id, "current", BACKGROUND_CONTEXT),
      await sq.document(doc.id, "current", BACKGROUND_CONTEXT),
      `document(${doc.id}, current) diverged`,
    );
    if (doc.rewindable) {
      for (const seq of sampleSeqs) {
        assert.deepEqual(
          await pg.document(doc.id, seq, BACKGROUND_CONTEXT),
          await sq.document(doc.id, seq, BACKGROUND_CONTEXT),
          `document(${doc.id}, ${seq}) diverged`,
        );
      }
    }
  }
  for (const address of model.docAddresses) {
    assert.deepEqual(
      await pg.findDocument(address, "current", BACKGROUND_CONTEXT),
      await sq.findDocument(address, "current", BACKGROUND_CONTEXT),
      `findDocument(${JSON.stringify(address)}, current) diverged`,
    );
    assert.deepEqual(
      await drainScan((q, l, c, ctx) => pg.scanDocuments(q, l, c, ctx), { scope: address.scope, at: "current" }),
      await drainScan((q, l, c, ctx) => sq.scanDocuments(q, l, c, ctx), { scope: address.scope, at: "current" }),
      `scanDocuments(${JSON.stringify(address.scope)}) diverged`,
    );
  }
}

const weirdStringArb = fc.oneof(
  fc.string({ maxLength: 16 }),
  fc.constantFrom("", "plain", "a\0b", "emoji \u{1F680}", "like %_\\", "quote'\"\\"),
);

const opArb = fc.oneof(
  fc.record({ kind: fc.constant("mintId") }),
  fc.record({
    kind: fc.constant("createConversation"),
    fork: fc.boolean(),
    parentIdx: fc.nat(10),
    forkAtIdx: fc.nat(10),
    hasOwner: fc.boolean(),
    ownerConvIdx: fc.nat(10),
  }),
  fc.record({
    kind: fc.constant("appendEntry"),
    convIdx: fc.nat(10),
    entryKind: fc.constantFrom("pi.user", "pi.assistant", "note", "pi.reset"),
    payload: weirdStringArb,
    num: fc.integer({ min: -1000, max: 1000 }),
    setHead: fc.boolean(),
    headOld: fc.boolean(),
    headIdx: fc.nat(10),
  }),
  fc.record({
    kind: fc.constant("writeTask"),
    convIdx: fc.nat(10),
    replace: fc.boolean(),
    taskIdx: fc.nat(10),
    taskKind: fc.constantFrom("pi.generation", "pi.tool", "custom"),
    status: fc.constantFrom("pending", "running", "waiting", "sleeping", "completing", "terminal"),
    background: fc.boolean(),
    abortRequested: fc.boolean(),
    payload: weirdStringArb,
    num: fc.integer({ min: 0, max: 1000 }),
  }),
  fc.record({
    kind: fc.constant("writeSubmission"),
    convIdx: fc.nat(10),
    replace: fc.boolean(),
    subIdx: fc.nat(10),
    subType: fc.constantFrom("input", "write", "continue"),
    subStatus: fc.constantFrom("queued", "placed", "done", "unanswered"),
    hasRequestId: fc.boolean(),
    requestId: fc.constantFrom("req-1", "req-2", "req_%_\\", "req\0x"),
    payload: weirdStringArb,
  }),
  fc.record({
    kind: fc.constant("createDocument"),
    convIdx: fc.nat(10),
    sessionScope: fc.boolean(),
    keyed: fc.boolean(),
    docKind: fc.constantFrom("pi.agent", "pi.usage", "custom.doc"),
    docKey: fc.constantFrom("k1", "k2", "k_%_\\"),
    rewindable: fc.boolean(),
    payload: weirdStringArb,
    num: fc.integer({ min: -100, max: 100 }),
  }),
  fc.record({
    kind: fc.constant("changeDocument"),
    docIdx: fc.nat(10),
    asBase: fc.boolean(),
    bumpVersion: fc.boolean(),
    payload: weirdStringArb,
    num: fc.integer({ min: -100, max: 100 }),
  }),
  fc.record({
    kind: fc.constant("retireDocument"),
    docIdx: fc.nat(10),
  }),
  fc.record({
    kind: fc.constant("groupedCommit"),
    convIdx: fc.nat(10),
    injectCollision: fc.boolean(),
    collisionIdx: fc.nat(10),
    payload: weirdStringArb,
  }),
);

test("differential: PostgresStorage matches stock SqliteStorage across random operation sequences", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 24 }), async (ops) => {
      const storeId = `pbt:diff:${++storeCounter}`;
      const pg = await PostgresStorage.open({ connectionString, storeId });
      const sqliteDb = await openNodeSqliteDatabase(":memory:");
      const sq = await SqliteStorage.open(sqliteDb);
      try {
        const model = {
          convs: [1],
          entries: [],
          entriesByConv: new Map([[1, []]]),
          tasks: [],
          tasksByConv: new Map([[1, []]]),
          submissions: [],
          submissionsByConv: new Map([[1, []]]),
          requestIds: new Set(),
          docs: new Map(),
          docAddresses: [],
          usedIds: [1],
          mintedIds: [],
          seqs: [],
        };
        await commitBoth(pg, sq, [[{ type: "conversation", value: { id: 1 } }]], model, (seqs) => {
          model.seqs.push(...seqs);
        });
        for (const op of ops) {
          await applyStep(pg, sq, op, model);
        }
        await assertStoresEquivalent(pg, sq, model);
      } finally {
        await pg.close(BACKGROUND_CONTEXT).catch(() => {});
        await sq.close(BACKGROUND_CONTEXT).catch(() => {});
      }
    }),
    { numRuns: 35, verbose: false },
  );
});

test("property: remoteMutation is idempotent under replays and rejects hash mismatch or out-of-order seq", async () => {
  const actionArb = fc.oneof(
    fc.record({ kind: fc.constant("new"), payload: weirdStringArb }),
    fc.record({ kind: fc.constant("replayLast") }),
    fc.record({ kind: fc.constant("conflictLast"), payload: weirdStringArb }),
    fc.record({ kind: fc.constant("outOfOrder"), jump: fc.integer({ min: 2, max: 5 }) }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(actionArb, { minLength: 1, maxLength: 20 }), async (actions) => {
      const storeId = `pbt:receipt:${++storeCounter}`;
      const pg = await PostgresStorage.open({ connectionString, storeId });
      try {
        await pg.claimRemoteSession("exec-1");
        let seq = 0;
        let lastReq;
        let lastReceipt;
        const committedIds = [];
        for (const action of actions) {
          if (action.kind === "new") {
            const id = 2 + seq;
            seq += 1;
            const req = {
              attemptId: "exec-1",
              sessionId: "exec-1",
              sequence: seq,
              method: "commit",
              batches: [[{ type: "conversation", value: { id } }]],
            };
            const receipt = await pg.remoteMutation(req, () => {});
            assert.strictEqual(receipt.stored, 1);
            assert.strictEqual(receipt.seqs.length, 1);
            committedIds.push(id);
            lastReq = req;
            lastReceipt = receipt;
          } else if (action.kind === "replayLast" && lastReq) {
            const replay = await pg.remoteMutation(lastReq, () => {});
            assert.deepEqual(replay, lastReceipt);
          } else if (action.kind === "conflictLast" && lastReq) {
            const bad = {
              ...lastReq,
              batches: [[{ type: "entry", value: { id: 9000 + seq, conversationId: 1, kind: "conflict", data: action.payload } }]],
            };
            await assert.rejects(() => pg.remoteMutation(bad, () => {}), RemoteStorageConflict);
          } else if (action.kind === "outOfOrder") {
            const bad = {
              attemptId: "exec-1",
              sessionId: "exec-1",
              sequence: seq + action.jump,
              method: "mintId",
            };
            await assert.rejects(() => pg.remoteMutation(bad, () => {}), RemoteStorageConflict);
          }
        }
        // Exactly the accepted `new` mutations exist in the database.
        const page = await pg.scanConversations({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
        assert.deepEqual(page.items.map((c) => c.id), committedIds);
      } finally {
        await pg.close(BACKGROUND_CONTEXT).catch(() => {});
      }
    }),
    { numRuns: 25 },
  );
});
