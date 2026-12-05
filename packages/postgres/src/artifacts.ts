import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative } from "node:path";
import { Client } from "pg";
import { parseChatId } from "@dispatch/remote";
import { chatStoreId, pgClientConfig, type PostgresConnectionOptions } from "./database.js";
import { migrate } from "./migrations.js";

export type PostgresArtifactMetadata = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  createdAt: string;
};

const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const sanitizeName = (name: string) =>
  basename(name.replaceAll("\\", "/")).replace(/[\x00-\x1f\x7f-\x9f]/g, "_").replace(/^\.+/, "_") || "attachment";

async function withClient<T>(options: PostgresConnectionOptions, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(pgClientConfig(options));
  await client.connect();
  try { return await fn(client); }
  finally { await client.end().catch(() => {}); }
}

/** Persist an immutable artifact in PostgreSQL, verifying digest and byte size. */
export async function putPostgresArtifact(
  options: PostgresConnectionOptions,
  storeId: string,
  conversationId: number,
  artifact: PostgresArtifactMetadata,
  bytes: Uint8Array,
): Promise<void> {
  if (bytes.byteLength !== artifact.size) throw new Error("Artifact byte size mismatch.");
  if (digest(bytes) !== artifact.sha256) throw new Error("Artifact SHA-256 digest mismatch.");
  await withClient(options, async client => {
    await migrate(client);
    await client.query(
      `INSERT INTO dispatch_pi.artifacts (store_id, conversation_id, id, name, mime_type, size, sha256, created_at, bytes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (store_id, conversation_id, id) DO NOTHING`,
      [storeId, conversationId, artifact.id, artifact.name, artifact.mimeType, artifact.size, artifact.sha256, artifact.createdAt, Buffer.from(bytes)],
    );
  });
}

/** Read an artifact's raw bytes from PostgreSQL and verify its stored digest. */
export async function getPostgresArtifact(
  options: PostgresConnectionOptions,
  storeId: string,
  conversationId: number,
  artifactId: string,
): Promise<{ artifact: PostgresArtifactMetadata; bytes: Uint8Array } | undefined> {
  return withClient(options, async client => {
    const { rows } = await client.query<{
      id: string; name: string; mime_type: string; size: number; sha256: string; created_at: string; bytes: Buffer;
    }>(
      `SELECT id, name, mime_type, size, sha256, created_at, bytes
       FROM dispatch_pi.artifacts
       WHERE store_id = $1 AND conversation_id = $2 AND id = $3`,
      [storeId, conversationId, artifactId],
    );
    const row = rows[0];
    if (!row) return undefined;
    const bytes = new Uint8Array(row.bytes);
    if (bytes.byteLength !== row.size || digest(bytes) !== row.sha256) {
      throw new Error("Stored PostgreSQL artifact failed integrity verification.");
    }
    return {
      artifact: { id: row.id, name: row.name, mimeType: row.mime_type, size: row.size, sha256: row.sha256, createdAt: row.created_at },
      bytes,
    };
  });
}

/** Create a Runner-compatible ArtifactBackend factory storing published artifacts in PostgreSQL. */
export function createPostgresArtifactBackend(options: PostgresConnectionOptions & { prefix: string }) {
  return (agent: { id: string }, chat?: string) => {
    const base = `${options.prefix}:${agent.id}`;
    const storeId = chat ? chatStoreId(base, parseChatId(chat, agent.id).number) : base;
    return {
      async local(path: string, _conversation: number, workspace?: string) {
        if (!workspace || !isAbsolute(path)) throw new Error("Use an authorized file inside this conversation's workspace.");
        const resolved = await realpath(path);
        const root = await realpath(workspace);
        const within = relative(root, resolved);
        if (isAbsolute(within) || within === ".." || within.startsWith("../")) {
          throw new Error("Use an authorized file inside this conversation's workspace.");
        }
        const file = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
            throw new Error("Publish an owned regular file, not a link or device.");
          }
        } catch (error) { await file.close(); throw error; }
        return { chunks: file.createReadStream(), name: basename(path) };
      },
      async freeze(
        conversation: number,
        source: { chunks: AsyncIterable<Uint8Array>; size?: number; sha256?: string },
        name: string,
        mimeType: string,
      ): Promise<PostgresArtifactMetadata> {
        const chunks: Buffer[] = [];
        for await (const chunk of source.chunks) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        const sha256 = digest(bytes);
        if ((source.size !== undefined && bytes.byteLength !== source.size) || (source.sha256 !== undefined && sha256 !== source.sha256)) {
          throw new Error("Artifact transfer failed its size/checksum verification; nothing was published.");
        }
        const cleanName = sanitizeName(name);
        if (!/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)) throw new Error("Use a MIME type without parameters.");
        const id = digest(`${sha256}\0${cleanName}\0${mimeType}`);
        const artifact: PostgresArtifactMetadata = {
          id, name: cleanName, mimeType, size: bytes.byteLength, sha256, createdAt: new Date().toISOString(),
        };
        await putPostgresArtifact(options, storeId, conversation, artifact, bytes);
        return artifact;
      },
      async read(conversation: number, artifact: { id: string; size: number; sha256: string }): Promise<Uint8Array> {
        const found = await getPostgresArtifact(options, storeId, conversation, artifact.id);
        if (!found) throw new Error("Artifact is missing from PostgreSQL storage.");
        if (found.bytes.byteLength !== artifact.size || found.artifact.sha256 !== artifact.sha256) {
          throw new Error("Artifact failed integrity check.");
        }
        return found.bytes;
      },
    };
  };
}
