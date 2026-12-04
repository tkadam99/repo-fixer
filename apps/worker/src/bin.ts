import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runAgentChild } from "./child.js";
import { createQueueStore } from "./store.js";
import { runWorker } from "./worker.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString?.trim()) {
    process.stderr.write("Set DATABASE_URL to start the worker.\n");
    return 2;
  }
  const budget = Number(process.env.WORKER_DAILY_CALL_BUDGET?.trim() || "300");
  if (!Number.isSafeInteger(budget) || budget < 0) {
    process.stderr.write(
      "WORKER_DAILY_CALL_BUDGET must be a non-negative integer.\n",
    );
    return 2;
  }

  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  let databaseLost = false;
  client.on("error", () => {
    databaseLost = true;
    stop();
  });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await client.connect();
    // Own recovery and claims for this database until the session closes.
    const { rows } = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS acquired",
      [1_914_720_435, 1],
    );
    if (!rows[0].acquired) {
      process.stderr.write("A worker is already active for this database.\n");
      return 2;
    }
    await runWorker({
      store: createQueueStore(client),
      budget,
      signal: controller.signal,
      run: (request, signal) => runAgentChild(root, request, signal),
      async wait(signal) {
        try {
          await delay(2_000, undefined, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      },
    });
    if (databaseLost) throw new Error("Worker database connection lost.");
    return 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await client.end();
  }
}

try {
  process.exitCode = await main();
} catch {
  process.stderr.write("Worker failed. Check Postgres and the queue setup.\n");
  process.exitCode = 2;
}
