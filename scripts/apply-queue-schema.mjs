import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";

async function applySchema() {
  if (!process.env.QUEUE_ROLE_PASSWORD) {
    process.stderr.write("Set QUEUE_ROLE_PASSWORD before running db:queue.\n");
    return 2;
  }
  const sql = openSync(new URL("../db/queue.sql", import.meta.url), "r");
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(
        "docker",
        [
          "exec",
          "-i",
          "-e",
          "QUEUE_ROLE_PASSWORD",
          "repo-fixer-db",
          "sh",
          "-c",
          'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v "queue_password=$QUEUE_ROLE_PASSWORD"',
        ],
        { shell: false, stdio: [sql, "ignore", "ignore"] },
      );
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? resolve() : reject(new Error("psql failed")),
      );
    });
    return 0;
  } finally {
    closeSync(sql);
  }
}

try {
  process.exitCode = await applySchema();
} catch {
  process.stderr.write(
    "Could not apply the queue schema. Check Postgres and the dashboard role setup.\n",
  );
  process.exitCode = 1;
}
