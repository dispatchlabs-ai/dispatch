import { readFile } from "node:fs/promises";
import { pgClientConfig } from "@dispatch/postgres";
import pg from "pg";

/**
 * Resolve the coordinator's PostgreSQL connection URL from DATABASE_URL or
 * AWS Secrets Manager DATABASE_SECRET_JSON using identical precedence for both
 * the coordinator process and its health probe.
 */
export function coordinatorDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL?.trim();
  if (url) return url;
  if (!env.DATABASE_SECRET_JSON) {
    throw new Error("Provide DATABASE_URL or DATABASE_SECRET_JSON.");
  }
  const secret = JSON.parse(env.DATABASE_SECRET_JSON) as {
    host?: string;
    port?: number | string;
    username?: string;
    password?: string;
    dbname?: string;
  };
  const host = secret.host ?? env.DATABASE_HOST?.trim();
  if (!host || typeof secret.password !== "string" || !secret.password) {
    throw new Error("Missing database host or password.");
  }
  const user = encodeURIComponent(secret.username ?? "dispatch_admin");
  const pass = encodeURIComponent(secret.password);
  const db = env.DATABASE_NAME ?? secret.dbname ?? "dispatch_runtime";
  return `postgresql://${user}:${pass}@${host}:${secret.port ?? 5432}/${encodeURIComponent(db)}`;
}

/**
 * Idempotently create the target database when sharing an RDS PostgreSQL instance
 * across multiple Dispatch coordinators (opt-in via ENSURE_DATABASE=true).
 */
export async function ensureCoordinatorDatabase(
  databaseUrl: string,
  { caFile }: { caFile?: string } = {},
): Promise<boolean> {
  const parsedUrl = new URL(databaseUrl);
  const targetDb = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ""));
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(targetDb)) {
    throw new Error(`Invalid DATABASE_NAME for ENSURE_DATABASE: ${targetDb}`);
  }
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = "/postgres";
  const ca = caFile ? await readFile(caFile, "utf8") : undefined;
  const adminClient = new pg.Client(
    pgClientConfig({ connectionString: adminUrl.toString(), ca }),
  );
  await adminClient.connect();
  try {
    const existing = await adminClient.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [targetDb],
    );
    if (existing.rowCount === 0) {
      await adminClient.query(`CREATE DATABASE "${targetDb}"`);
      return true;
    }
    return false;
  } finally {
    await adminClient.end();
  }
}

export interface CoordinatorHealthOptions {
  env?: NodeJS.ProcessEnv;
  applicationName?: string;
}

/**
 * Verify local coordinator HTTP liveness and authenticate a fresh PostgreSQL
 * login using this task's launch credentials so ECS detects rotated passwords.
 * Throws only sanitized error messages without leaking connection strings or driver errors.
 */
export async function checkCoordinatorHealth({
  env = process.env,
  applicationName = "dispatch-coordinator-health",
}: CoordinatorHealthOptions = {}): Promise<void> {
  const port = Number(env.HEALTH_PORT ?? "8080");
  let client: pg.Client | undefined;
  let failure = "Coordinator HTTP health check failed.";
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error();

    failure = "Coordinator database login check failed.";
    const ca = env.DATABASE_CA_FILE ? await readFile(env.DATABASE_CA_FILE, "utf8") : undefined;
    client = new pg.Client({
      ...pgClientConfig({ connectionString: coordinatorDatabaseUrl(env), ca }),
      application_name: applicationName,
      connectionTimeoutMillis: 2500,
      query_timeout: 1000,
    });
    let clientErrored = false;
    client.on("error", () => {
      clientErrored = true;
    });
    await client.connect();
    await client.query("SELECT 1");
    if (clientErrored) throw new Error();
  } catch {
    throw new Error(failure);
  } finally {
    await client?.end().catch(() => {});
  }
}
