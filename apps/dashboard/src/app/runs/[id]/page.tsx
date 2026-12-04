import { notFound } from "next/navigation";
import { experiment } from "../../../config/experiments";
import { runDetail } from "../../../data/runs";
import { classifyOutcome, outcomeExplanations } from "../../../model/outcomes";
import { shouldPoll } from "../../../model/polling";
import { validRunId } from "../../../model/query";
import { AutoRefresh } from "../../auto-refresh";
import { DatabaseUnavailable, OutcomeBadge, Table, TextPreview, valueText, WritePrivilegeNotice } from "../../components";

export const dynamic = "force-dynamic";

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!validRunId(id)) notFound();
  const response = await runDetail(id).catch(() => null);
  if (!response) return <DatabaseUnavailable />;
  if (!response.data) notFound();
  const { run, siblings, steps, localization } = response.data;
  const outcome = classifyOutcome(run);
  const active = shouldPoll(run.status);
  const started = run.started_at === null ? NaN : Date.parse(run.started_at);
  const elapsed = Number.isFinite(started) ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : null;
  const attempt = siblings.find((sibling) => sibling.id === run.id);
  const related = siblings
    .filter((sibling) => sibling.id !== run.id && sibling.effectiveNamespace === attempt?.effectiveNamespace)
    .sort((a, b) => a.attempt - b.attempt);

  return <>
    <AutoRefresh active={active} key={run.id} />
    <WritePrivilegeNotice canWrite={response.canWrite} />
    <div className="page-heading">
      <a className="back" href="/">All runs</a>
      <h1>{run.task_id}</h1>
      <p>{experiment(run.namespace).label} · Attempt {valueText(attempt?.attempt)}</p>
      <OutcomeBadge outcome={outcome} />
      <p>{outcomeExplanations[outcome]}</p>
      {run.status === "running" && <>
        <p role="status">Running: round {steps.length} of {valueText(run.config?.maxRounds)}</p>
        {elapsed !== null && <p>Elapsed time: {Math.floor(elapsed / 60)}m {elapsed % 60}s</p>}
      </>}
    </div>

    <section className="panel">
      <h2>Run summary</h2>
      <dl className="summary">
        {Object.entries(run).filter(([key]) => !["patch", "output", "config"].includes(key)).map(([key, value]) => (
          <div key={key}><dt>{key}</dt><dd><TextPreview text={valueText(value)} limit={180} /></dd></div>
        ))}
      </dl>
      <details><summary>Configuration</summary><TextPreview text={run.config === null ? null : JSON.stringify(run.config, null, 2)} /></details>
    </section>

    <section className="panel">
      <h2>Related attempts</h2>
      {related.length ? <ul className="related">{related.map((sibling) => (
        <li key={sibling.id}>
          <a href={"/runs/" + encodeURIComponent(sibling.id)}>Attempt {sibling.attempt} · {sibling.namespace ?? "—"}</a>
          {" "}<OutcomeBadge outcome={sibling.outcome} />
        </li>
      ))}</ul> : <p className="muted">No linked attempts.</p>}
    </section>

    <section className="panel">
      <h2>Candidate patch</h2>
      <TextPreview text={run.patch} diff limit={2_000} />
      <details><summary>Run output</summary><TextPreview text={run.output} limit={800} /></details>
    </section>

    <section className="panel">
      <h2>Trajectory</h2>
      <p>Stored tool output is truncated at 500 characters. Rounds use the one-based recorded step index.</p>
      <p>Localization uses reference patches for display only. They are never shown to the agent.</p>
      <p>First touched-file read: {valueText(localization.firstReadRound)} · First touched-file edit: {valueText(localization.firstEditRound)}</p>
      {steps.length ? <Table label="Run trajectory">
        <thead><tr><th scope="col">Round</th><th scope="col">Assistant</th><th scope="col">Tool calls</th>
          <th scope="col">Tool results</th><th scope="col">Tokens in / out</th></tr></thead>
        <tbody>{steps.map((step) => (
          <tr key={step.idx}>
            <th scope="row">{step.idx}
              {step.idx === localization.firstReadRound && <small>First touched-file read</small>}
              {step.idx === localization.firstEditRound && <small>First touched-file edit</small>}
            </th>
            <td><TextPreview text={step.text} /></td>
            <td>{step.tool_calls.length ? step.tool_calls.map((call, index) => (
              <div className="trace-item" key={index}><strong>{call.name}</strong><TextPreview text={JSON.stringify(call.arguments)} /></div>
            )) : "—"}</td>
            <td>{step.tool_results.length ? step.tool_results.map((result, index) => (
              <div className="trace-item" key={index}><strong>{result.name} · isError={String(result.isError)}</strong><TextPreview text={result.content} /></div>
            )) : "—"}</td>
            <td>{valueText(step.tokens_in)} / {valueText(step.tokens_out)}</td>
          </tr>
        ))}</tbody>
      </Table> : <p className="muted">{active ? "Waiting for the first recorded round." : "No trajectory steps were recorded."}</p>}
    </section>
  </>;
}
