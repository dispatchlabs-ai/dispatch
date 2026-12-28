import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign as cryptoSign } from "node:crypto";
import { test } from "node:test";
import * as fc from "fast-check";
import {
  buildEvidence,
  canonicalJson,
  computeCheckIdentity,
  computeJobId,
  computeKeyId,
  generateKeyPair,
  SANDBOX_CONTRACT_VERSION,
  signReceipt,
  verifyReceipt,
} from "../dist/receipt.js";

const hexChar = fc.constantFrom(
  "0", "1", "2", "3", "4", "5", "6", "7",
  "8", "9", "a", "b", "c", "d", "e", "f",
);
const hex40 = fc.string({ unit: hexChar, minLength: 40, maxLength: 40 });
const hex64 = fc.string({ unit: hexChar, minLength: 64, maxLength: 64 });
const identChar = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-".split(""),
);
const repoPart = fc.string({ unit: identChar, minLength: 1, maxLength: 16 });
const repoNameArb = fc.tuple(repoPart, repoPart).map(([owner, name]) => `${owner}/${name}`);
const workerNameArb = fc.string({ unit: identChar, minLength: 1, maxLength: 24 });
const outcomeArb = fc.constantFrom("passed", "failed", "setup", "timeout", "infrastructure");

const toolsArb = fc.dictionary(
  fc.string({ unit: identChar, minLength: 1, maxLength: 10 }),
  fc.string({ minLength: 1, maxLength: 24 }),
  { maxKeys: 5 },
);

const checkSourcesArb = fc.dictionary(
  fc.constantFrom("./scripts/check", "./bin/check", "./scripts/check-package"),
  hex64,
  { minKeys: 1, maxKeys: 3 },
);

const contractArb = fc.record({
  checks: fc.array(fc.constantFrom("./scripts/check", "./bin/check", "./scripts/check-package"), {
    minLength: 1,
    maxLength: 2,
  }),
  capabilities: fc.record({ nix: fc.boolean(), shareNet: fc.boolean() }),
  tools: toolsArb,
  timeoutMs: fc.integer({ min: 1000, max: 3_600_000 }),
  maxLogBytes: fc.integer({ min: 1024, max: 50_000_000 }),
  limits: fc.record({
    cpuQuota: fc.constantFrom("100%", "200%", "400%"),
    memoryMax: fc.constantFrom("1G", "2G", "4G"),
  }),
  sandboxContract: fc.constant(SANDBOX_CONTRACT_VERSION),
});

const stageArb = fc.record({
  command: fc.constantFrom("./scripts/check", "./bin/check", "./scripts/check-package"),
  exitCode: fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 255 })),
  ms: fc.integer({ min: 0, max: 600_000 }),
  cause: fc.option(fc.string({ unit: identChar, minLength: 1, maxLength: 20 }), { nil: undefined }),
}).map((stage) => {
  if (stage.cause === undefined) {
    return { command: stage.command, exitCode: stage.exitCode, ms: stage.ms };
  }
  return stage;
});

const receiptArb = fc.record({
  worker: workerNameArb,
  repository: repoNameArb,
  commit: hex40,
  tree: hex40,
  contract: contractArb,
  checkSources: checkSourcesArb,
  outcome: outcomeArb,
  stages: fc.array(stageArb, { maxLength: 3 }),
  evidenceText: fc.string({ minLength: 0, maxLength: 200 }),
  logSha: hex64,
  logBytes: fc.integer({ min: 0, max: 10_000_000 }),
  attempt: fc.integer({ min: 1, max: 10 }),
  startedAt: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
  durationMs: fc.integer({ min: 0, max: 600_000 }),
}).map((r) => ({
  version: 1,
  worker: r.worker,
  repository: r.repository,
  commit: r.commit,
  tree: r.tree,
  checkIdentity: computeCheckIdentity(r.contract, r.checkSources),
  checkSources: r.checkSources,
  outcome: r.outcome,
  stages: r.stages,
  evidence: r.outcome === "passed" ? "" : r.evidenceText,
  log: { sha256: r.logSha, bytes: r.logBytes },
  attempt: r.attempt,
  startedAt: r.startedAt,
  finishedAt: r.startedAt + r.durationMs,
}));

function assertReceiptsEqualFieldByField(actual, expected) {
  assert.strictEqual(actual.version, expected.version);
  assert.strictEqual(actual.worker, expected.worker);
  assert.strictEqual(actual.repository, expected.repository);
  assert.strictEqual(actual.commit, expected.commit);
  assert.strictEqual(actual.tree, expected.tree);
  assert.strictEqual(actual.checkIdentity, expected.checkIdentity);
  const actualSourceKeys = Object.keys(actual.checkSources).sort();
  const expectedSourceKeys = Object.keys(expected.checkSources).sort();
  assert.strictEqual(actualSourceKeys.length, expectedSourceKeys.length);
  for (let i = 0; i < expectedSourceKeys.length; i++) {
    const key = expectedSourceKeys[i];
    assert.strictEqual(actualSourceKeys[i], key);
    assert.strictEqual(actual.checkSources[key], expected.checkSources[key]);
  }
  assert.strictEqual(actual.outcome, expected.outcome);
  assert.strictEqual(actual.stages.length, expected.stages.length);
  for (let i = 0; i < expected.stages.length; i++) {
    assert.strictEqual(actual.stages[i].command, expected.stages[i].command);
    assert.strictEqual(actual.stages[i].exitCode, expected.stages[i].exitCode);
    assert.strictEqual(actual.stages[i].ms, expected.stages[i].ms);
    assert.strictEqual(actual.stages[i].cause, expected.stages[i].cause);
  }
  assert.strictEqual(actual.evidence, expected.evidence);
  assert.strictEqual(actual.log.sha256, expected.log.sha256);
  assert.strictEqual(actual.log.bytes, expected.log.bytes);
  assert.strictEqual(actual.attempt, expected.attempt);
  assert.strictEqual(actual.startedAt, expected.startedAt);
  assert.strictEqual(actual.finishedAt, expected.finishedAt);
}

test("property: canonical identity is invariant to key order and sensitive to value changes", async () => {
  await fc.assert(
    fc.property(contractArb, checkSourcesArb, (contract, checkSources) => {
      const reversedTools = Object.fromEntries(Object.entries(contract.tools).reverse());
      const reversedSources = Object.fromEntries(Object.entries(checkSources).reverse());
      const reorderedContract = {
        sandboxContract: contract.sandboxContract,
        limits: { memoryMax: contract.limits.memoryMax, cpuQuota: contract.limits.cpuQuota },
        maxLogBytes: contract.maxLogBytes,
        timeoutMs: contract.timeoutMs,
        tools: reversedTools,
        capabilities: { shareNet: contract.capabilities.shareNet, nix: contract.capabilities.nix },
        checks: [...contract.checks],
      };

      const id1 = computeCheckIdentity(contract, checkSources);
      const id2 = computeCheckIdentity(reorderedContract, reversedSources);
      assert.strictEqual(id1, id2);
      assert.match(id1, /^[0-9a-f]{64}$/);

      const flippedContract = {
        ...contract,
        capabilities: { ...contract.capabilities, nix: !contract.capabilities.nix },
      };
      assert.notStrictEqual(id1, computeCheckIdentity(flippedContract, checkSources));

      const firstPath = Object.keys(checkSources)[0];
      const mutatedDigest = (checkSources[firstPath][0] === "0" ? "1" : "0") + checkSources[firstPath].slice(1);
      const mutatedSources = { ...checkSources, [firstPath]: mutatedDigest };
      assert.notStrictEqual(id1, computeCheckIdentity(contract, mutatedSources));
    }),
    { numRuns: 100 },
  );
});

test("property: computeJobId is deterministic and distinguishes worker, repository, commit and contract", async () => {
  await fc.assert(
    fc.property(workerNameArb, repoNameArb, hex40, contractArb, (worker, repository, commit, contract) => {
      const id = computeJobId({ worker, repository, commit, contract });
      const reversedTools = Object.fromEntries(Object.entries(contract.tools).reverse());
      const same = computeJobId({
        worker,
        repository,
        commit,
        contract: { ...contract, tools: reversedTools },
      });
      assert.strictEqual(id, same);

      const otherCommit = (commit[0] === "a" ? "b" : "a") + commit.slice(1);
      assert.notStrictEqual(id, computeJobId({ worker, repository, commit: otherCommit, contract }));
      assert.notStrictEqual(id, computeJobId({ worker: `${worker}-other`, repository, commit, contract }));
    }),
    { numRuns: 60 },
  );
});

test("property: signReceipt and verifyReceipt round-trip and refuse any single-byte mutation of payload, key or signature", async () => {
  const keysA = generateKeyPair();
  const keysB = generateKeyPair();
  const privA = createPrivateKey(keysA.privateKeyPem);

  await fc.assert(
    fc.property(
      receiptArb,
      fc.integer({ min: 0, max: 10_000 }),
      fc.integer({ min: 1, max: 255 }),
      (receipt, bytePick, xorMask) => {
        const signed = signReceipt(receipt, privA);
        const trusted = { [receipt.worker]: [keysA.publicKeyPem] };
        const verified = verifyReceipt(signed, trusted);
        assertReceiptsEqualFieldByField(verified, receipt);

        // Mutate one byte of decoded payload bytes.
        const payloadBytes = Buffer.from(signed.payload, "base64");
        const payloadIdx = bytePick % payloadBytes.length;
        const mutatedPayloadBytes = Buffer.from(payloadBytes);
        mutatedPayloadBytes[payloadIdx] ^= xorMask;
        assert.throws(() =>
          verifyReceipt(
            { ...signed, payload: mutatedPayloadBytes.toString("base64") },
            trusted,
          ),
        );

        // Mutate one byte of raw signature bytes.
        const sigBytes = Buffer.from(signed.signature, "base64");
        const sigIdx = bytePick % sigBytes.length;
        const mutatedSigBytes = Buffer.from(sigBytes);
        mutatedSigBytes[sigIdx] ^= xorMask;
        assert.throws(() =>
          verifyReceipt(
            { ...signed, signature: mutatedSigBytes.toString("base64") },
            trusted,
          ),
        );

        // Mutate one character of keyId.
        const keyIdx = bytePick % signed.keyId.length;
        const replacement = signed.keyId[keyIdx] === "0" ? "1" : "0";
        const mutatedKeyId =
          signed.keyId.slice(0, keyIdx) + replacement + signed.keyId.slice(keyIdx + 1);
        assert.throws(() =>
          verifyReceipt({ ...signed, keyId: mutatedKeyId }, trusted),
        );

        // Untrusted key (different Ed25519 keypair).
        assert.throws(() =>
          verifyReceipt(signed, { [receipt.worker]: [keysB.publicKeyPem] }),
        );

        // Key trusted only for a different worker name.
        assert.throws(() =>
          verifyReceipt(signed, { [`${receipt.worker}-other`]: [keysA.publicKeyPem] }),
        );
      },
    ),
    { numRuns: 80 },
  );
});

test("verifyReceipt rejects invalid signature BEFORE parsing JSON payload", () => {
  const keys = generateKeyPair();
  const notJsonBytes = Buffer.from("{{{not valid json at all", "utf8");
  const badSig = Buffer.alloc(64, 7);
  assert.throws(
    () =>
      verifyReceipt(
        {
          payload: notJsonBytes.toString("base64"),
          keyId: keys.keyId,
          signature: badSig.toString("base64"),
        },
        { "worker-1": [keys.publicKeyPem] },
      ),
    /signature verification failed/i,
  );

  // Even if signed with the trusted key, non-JSON payload is rejected after signature check.
  const validSigOverGarbage = cryptoSign(null, notJsonBytes, createPrivateKey(keys.privateKeyPem));
  assert.throws(
    () =>
      verifyReceipt(
        {
          payload: notJsonBytes.toString("base64"),
          keyId: keys.keyId,
          signature: validSigOverGarbage.toString("base64"),
        },
        { "worker-1": [keys.publicKeyPem] },
      ),
    /not valid UTF-8 JSON/i,
  );
});

test("verifyReceipt enforces strict shape and non-empty passed evidence rejection", () => {
  const keys = generateKeyPair();
  const base = {
    version: 1,
    worker: "worker-1",
    repository: "example/repo",
    commit: "a".repeat(40),
    tree: "b".repeat(40),
    checkIdentity: "c".repeat(64),
    checkSources: { "./scripts/check": "d".repeat(64) },
    outcome: "passed",
    stages: [{ command: "./scripts/check", exitCode: 0, ms: 12 }],
    evidence: "should not be non-empty",
    log: { sha256: "e".repeat(64), bytes: 10 },
    attempt: 1,
    startedAt: 1000,
    finishedAt: 1012,
  };
  const payloadBytes = Buffer.from(canonicalJson(base), "utf8");
  const sig = cryptoSign(null, payloadBytes, createPrivateKey(keys.privateKeyPem));
  assert.throws(
    () =>
      verifyReceipt(
        {
          payload: payloadBytes.toString("base64"),
          keyId: computeKeyId(createPublicKey(keys.publicKeyPem)),
          signature: sig.toString("base64"),
        },
        { "worker-1": [keys.publicKeyPem] },
      ),
    /evidence must be empty/i,
  );

  // Unknown extra field is rejected even if validly signed.
  const withExtra = { ...base, evidence: "", extra: true };
  const extraBytes = Buffer.from(canonicalJson(withExtra), "utf8");
  const extraSig = cryptoSign(null, extraBytes, createPrivateKey(keys.privateKeyPem));
  assert.throws(
    () =>
      verifyReceipt(
        {
          payload: extraBytes.toString("base64"),
          keyId: keys.keyId,
          signature: extraSig.toString("base64"),
        },
        { "worker-1": [keys.publicKeyPem] },
      ),
    /unexpected field/i,
  );
});

test("buildEvidence returns empty string for passed and bounds log tail to ~4000 chars", () => {
  assert.strictEqual(buildEvidence({ outcome: "passed", logTail: "some output" }), "");
  const bigLog = "x".repeat(6000) + "FINAL_ERROR_MARKER";
  const ev = buildEvidence({
    outcome: "failed",
    command: "./scripts/check",
    exitCode: 2,
    cause: "dependencies",
    logTail: bigLog,
  });
  assert.match(ev, /Command \.\/scripts\/check failed \(exit code 2\)/);
  assert.match(ev, /Reported cause: dependencies/);
  assert.ok(ev.includes("FINAL_ERROR_MARKER"));
  assert.ok(ev.length < 4300);
});
