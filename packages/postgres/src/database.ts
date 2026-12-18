import { createHash } from "node:crypto";
import { Client, Pool, types, type PoolClient } from "pg";
import { chatNumber } from "@dispatch/remote";
import { verifiedPostgresConfig } from "./tls.js";
import { migrate } from "./migrations.js";

export type PostgresConnectionOptions = {
  connectionString: string;
  /** Explicit verified TLS trust; omission preserves legacy local configurations. */
  ca?: string;
  /** Share one provider across clients for the same password-free URL and trusted CA. */
  password?: PostgresPassword;
};
export type PostgresStorageOptions = PostgresConnectionOptions & {
  storeId: string;
};

export function chatStoreId(baseStoreId: string, chat: string): string {
  if (!chatNumber(chat)) throw new Error(`Invalid chat number: ${chat}`);
  return `${baseStoreId}:chat:${chat}`;
}

export function parseChatStoreId(storeId: string): { base: string; chat?: string } {
  const match = /^(.+):chat:([1-9][0-9]{0,15})$/.exec(storeId);
  return match ? { base: match[1], chat: match[2] } : { base: storeId };
}

/** Lazy, single-flight password cache. An authentication rejection retires only its generation. */
export class PostgresPassword {
  #cached?: { value: string; expires: number };
  #loading?: Promise<string>;
  #generation = 0;

  constructor(private readonly load: () => Promise<string>) {}

  readonly get = async (): Promise<string> => {
    if (this.#cached && Date.now() < this.#cached.expires) return this.#cached.value;
    return this.#loading ??= this.#refresh().finally(() => { this.#loading = undefined; });
  };

  async #refresh(): Promise<string> {
    try {
      const value = await this.load();
      if (!value) throw new Error("Empty password.");
      this.#cached = { value, expires: Date.now() + 15 * 60_000 };
      return value;
    } catch {
      throw new Error("Unable to retrieve the current PostgreSQL password.");
    }
  }

  async connect<T>(open: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const generation = this.#generation;
      try {
        return await open();
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "28P01") throw error;
        if (this.#generation === generation) {
          this.#generation++;
          this.#cached = undefined;
        }
        if (attempt) throw error;
      }
    }
  }
}

function connectionConfig({ connectionString, ca, password }: PostgresConnectionOptions) {
  if (!password) return ca === undefined ? { connectionString } : verifiedPostgresConfig(connectionString, ca);
  if (!ca) throw new Error("A dynamic PostgreSQL password requires verified TLS.");
  const { ssl } = verifiedPostgresConfig(connectionString, ca);
  // pg parses connectionString last, which would overwrite the password callback.
  const url = new URL(connectionString);
  if (url.password) throw new Error("Omit the URL password when using a password provider.");
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 5432),
    user: decodeURIComponent(url.username), database: decodeURIComponent(url.pathname.slice(1)),
    ssl, password: password.get,
  };
}

export function pgClientConfig(options: PostgresConnectionOptions) {
  return {
    ...connectionConfig(options),
    application_name: "dispatch-pi-storage",
    connectionTimeoutMillis: 60_000,
    keepAlive: true,
    // Scope decoding to this client; never mutate pg's process-global parsers.
    types: {
      getTypeParser(oid: number, format?: "text" | "binary") {
        if (oid === 20 && format !== "binary") return (value: string) => {
          const number = Number(value);
          if (!Number.isSafeInteger(number)) {
            throw new Error("PostgreSQL integer exceeds Pi's numeric storage range");
          }
          return number;
        };
        return types.getTypeParser(oid, format);
      },
    },
  };
}

// On a broken socket pg rejects pending queries AND emits a client error.
// The pool listens only while idle. Install once per connection so a checked-out
// client can reject normally, including when a write's outcome is unknown.
// pg marks that connection unusable. An owned store also records the failure.
function handleDisconnect(client: Client | PoolClient) {
  client.on("error", () => {});
}

export async function connectPostgres(options: PostgresConnectionOptions): Promise<Client> {
  const config = pgClientConfig(options);
  const open = async () => {
    const client = new Client(config);
    handleDisconnect(client);
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  };
  return options.password ? options.password.connect(open) : open();
}

/** Only acquiring a client can retry. SQL and live sessions are never replayed. */
export class PostgresPool {
  private readonly pool: Pool;
  constructor(private readonly options: PostgresConnectionOptions, max = 10, idleTimeoutMillis = 10_000) {
    this.pool = new Pool({ ...pgClientConfig(options), max, idleTimeoutMillis });
    this.pool.on("connect", handleDisconnect);
    this.pool.on("error", () => {});
  }
  connect(): Promise<PoolClient> {
    const open = () => this.pool.connect();
    return this.options.password ? this.options.password.connect(open) : open();
  }
  async query(text: string, values?: unknown[]) {
    const client = await this.connect();
    let failed = false;
    try { return await client.query(text, values); }
    catch (error) { failed = true; throw error; }
    finally { client.release(failed); }
  }
  end(): Promise<void> { return this.pool.end(); }
}

/** Shared read-only connection pool for Central snapshots and cross-store queries. Never used for writers. */
export class PostgresReadPool {
  private readonly pool: PostgresPool;
  constructor(options: PostgresConnectionOptions, max = 10) {
    this.pool = new PostgresPool(options, max, 30_000);
  }
  async withReadSnapshot<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let failed = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await fn(client);
      await client.query("ROLLBACK");
      return result;
    } catch (error) {
      failed = true;
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release(failed);
    }
  }
  close(): Promise<void> { return this.pool.end(); }
}
export type PostgresValue = null | number | string;
export interface PostgresExecutor {
  run(sql: string, ...params: PostgresValue[]): Promise<void>;
  get<T extends object>(sql: string, ...params: PostgresValue[]): Promise<T | undefined>;
  all<T extends object>(sql: string, ...params: PostgresValue[]): Promise<T[]>;
}

/** One SQL execution scope. $1 is always the store; ? placeholders start at $2. */
class Executor implements PostgresExecutor {
  constructor(private client: Client, private storeId: string, private assertActive: () => void) {}

  async all<T extends object>(sql: string, ...params: PostgresValue[]): Promise<T[]> {
    this.assertActive();
    let index = 1;
    // Only repository-owned SQL uses this helper; no quoted question marks or JSON operators.
    const query = sql.replace(/\?/g, () => `$${++index}`);
    if (index !== params.length + 1) throw new Error("Invalid PostgreSQL parameter count");
    const result = await this.client.query(query, [this.storeId, ...params]);
    return result.rows as T[];
  }
  async get<T extends object>(sql: string, ...params: PostgresValue[]): Promise<T | undefined> {
    return (await this.all<T>(sql, ...params))[0];
  }
  async run(sql: string, ...params: PostgresValue[]): Promise<void> {
    await this.all(sql, ...params);
  }
}

/**
 * One owned connection: all queries/transactions run in admission order. Never reconnect.
 * The advisory lock prevents duplicate storage owners, not external-effect fencing or safe takeover.
 */
export class PostgresDatabase implements PostgresExecutor {
  private tail: Promise<unknown> = Promise.resolve();
  private closing?: Promise<void>;
  private failure?: Error;
  private readonly executor: Executor;

  private constructor(private client: Client, private storeId: string, readonly readOnly = false) {
    this.executor = new Executor(client, storeId, () => this.assertHealthy());
    client.on("error", error => { this.failure ??= new Error("PostgreSQL storage connection lost; reopen only after stopping the old executor", { cause: error }); });
    client.on("end", () => { this.failure ??= new Error("PostgreSQL storage connection ended"); });
  }

  get healthy(): boolean { return !this.failure && !this.closing; }

  static open(options: PostgresStorageOptions): Promise<PostgresDatabase> {
    return PostgresDatabase.connect(options, false);
  }

  /** One fixed read-only snapshot; never acquires executor ownership or initializes storage. */
  static openReadSnapshot(options: PostgresStorageOptions): Promise<PostgresDatabase> {
    return PostgresDatabase.connect(options, true);
  }

  private static async connect(options: PostgresStorageOptions, readOnly: boolean): Promise<PostgresDatabase> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(options.storeId)) {
      throw new Error("PostgreSQL store ID must be 1–200 ASCII letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit");
    }
    const client = await connectPostgres(options);
    const database = new PostgresDatabase(client, options.storeId, readOnly);
    try {
      if (readOnly) await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      if (readOnly) {
        const { rows: [schema] } = await client.query("SELECT version FROM dispatch_pi.schema_version WHERE singleton=1");
        if (schema?.version !== 1 && schema?.version !== 2 && schema?.version !== 3) throw new Error("PostgreSQL history schema is unavailable or unsupported.");
        const { rows: [metadata] } = await client.query("SELECT 1 FROM dispatch_pi.durable_metadata WHERE store_id=$1", [options.storeId]);
        if (!metadata) throw new Error("PostgreSQL history store is unavailable.");
        database.assertHealthy();
        return database;
      }
      // Fixed 64-bit digest; collisions conservatively reject an unrelated store, never share it.
      const key = createHash("sha256").update(`dispatch-pi-store:${options.storeId}`).digest().readBigInt64BE().toString();
      const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [key]);
      if (!lock.rows[0]?.acquired) throw new Error("This PostgreSQL Pi store already has an owner");
      await migrate(client);
      await client.query(
        "INSERT INTO dispatch_pi.durable_metadata (store_id, next_id, next_seq) VALUES ($1, 2, 1) ON CONFLICT (store_id) DO NOTHING",
        [options.storeId],
      );
      database.assertHealthy();
      return database;
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  }

  private assertHealthy() {
    if (this.failure) throw this.failure;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("PostgreSQL storage is closing"));
    const result = this.tail.then(() => { this.assertHealthy(); return operation(); });
    this.tail = result.catch(() => {});
    return result;
  }

  run(sql: string, ...params: PostgresValue[]): Promise<void> {
    if (this.readOnly) return Promise.reject(new Error("PostgreSQL history snapshot is read-only."));
    return this.enqueue(() => this.executor.run(sql, ...params));
  }
  get<T extends object>(sql: string, ...params: PostgresValue[]): Promise<T | undefined> {
    return this.enqueue(() => this.executor.get<T>(sql, ...params));
  }
  all<T extends object>(sql: string, ...params: PostgresValue[]): Promise<T[]> {
    return this.enqueue(() => this.executor.all<T>(sql, ...params));
  }

  transaction<T>(callback: (transaction: PostgresExecutor) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      // Reads that normally need a transaction already share this callback-scoped snapshot.
      if (this.readOnly) return callback(this.executor);
      await this.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      let active = true;
      const transaction = new Executor(this.client, this.storeId, () => {
        this.assertHealthy();
        if (!active) throw new Error("PostgreSQL transaction is no longer active");
      });
      let result: T;
      try {
        result = await callback(transaction);
      } catch (error) {
        active = false;
        try {
          await this.client.query("ROLLBACK");
          this.assertHealthy();
        } catch (rollbackError) {
          this.failure = new AggregateError([error, rollbackError], "PostgreSQL rollback failed; storage is unusable");
          throw this.failure;
        }
        // Propagate the original failure only after confirmed rollback; Pi fails the Session.
        throw error;
      }
      active = false;
      try {
        const committed = await this.client.query("COMMIT");
        if (committed.command !== "COMMIT") throw new Error("PostgreSQL did not confirm COMMIT");
        this.assertHealthy();
      } catch (error) {
        // Never retry here: COMMIT may already have taken effect.
        this.failure = new Error("PostgreSQL COMMIT outcome is uncertain; storage must be reopened", { cause: error });
        throw this.failure;
      }
      return result;
    });
  }

  close(): Promise<void> {
    // Closing rolls back a read snapshot, or releases the writer's advisory lock,
    // only after admitted database work settles.
    this.closing ??= this.tail.then(() => this.client.end());
    return this.closing;
  }
}
