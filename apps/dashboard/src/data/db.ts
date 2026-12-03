import "server-only";
import pg from "pg";
import type { PoolClient } from "pg";

let pool: pg.Pool | undefined;

export async function readOnly<T>(read: (client: PoolClient) => Promise<T>) {
  const connectionString = process.env.DASHBOARD_DATABASE_URL;
  if (!connectionString?.trim()) throw new Error("Dashboard database unavailable.");
  try {
    if (!pool) {
      const url = new URL(connectionString);
      if (!["postgres:", "postgresql:"].includes(url.protocol) ||
          !url.username || !url.password || !url.hostname || url.pathname.length < 2) {
        throw new Error("Incomplete dashboard database URL.");
      }
      pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 3_000 });
      pool.on("error", () => {});
    }
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      await client.query("SET TRANSACTION READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const { rows } = await client.query<{ can_write: boolean }>(
        `SELECT has_table_privilege(current_user, 'runs', 'INSERT') OR
          has_table_privilege(current_user, 'runs', 'UPDATE') OR
          has_table_privilege(current_user, 'runs', 'DELETE') AS can_write`,
      );
      const data = await read(client);
      await client.query("COMMIT");
      return { canWrite: rows[0].can_write, data };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  } catch {
    throw new Error("Dashboard database unavailable.");
  }
}

export async function closeDashboardPool() {
  await pool?.end();
  pool = undefined;
}
