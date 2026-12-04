import type { Client } from "pg";
import type { QueueStore, RequestRow } from "./worker.js";

export function createQueueStore(client: Pick<Client, "query">): QueueStore {
  return {
    async recover() {
      await client.query("BEGIN");
      try {
        await client.query(
          `UPDATE run_requests SET status = 'error', error = 'worker restarted', finished_at = now()
           WHERE status = 'claimed'`,
        );
        await client.query(
          `UPDATE runs SET status = 'error', failure_category = 'interrupted', finished_at = now()
           WHERE status = 'running' AND started_at < now() - interval '20 minutes'`,
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
    async claim() {
      const { rows } = await client.query<RequestRow>(
        `UPDATE run_requests SET status = 'claimed', claimed_at = now()
         WHERE id = (SELECT id FROM run_requests WHERE status = 'queued'
                     ORDER BY requested_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING *`,
      );
      return rows[0];
    },
    async taskSplit(id) {
      const { rows } = await client.query<{ split: string }>(
        "SELECT split FROM tasks WHERE id = $1",
        [id],
      );
      return rows[0]?.split;
    },
    async callsInLastDay() {
      // The recorder already excludes cached responses from model_calls.
      const { rows } = await client.query<{ calls: string }>(
        `SELECT COALESCE(sum(GREATEST(model_calls, 0)), 0)::text AS calls
         FROM runs WHERE started_at >= now() - interval '24 hours'`,
      );
      return Number(rows[0].calls);
    },
    async finish(id, result) {
      const { rowCount } = await client.query(
        `UPDATE run_requests SET status = $2, run_id = $3, error = $4, finished_at = now()
         WHERE id = $1 AND status = 'claimed'`,
        [id, result.status, result.runId ?? null, result.error ?? null],
      );
      if (rowCount !== 1)
        throw new Error("Expected a claimed request to update.");
    },
    async markRunInterrupted(runId) {
      await client.query(
        `UPDATE runs SET status = 'error', failure_category = 'interrupted', finished_at = now()
         WHERE id = $1 AND status = 'running'`,
        [runId],
      );
    },
  };
}
