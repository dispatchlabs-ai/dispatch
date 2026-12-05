import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface TlsMaterial {
  cert: string;
  key: string;
  ca: string;
}

export type TlsConfig =
  | { certFile: string; keyFile: string; caFile?: string }
  | { selfSignedHosts: string[] };

// Minimal ASN.1 DER helpers for generating an ephemeral ECDSA P-256 self-signed X.509 v3 certificate
// with SANs in pure Node.js (zero external binaries required inside minimal containers).
function derLen(length: number): Buffer {
  if (length < 128) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTag = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
const derSeq = (...items: Buffer[]) => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTag(0x31, Buffer.concat(items));
const derInt = (bytes: Buffer) => {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) start++;
  const slice = bytes.subarray(start);
  return derTag(0x02, (slice[0]! & 0x80) ? Buffer.concat([Buffer.from([0]), slice]) : slice);
};
const derBitString = (bytes: Buffer) => derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
const derOctet = (bytes: Buffer) => derTag(0x04, bytes);
const derUtf8 = (value: string) => derTag(0x0c, Buffer.from(value, "utf8"));
const derOid = (oid: string) => {
  const parts = oid.split(".").map(Number);
  const out = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let n = parts[i]!;
    const enc = [n & 0x7f];
    while (n >= 0x80) {
      n >>= 7;
      enc.unshift(0x80 | (n & 0x7f));
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
};
const derUtcTime = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  const text = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(text, "ascii"));
};
const derExplicit = (num: number, inner: Buffer) => derTag(0xa0 | num, inner);

function encodeSan(hosts: string[]): Buffer {
  const entries = hosts.map(host => {
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      return derTag(0x87, Buffer.from(ipv4.slice(1).map(Number)));
    }
    return derTag(0x82, Buffer.from(host, "ascii"));
  });
  return derSeq(
    derOid("2.5.29.17"), // subjectAltName
    derOctet(derSeq(...entries)),
  );
}

/** Generate an ephemeral ECDSA P-256 self-signed certificate pinned by the Coordinator and passed as CA to workers. */
export function generateEphemeralTls(hosts: string[]): TlsMaterial {
  const sanHosts = [...new Set([...hosts, "127.0.0.1", "localhost"])];
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const cn = sanHosts[0] ?? "dispatch-coordinator";
  const name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn))));
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

  const basicConstraints = derSeq(
    derOid("2.5.29.19"),
    derTag(0x01, Buffer.from([0xff])), // critical: true
    derOctet(derSeq(derTag(0x01, Buffer.from([0xff])))), // cA: true (allows pinning cert directly as CA)
  );
  const extensions = derExplicit(3, derSeq(basicConstraints, encodeSan(sanHosts)));

  const tbs = derSeq(
    derExplicit(0, derInt(Buffer.from([2]))), // v3
    derInt(serial),
    sigAlg,
    name,
    derSeq(derUtcTime(now), derUtcTime(later)),
    name,
    spki,
    extensions,
  );

  const signature = createSign("sha256").update(tbs).sign(privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature));
  const b64 = certDer.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  const cert = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { cert, key, ca: cert };
}

export async function resolveTlsMaterial(config: TlsConfig): Promise<TlsMaterial> {
  if ("selfSignedHosts" in config) {
    return generateEphemeralTls(config.selfSignedHosts);
  }
  const [cert, key] = await Promise.all([
    readFile(config.certFile, "utf8"),
    readFile(config.keyFile, "utf8"),
  ]);
  const ca = config.caFile ? await readFile(config.caFile, "utf8") : cert;
  return { cert, key, ca };
}
