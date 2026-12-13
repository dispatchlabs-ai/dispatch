import type { Pool, PoolClient } from "pg";

/**
 * Serialize consumers of one external key across coordinator processes.
 * With a transaction, commit only on success. Without one, individual writes
 * survive an interrupted external call. Never return a locked session to a pool.
 */
export async function withPostgresLock<T>(
  pool: Pool, key: string, run: (db: PoolClient) => Promise<T>, { transaction = true } = {},
): Promise<T> {
  if (!key) throw new Error("A lock key is required.");
  const db = await pool.connect();
  let discard = false;
  try {
    if (transaction) {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      const result = await run(db);
      await db.query("COMMIT");
      return result;
    }
    discard = true;
    await db.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
    try { return await run(db); }
    finally {
      const result = await db.query("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released", [key]);
      discard = !result.rows[0]?.released;
    }
  } catch (error) {
    if (transaction) await db.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    db.release(discard);
  }
}
