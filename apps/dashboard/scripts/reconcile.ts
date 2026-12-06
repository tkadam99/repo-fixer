import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { closeDashboardPool, readOnly } from "../src/data/db";
import { experimentResults } from "../src/data/runs";

const tolerance = 0.1;
const matches = (actual: number | null, expected: number) =>
  actual !== null && Math.abs(actual - expected) <= tolerance + Number.EPSILON * 100;
const numberText = (value: number | null) => value?.toFixed(2) ?? "missing";

async function reconcile() {
  if (!process.env.DASHBOARD_DATABASE_URL && existsSync(".env.local")) loadEnvFile(".env.local");
  const { data, canWrite } = await experimentResults();
  if (canWrite) console.error("Connected with write privileges. Use the read-only role.");
  const byNamespace = new Map(data.map((row) => [row.namespace, row]));

  function check(ok: boolean, message: string) {
    console.log((ok ? "PASS " : "FAIL ") + message);
    if (!ok) process.exitCode = 1;
  }

  function resolution(namespace: string, resolved: number, tasks: number, first = false) {
    const row = byNamespace.get(namespace);
    const actual = first ? row?.firstResolved : row?.eventuallyResolved;
    const label = first ? "first-attempt resolved" : "eventually resolved";
    check(actual === resolved && row?.taskCount === tasks,
      `${namespace} ${label}: ${actual ?? "missing"}/${row?.taskCount ?? "missing"} (expected ${resolved}/${tasks})`);
  }

  function rounds(namespace: string, expected: number) {
    const actual = byNamespace.get(namespace)?.avgRounds ?? null;
    check(matches(actual, expected), `${namespace} average rounds: ${numberText(actual)} (expected ${expected})`);
  }

  function tokens(namespace: string, expected: number) {
    const row = byNamespace.get(namespace);
    const input = row?.avgTokensIn == null ? null : row.avgTokensIn / 1_000;
    const total = row?.avgTokensTotal == null ? null : row.avgTokensTotal / 1_000;
    check(matches(total, expected),
      `${namespace} average tokens: input ${input?.toFixed(3) ?? "missing"}k, input+output ${total?.toFixed(3) ?? "missing"}k (expected ${expected.toFixed(3)}k input+output)`);
  }

  function count(namespace: string, field: "runCount" | "infrastructureErrors", label: string, expected: number) {
    const actual = byNamespace.get(namespace)?.[field];
    check(actual === expected, `${namespace} ${label}: ${actual ?? "missing"} (expected ${expected})`);
  }

  resolution("baseline-v1", 7, 9);
  rounds("baseline-v1", 8.8);
  tokens("baseline-v1", 13.3);
  resolution("exp-warn", 7, 9);
  resolution("exp-v2", 7, 9);
  rounds("exp-v2", 8.8);
  tokens("exp-v2", 13.6);
  resolution("exp-runtests", 8, 9);
  rounds("exp-runtests", 10.1);
  tokens("exp-runtests", 17.1);
  resolution("exp-retrieval", 8, 9);
  rounds("exp-retrieval", 9.4);
  tokens("exp-retrieval", 17.144);
  resolution("exp-retrieval-prompt", 9, 9);
  rounds("exp-retrieval-prompt", 9.1);
  tokens("exp-retrieval-prompt", 16.532);
  resolution("exp-mcp", 7, 9, true);
  resolution("exp-mcp", 8, 9);
  rounds("exp-mcp", 10.1);
  tokens("exp-mcp", 18.5);
  count("heldout-final", "runCount", "runs", 4);
  resolution("heldout-final", 2, 3, true);
  resolution("heldout-final", 3, 3);
  count("heldout-final", "infrastructureErrors", "infrastructure errors", 1);
  count("exp-r20", "runCount", "runs", 1);
  resolution("exp-r20", 1, 1);

  const expectedCalls = { "exp-retrieval": 1, "exp-retrieval-prompt": 9 };
  const { data: callCounts } = await readOnly(async (client) => {
    const { rows } = await client.query<{ namespace: string; total: number; called: number }>(
      `SELECT r.namespace, count(*)::int AS total,
              (count(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM steps s
                WHERE s.run_id = r.id AND s.tool_calls @> $2::jsonb
              )))::int AS called
       FROM runs r
       WHERE r.namespace = ANY($1::text[]) AND r.status NOT IN ('queued', 'running')
       GROUP BY r.namespace`,
      [Object.keys(expectedCalls), JSON.stringify([{ name: "retrieve_code" }])],
    );
    return new Map(rows.map((row) => [row.namespace, row]));
  });
  for (const [namespace, expected] of Object.entries(expectedCalls)) {
    const row = callCounts.get(namespace);
    check(row?.called === expected && row?.total === 9,
      `${namespace} runs calling retrieve_code: ${row?.called ?? "missing"}/${row?.total ?? "missing"} (expected ${expected}/9)`);
  }
}

try {
  await reconcile();
} catch {
  console.error("FAIL Dashboard database unavailable. Check the dashboard connection and schema.");
  process.exitCode = 1;
} finally {
  await closeDashboardPool().catch(() => {
    console.error("FAIL Could not close the dashboard connection.");
    process.exitCode = 1;
  });
}
