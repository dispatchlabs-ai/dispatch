import { readFile } from "node:fs/promises";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";

export type VerifiedAccount = { handle: string; credentialDigest: string };
type AccountRecord = { handle: string; salt: Buffer; hash: Buffer; credentialDigest: string };

function parseEntry(username: string, entry: { salt?: unknown; hash?: unknown }): AccountRecord {
  if (
    typeof username !== "string" || !username || username.includes(":") ||
    typeof entry.salt !== "string" || !/^[a-f0-9]{32}$/.test(entry.salt) ||
    typeof entry.hash !== "string" || !/^[a-f0-9]{128}$/.test(entry.hash)
  ) throw new Error("Invalid authentication credential file.");
  return {
    handle: username,
    salt: Buffer.from(entry.salt, "hex"),
    hash: Buffer.from(entry.hash, "hex"),
    credentialDigest: createHash("sha256").update(JSON.stringify([username, entry.salt, entry.hash])).digest("hex"),
  };
}

export async function passwordVerifier(path: string | undefined) {
  if (!path || !isAbsolute(path))
    throw new Error("Authentication requires an absolute credential file path.");
  const raw = JSON.parse(await readFile(path, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid authentication credential file.");
  const accounts = new Map<string, AccountRecord>();
  if (raw.users !== undefined) {
    if (!raw.users || typeof raw.users !== "object" || Array.isArray(raw.users))
      throw new Error("Invalid authentication credential file.");
    for (const [username, entry] of Object.entries(raw.users as Record<string, { salt?: unknown; hash?: unknown }>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw new Error("Invalid authentication credential file.");
      accounts.set(username, parseEntry(username, entry));
    }
    if (!accounts.size) throw new Error("Authentication credential file must list at least one user.");
  } else {
    const single = parseEntry(raw.username, raw);
    accounts.set(single.handle, single);
  }
  const dummySalt = randomBytes(16);
  const dummyHash = randomBytes(64);
  const verify = async (username: string, password: string): Promise<VerifiedAccount | null> => {
    const account = accounts.get(username);
    const derived = await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, account ? account.salt : dummySalt, 64,
        (error, key) => error ? reject(error) : resolve(key));
    });
    const matched = timingSafeEqual(derived, account ? account.hash : dummyHash);
    return account && matched ? { handle: account.handle, credentialDigest: account.credentialDigest } : null;
  };
  const aggregateDigest = createHash("sha256")
    .update(JSON.stringify([...accounts.values()].map(a => a.credentialDigest).sort()))
    .digest("hex");
  return Object.assign(verify, {
    username: accounts.size === 1 ? [...accounts.keys()][0] : undefined,
    credentialDigest: aggregateDigest,
    credentialDigestFor: (handle: string) => accounts.get(handle)?.credentialDigest,
  });
}
