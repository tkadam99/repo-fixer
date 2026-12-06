type Group = "experiments" | "smoke_validation" | "issue_runs" | "dashboard_runs";
type Experiment = { label: string; group: Group; note?: string; retryOf?: string };

export const experiments: Readonly<Record<string, Experiment>> = Object.freeze({
  "baseline-v1": { label: "v1 baseline", group: "experiments" },
  "exp-warn": { label: "v1 + round warning", group: "experiments" },
  "exp-v2": { label: "v2 prompt", group: "experiments" },
  "exp-runtests": { label: "v3 + run_tests", group: "experiments" },
  "exp-retrieval": { label: "v3 + run_tests + retrieve_code", group: "experiments" },
  "exp-retrieval-prompt": { label: "v4 + run_tests + retrieve_code", group: "experiments" },
  "exp-mcp": { label: "v3 + run_tests via MCP, 12 rounds", group: "experiments" },
  "exp-mcp-retry": {
    label: "MCP retry",
    group: "experiments",
    retryOf: "exp-mcp",
    note: "retry of the py-001 grader infrastructure error",
  },
  "exp-r20": {
    label: "v3 + run_tests, 20 rounds (py-002 only)",
    group: "experiments",
    note: "single task; README's 9/9 is inferred, not a measured batch",
  },
  "heldout-final": { label: "Held-out final (v3, run_tests, 20 rounds)", group: "experiments" },
  "harness-proof": { label: "Harness proof", group: "smoke_validation" },
  "live-smoke": { label: "Live smoke", group: "smoke_validation" },
  "smoke-direct": { label: "Direct smoke", group: "smoke_validation" },
  "smoke-mcp": { label: "MCP smoke", group: "smoke_validation" },
  "fix-issue": { label: "Issue-to-PR demo", group: "issue_runs" },
  safety: { label: "Live adversarial check", group: "issue_runs" },
  dashboard: { label: "Dashboard runs", group: "dashboard_runs" },
});

export const comparisonNamespaces = Object.keys(experiments).filter(
  (key) => experiments[key].group === "experiments" && !experiments[key].retryOf,
);

export function experiment(namespace: string | null) {
  if (namespace !== null && Object.hasOwn(experiments, namespace))
    return experiments[namespace];
  return { label: namespace ?? "(no namespace)", group: "other" as const };
}
