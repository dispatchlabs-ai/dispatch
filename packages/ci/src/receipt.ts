import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync,
  sign as cryptoSign, verify as cryptoVerify, type KeyObject,
} from "node:crypto";

export const SANDBOX_CONTRACT_VERSION = 1;
export const EVIDENCE_LOG_TAIL_CHARS = 4000;

export type Outcome = "passed" | "failed" | "setup" | "timeout" | "infrastructure";
export interface JobContract {
  checks: string[];
  capabilities: { nix: boolean; shareNet: boolean };
  tools: Record<string, string>;
  timeoutMs: number;
  maxLogBytes: number;
  limits?: { cpuQuota?: string; memoryMax?: string };
  sandboxContract: number;
}
export interface StageResult { command: string; exitCode: number | null; ms: number; cause?: string }
export interface ReceiptLog { sha256: string; bytes: number; truncated?: boolean }
export interface Receipt {
  version: 1;
  worker: string;
  repository: string;
  commit: string;
  tree: string;
  checkIdentity: string;
  checkSources: Record<string, string>;
  outcome: Outcome;
  stages: StageResult[];
  evidence: string;
  log: ReceiptLog;
  attempt: number;
  startedAt: number;
  finishedAt: number;
}
export interface SignedReceipt { payload: string; keyId: string; signature: string }
export type TrustedKeys = Record<string, readonly string[]>;
export interface KeyPairPem { keyId: string; publicKeyPem: string; privateKeyPem: string }

const OUTCOMES = new Set<Outcome>(["passed", "failed", "setup", "timeout", "infrastructure"]);
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const RECEIPT_REQ = [
  "version", "worker", "repository", "commit", "tree", "checkIdentity",
  "checkSources", "outcome", "stages", "evidence", "log", "attempt", "startedAt", "finishedAt",
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

function assertKeys(obj: Record<string, unknown>, allowed: readonly string[], required: readonly string[], label: string): void {
  const allow = new Set(allowed);
  for (const k of Object.keys(obj)) if (!allow.has(k)) throw new Error(`${label} contains unexpected field: ${k}`);
  for (const k of required) if (!Object.prototype.hasOwnProperty.call(obj, k)) throw new Error(`${label} missing field: ${k}`);
}

const assert = (cond: boolean, msg: string): void => { if (!cond) throw new Error(msg); };
const cmpCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    assert(Number.isFinite(value), "canonicalJson cannot encode non-finite numbers");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort(cmpCodeUnit);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  throw new Error(`canonicalJson cannot encode value of type ${typeof value}`);
}

export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

export const computeCheckIdentity = (contract: JobContract, checkSources: Record<string, string>): string =>
  sha256Hex(canonicalJson({ contract, checkSources }));

export const computeJobId = (input: { worker: string; repository: string; commit: string; contract: JobContract }): string =>
  sha256Hex(canonicalJson({ version: 1, worker: input.worker, repository: input.repository, commit: input.commit, contract: input.contract }));

export function computeKeyId(publicKey: KeyObject | string | Buffer): string {
  const key = typeof publicKey === "string" || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  assert(key.asymmetricKeyType === "ed25519", `Unsupported key type: ${key.asymmetricKeyType ?? "unknown"}`);
  return sha256Hex(key.export({ type: "spki", format: "der" }));
}

export function generateKeyPair(): KeyPairPem {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    keyId: computeKeyId(publicKey),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function buildEvidence(input: {
  outcome: Outcome; command?: string; exitCode?: number | null; timeoutMs?: number;
  cause?: string; reason?: string; logTail?: string;
}): string {
  if (input.outcome === "passed") return "";
  const lines: string[] = [];
  if (input.outcome === "failed") {
    const code = input.exitCode == null ? "terminated by signal" : `exit code ${input.exitCode}`;
    lines.push(`Command ${input.command ?? "(unknown command)"} failed (${code}).`);
  } else if (input.outcome === "timeout") {
    lines.push(`Command ${input.command ?? "(unknown command)"} timed out after ${input.timeoutMs !== undefined ? `${input.timeoutMs}ms deadline` : "deadline"}.`);
  } else {
    lines.push(input.reason ?? (input.outcome === "setup" ? "Repository check setup is invalid." : "Worker infrastructure error."));
  }
  if (input.cause) lines.push(`Reported cause: ${input.cause}`);
  const tail = (input.logTail ?? "").slice(-EVIDENCE_LOG_TAIL_CHARS);
  return tail.length > 0 ? `${lines.join("\n")}\n\n${tail}` : lines.join("\n");
}

export function validateReceipt(value: unknown): Receipt {
  assert(isRecord(value), "Receipt must be a plain object");
  const v = value as Record<string, unknown>;
  assertKeys(v, RECEIPT_REQ, RECEIPT_REQ, "Receipt");
  assert(v.version === 1, `Unsupported receipt version: ${String(v.version)}`);
  assert(typeof v.worker === "string" && v.worker.trim().length > 0, "Receipt worker must be non-empty");
  assert(typeof v.repository === "string" && REPO_RE.test(v.repository), "Receipt repository must be owner/repo");
  assert(typeof v.commit === "string" && HEX40.test(v.commit), "Receipt commit must be 40-hex");
  assert(typeof v.outcome === "string" && OUTCOMES.has(v.outcome as Outcome), `Invalid outcome: ${String(v.outcome)}`);
  const outcome = v.outcome as Outcome;
  const noStageRan = outcome === "infrastructure" || (outcome === "timeout" && Array.isArray(v.stages) && v.stages.length === 0);
  assert(typeof v.tree === "string" && (HEX40.test(v.tree) || (noStageRan && v.tree === "")), "Receipt tree must be 40-hex");
  assert(typeof v.checkIdentity === "string" && HEX64.test(v.checkIdentity), "Receipt checkIdentity must be 64-hex");
  assert(isRecord(v.checkSources), "Receipt checkSources must be an object");
  const checkSources: Record<string, string> = {};
  for (const [k, d] of Object.entries(v.checkSources as Record<string, unknown>)) {
    assert(k.length > 0 && typeof d === "string" && HEX64.test(d), `Invalid checkSources[${k}]`);
    checkSources[k] = d as string;
  }
  assert(Array.isArray(v.stages), "Receipt stages must be an array");
  const stages: StageResult[] = (v.stages as unknown[]).map((entry, idx) => {
    assert(isRecord(entry), `stages[${idx}] must be an object`);
    const s = entry as Record<string, unknown>;
    assertKeys(s, ["command", "exitCode", "ms", "cause"], ["command", "exitCode", "ms"], `stages[${idx}]`);
    assert(typeof s.command === "string" && s.command.length > 0, `stages[${idx}].command must be non-empty`);
    assert(s.exitCode === null || (typeof s.exitCode === "number" && Number.isInteger(s.exitCode)), `stages[${idx}].exitCode invalid`);
    assert(typeof s.ms === "number" && Number.isFinite(s.ms) && s.ms >= 0, `stages[${idx}].ms invalid`);
    if (s.cause !== undefined) assert(typeof s.cause === "string" && s.cause.trim().length > 0, `stages[${idx}].cause invalid`);
    return {
      command: s.command as string,
      exitCode: s.exitCode as number | null,
      ms: s.ms as number,
      ...(s.cause !== undefined ? { cause: s.cause as string } : {}),
    };
  });
  assert(typeof v.evidence === "string", "Receipt evidence must be a string");
  if (outcome === "passed") assert(v.evidence === "", "Receipt evidence must be empty when outcome is passed");
  assert(isRecord(v.log), "Receipt log must be an object");
  const log = v.log as Record<string, unknown>;
  assertKeys(log, ["sha256", "bytes", "truncated"], ["sha256", "bytes"], "Receipt log");
  assert(typeof log.sha256 === "string" && HEX64.test(log.sha256), "Receipt log.sha256 must be 64-hex");
  assert(typeof log.bytes === "number" && Number.isInteger(log.bytes) && log.bytes >= 0, "Receipt log.bytes invalid");
  if (log.truncated !== undefined) assert(typeof log.truncated === "boolean", "Receipt log.truncated must be boolean");
  assert(typeof v.attempt === "number" && Number.isInteger(v.attempt) && v.attempt >= 1, "Receipt attempt must be >= 1");
  assert(typeof v.startedAt === "number" && Number.isInteger(v.startedAt) && v.startedAt >= 0, "Receipt startedAt invalid");
  assert(typeof v.finishedAt === "number" && Number.isInteger(v.finishedAt) && v.finishedAt >= (v.startedAt as number), "Receipt finishedAt invalid");
  return {
    version: 1, worker: v.worker as string, repository: v.repository as string, commit: v.commit as string,
    tree: v.tree as string, checkIdentity: v.checkIdentity as string, checkSources, outcome, stages,
    evidence: v.evidence as string,
    log: {
      sha256: log.sha256 as string,
      bytes: log.bytes as number,
      ...(log.truncated !== undefined ? { truncated: log.truncated as boolean } : {}),
    },
    attempt: v.attempt as number, startedAt: v.startedAt as number, finishedAt: v.finishedAt as number,
  };
}

function decodeBase64Strict(encoded: string, label: string): Buffer {
  assert(encoded.length > 0 && B64_RE.test(encoded), `${label} is not valid canonical base64`);
  const buf = Buffer.from(encoded, "base64");
  assert(buf.toString("base64") === encoded, `${label} is not canonical base64`);
  return buf;
}

export function signReceipt(receipt: Receipt, privateKey: KeyObject | string | Buffer): SignedReceipt {
  const validated = validateReceipt(receipt);
  const key = typeof privateKey === "string" || Buffer.isBuffer(privateKey) ? createPrivateKey(privateKey) : privateKey;
  assert(key.asymmetricKeyType === "ed25519", `Unsupported private key type: ${key.asymmetricKeyType ?? "unknown"}`);
  const payloadBytes = Buffer.from(canonicalJson(validated), "utf8");
  return {
    payload: payloadBytes.toString("base64"),
    keyId: computeKeyId(createPublicKey(key)),
    signature: cryptoSign(null, payloadBytes, key).toString("base64"),
  };
}

export function verifyReceipt(signed: unknown, trustedKeys: TrustedKeys): Receipt {
  assert(isRecord(signed), "Signed receipt must be a plain object");
  const s = signed as Record<string, unknown>;
  assertKeys(s, ["payload", "keyId", "signature"], ["payload", "keyId", "signature"], "SignedReceipt");
  assert(typeof s.payload === "string" && typeof s.signature === "string", "SignedReceipt payload/signature must be strings");
  assert(typeof s.keyId === "string" && HEX64.test(s.keyId), "SignedReceipt.keyId must be 64-hex");
  assert(isRecord(trustedKeys), "trustedKeys must map worker names to public key PEM arrays");

  const payloadBytes = decodeBase64Strict(s.payload as string, "SignedReceipt.payload");
  const sigBytes = decodeBase64Strict(s.signature as string, "SignedReceipt.signature");
  assert(sigBytes.length === 64, "Ed25519 signature must be 64 bytes");

  // Verify signature over exact payload bytes BEFORE parsing JSON.
  const verifiedWorkers = new Set<string>();
  for (const [workerName, pems] of Object.entries(trustedKeys)) {
    assert(Array.isArray(pems), `trustedKeys[${workerName}] must be an array`);
    for (const pem of pems) {
      assert(typeof pem === "string" && pem.trim().length > 0, `Invalid PEM in trustedKeys[${workerName}]`);
      const pubKey = createPublicKey(pem);
      assert(pubKey.asymmetricKeyType === "ed25519", `Non-Ed25519 key in trustedKeys[${workerName}]`);
      if (computeKeyId(pubKey) === s.keyId && cryptoVerify(null, payloadBytes, pubKey, sigBytes)) {
        verifiedWorkers.add(workerName);
      }
    }
  }
  assert(verifiedWorkers.size > 0, "Receipt signature verification failed");

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes));
  } catch (err) {
    throw new Error(`Verified receipt payload is not valid UTF-8 JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const receipt = validateReceipt(parsed);
  assert(verifiedWorkers.has(receipt.worker), `Signing key ${s.keyId} is not trusted for worker "${receipt.worker}"`);
  return receipt;
}
