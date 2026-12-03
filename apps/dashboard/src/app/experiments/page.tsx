import { comparisonNamespaces, experiments } from "../../config/experiments";
import { experimentResults } from "../../data/runs";
import { parseComparison } from "../../model/query";
import type { SearchParams } from "../../model/query";
import { DatabaseUnavailable, OutcomeBadge, splitText, Table, WritePrivilegeNotice } from "../components";

export const dynamic = "force-dynamic";

function average(value: number | null) {
  return value === null ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

export default async function ExperimentsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const query = parseComparison(await searchParams);
  const response = await experimentResults().catch(() => null);
  if (!response) return <DatabaseUnavailable />;
  const rows = response.data;
  const a = new Map(rows.find(({ namespace }) => namespace === query.a)?.perTask.map((task) => [task.task, task]));
  const b = new Map(rows.find(({ namespace }) => namespace === query.b)?.perTask.map((task) => [task.task, task]));
  const tasks = [...new Set([...a.keys(), ...b.keys()])].sort();

  function compareSelect(name: "a" | "b", label: string) {
    return <label>{label}<select name={name} defaultValue={query[name]}>
      {comparisonNamespaces.map((key) => <option key={key} value={key}>{experiments[key].label}</option>)}
    </select></label>;
  }

  return <>
    <WritePrivilegeNotice canWrite={response.canWrite} />
    <section className="page-heading">
      <h1>Experiments</h1>
      <p>Compare first-attempt and eventual outcomes by namespace.</p>
    </section>
    <p>Averages and never-read counts use the final attempt per task. Infrastructure errors count all attempts. Each denominator is the number of tasks attempted.</p>
    <p>Localization uses reference patches for display only. They are never shown to the agent. Held-out reference fixes are public in the repo history.</p>
    <Table label="Experiment comparison">
      <thead><tr>{["Experiment", "Split scope", "Tasks", "First-attempt resolved", "Eventually resolved",
        "Infrastructure errors", "Avg rounds", "Avg input tokens", "Avg output tokens", "Avg model calls",
        "Avg first read round", "Never read"].map((label) => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{rows.map((row) => (
        <tr key={row.namespace}>
          <th scope="row">{experiments[row.namespace].label}<small>{row.namespace}</small></th>
          <td>{row.splits.length ? row.splits.map(splitText).join(", ") : row.namespace === "heldout-final" ? "Held-out" : "—"}</td>
          <td>{row.taskCount}</td>
          <td>{row.firstResolved}/{row.taskCount}</td>
          <td>{row.eventuallyResolved}/{row.taskCount}</td>
          <td>{row.infrastructureErrors}</td>
          <td>{average(row.avgRounds)}</td>
          <td>{average(row.avgTokensIn)}</td>
          <td>{average(row.avgTokensOut)}</td>
          <td>{average(row.avgModelCalls)}</td>
          <td>{average(row.avgFirstRead)}</td>
          <td>{row.neverRead}</td>
        </tr>
      ))}</tbody>
    </Table>
    <ul className="experiment-notes">
      <li><code>exp-r20</code> · {experiments["exp-r20"].note}.</li>
      <li><code>exp-mcp-retry</code> · {experiments["exp-mcp-retry"].note}.</li>
    </ul>

    <section className="panel matrix">
      <h2>Compare tasks</h2>
      <form method="get" className="filters" aria-label="Choose experiments to compare">
        {compareSelect("a", "Experiment A")}
        {compareSelect("b", "Experiment B")}
        <button>Compare</button>
      </form>
      {tasks.length ? <Table label="Per-task outcomes for selected experiments">
        <thead>
          <tr><th rowSpan={2} scope="col">Task</th>
            <th colSpan={2} scope="colgroup">{experiments[query.a].label}</th>
            <th colSpan={2} scope="colgroup">{experiments[query.b].label}</th></tr>
          <tr><th scope="col">First</th><th scope="col">Final</th><th scope="col">First</th><th scope="col">Final</th></tr>
        </thead>
        <tbody>{tasks.map((task) => <tr key={task}>
          <th scope="row">{task}</th>
          {[a.get(task)?.first, a.get(task)?.final, b.get(task)?.first, b.get(task)?.final].map((attempt, index) => (
            <td key={index}>{attempt ? <a href={"/runs/" + encodeURIComponent(attempt.id)}><OutcomeBadge outcome={attempt.outcome} /></a> : "—"}</td>
          ))}
        </tr>)}</tbody>
      </Table> : <p className="empty">No runs for the selected experiments.</p>}
    </section>
  </>;
}
