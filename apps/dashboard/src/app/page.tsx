import { experiment } from "../config/experiments";
import { listRuns } from "../data/runs";
import { groups, parseRunsQuery, runsPage, sortColumns } from "../model/query";
import type { SearchParams } from "../model/query";
import { outcomeLabels } from "../model/outcomes";
import { DatabaseUnavailable, OutcomeBadge, splitText, startedText, Table, valueText, WritePrivilegeNotice } from "./components";

export const dynamic = "force-dynamic";

export default async function RunsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const query = parseRunsQuery(await searchParams);
  const response = await listRuns().catch(() => null);
  if (!response) return <DatabaseUnavailable />;
  const page = runsPage(response.data, query);

  function href(overrides: Record<string, string | number>) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...query, ...overrides })) {
      if (value !== "") params.set(key, String(value));
    }
    return "/?" + params.toString();
  }

  return <>
    <WritePrivilegeNotice canWrite={response.canWrite} />
    <section className="page-heading">
      <h1>Runs</h1>
      <p>Inspect recorded attempts, including failures and retries.</p>
    </section>
    <form method="get" className="filters" aria-label="Filter runs">
      <label>Group<select name="group" defaultValue={query.group}>
        {Object.entries(groups).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Experiment or namespace<select name="namespace" defaultValue={query.namespace}>
        <option value="">All namespaces</option>
        {page.namespaces.map((key) => <option key={key} value={key}>{experiment(key).label} ({key})</option>)}
      </select></label>
      <label>Split<select name="split" defaultValue={query.split}>
        <option value="">All splits</option><option value="dev">Dev</option><option value="heldout">Held-out</option>
      </select></label>
      <label>Outcome<select name="outcome" defaultValue={query.outcome}>
        <option value="">All outcomes</option>
        {Object.entries(outcomeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Task<select name="task" defaultValue={query.task}>
        <option value="">All tasks</option>
        {page.tasks.map((task) => <option key={task} value={task}>{task}</option>)}
      </select></label>
      <input type="hidden" name="sort" value={query.sort} />
      <input type="hidden" name="dir" value={query.dir} />
      <button>Apply filters</button>
    </form>
    {page.total === 0 ? (
      <p className="empty">{response.data.length ? "No runs match these filters." : "No runs have been recorded yet."}</p>
    ) : <>
      <Table label="Recorded runs">
        <thead><tr>
          {Object.entries(sortColumns).map(([key, label]) => (
            <th key={key} scope="col" aria-sort={query.sort === key ? (query.dir === "asc" ? "ascending" : "descending") : undefined}>
              <a href={href({ sort: key, dir: query.sort === key && query.dir === "asc" ? "desc" : "asc", page: 1 })}>
                {label}{query.sort === key ? (query.dir === "asc" ? " ↑" : " ↓") : ""}
              </a>
            </th>
          ))}
        </tr></thead>
        <tbody>{page.rows.map((run) => (
          <tr key={run.id}>
            <td><a href={"/runs/" + encodeURIComponent(run.id)}>{startedText(run.started_at) === "—" ? "View run" : startedText(run.started_at)}</a></td>
            <td>{experiment(run.namespace).label}<small>{run.namespace ?? "—"}</small></td>
            <td>{run.task_id}</td>
            <td>{splitText(run.split)}</td>
            <td>{valueText(run.model)}</td>
            <td>{valueText(run.prompt_version)}</td>
            <td>{valueText(run.config?.toolMode)}</td>
            <td>{run.attempt}</td>
            <td>{valueText(run.rounds)} / {valueText(run.config?.maxRounds)}</td>
            <td>{valueText(run.tokens_in)}</td>
            <td>{valueText(run.tokens_out)}</td>
            <td>{valueText(run.model_calls)}<small>{valueText(run.cached_calls)} cached</small></td>
            <td><OutcomeBadge outcome={run.outcome} /></td>
          </tr>
        ))}</tbody>
      </Table>
      <nav className="pagination" aria-label="Run pages">
        {page.page > 1 && <a href={href({ page: page.page - 1 })}>Previous</a>}
        <span>Page {page.page} of {page.last} · {page.total} runs</span>
        {page.page < page.last && <a href={href({ page: page.page + 1 })}>Next</a>}
      </nav>
    </>}
  </>;
}
