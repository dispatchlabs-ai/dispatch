import { chatNumber, parseChatId } from "@dispatch/remote";
import { chatStoreId, type PostgresConnectionOptions } from "./database.js";
import { PostgresStorage } from "./storage.js";

export { chatNumber, parseChatId };
export { withPostgresLock } from "./lock.js";

export { PostgresStorage, RemoteStorageConflict, type PostgresStoreSnapshot } from "./storage.js";
export { chatStoreId, parseChatStoreId, pgClientConfig, PostgresReadPool, type PostgresConnectionOptions, type PostgresStorageOptions } from "./database.js";
export { PostgresStorageService } from "./service.js";
export { createPostgresArtifactBackend, getPostgresArtifact, putPostgresArtifact, type PostgresArtifactMetadata } from "./artifacts.js";

/** Create a Runner-compatible StorageFactory mapping each agent and per-chat store into PostgreSQL. */
export function createPostgresStorageFactory(options: PostgresConnectionOptions & { prefix: string }) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(options.prefix)) {
    throw new Error("PostgreSQL store prefix must start with a lowercase letter and use only lowercase letters, digits or hyphens.");
  }
  return (agent: { id: string }, chat?: string) => {
    const base = `${options.prefix}:${agent.id}`;
    const storeId = chat ? chatStoreId(base, parseChatId(chat, agent.id).number) : base;
    return PostgresStorage.open({ connectionString: options.connectionString, ...(options.ca !== undefined ? { ca: options.ca } : {}), storeId });
  };
}
