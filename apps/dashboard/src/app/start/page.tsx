import { devTaskIds, queueConfigured, recentRequests } from "../../data/queue";
import { validRunId } from "../../model/query";
import type { SearchParams } from "../../model/query";
import { AutoRefresh } from "../auto-refresh";
import {
  startedText,
  Table,
  TextPreview,
  WritePrivilegeNotice,
} from "../components";
import { StartForm } from "./form";

export const dynamic = "force-dynamic";

export default async function StartPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { request } = await searchParams;
  const requestId =
    typeof request === "string" && validRunId(request) ? request : undefined;
  const configured = queueConfigured();
  const [tasks, recent] = await Promise.all([
    configured ? devTaskIds().catch(() => null) : Promise.resolve(null),
    recentRequests().catch(() => null),
  ]);
  const selected = recent?.data.history.find(({ id }) => id === requestId);

  return (
    <>
      <AutoRefresh active={recent?.data.active ?? false} />
      <WritePrivilegeNotice
        canWrite={Boolean(tasks?.canWrite || recent?.canWrite)}
      />
      <div className="page-heading">
        <h1>Start run</h1>
      </div>
      {!configured ? (
        <p className="empty">
          Set <code>DASHBOARD_QUEUE_DATABASE_URL</code> in{" "}
          <code>apps/dashboard/.env.local</code> to start runs.
        </p>
      ) : !tasks ? (
        <p className="empty">
          Could not load dev tasks. Check the read-only database connection.
        </p>
      ) : tasks.data.length === 0 ? (
        <p className="empty">No dev tasks are registered in Postgres.</p>
      ) : (
        <StartForm tasks={tasks.data} />
      )}

      <section className="panel">
        <h2>Recent requests</h2>
        {selected && (
          <p role="status">
            Selected request: {selected.task_id} ({selected.status}).
          </p>
        )}
        {!recent ? (
          <p>
            Could not load requests. Check that the queue schema and reader
            grants are in place.
          </p>
        ) : recent.data.history.length === 0 ? (
          <p>No run requests yet.</p>
        ) : (
          <Table label="Recent run requests">
            <thead>
              <tr>
                {[
                  "Task",
                  "Status",
                  "Options",
                  "Requested (UTC)",
                  "Run",
                  "Error",
                ].map((label) => (
                  <th scope="col" key={label}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {recent.data.history.map((item) => (
                <tr
                  key={item.id}
                  className={
                    item.id === requestId ? "selected-request" : undefined
                  }
                >
                  <th scope="row">{item.task_id}</th>
                  <td>{item.status}</td>
                  <td>
                    {item.prompt_version} / {item.tools_mode} /{" "}
                    {item.max_rounds} rounds
                    <small>
                      Tests {item.run_tests ? "on" : "off"} · Round warning{" "}
                      {item.round_warning ? "on" : "off"}
                    </small>
                  </td>
                  <td>{startedText(item.requested_at)}</td>
                  <td>
                    {item.linked_run_id && (
                      <a
                        href={"/runs/" + encodeURIComponent(item.linked_run_id)}
                      >
                        {item.status === "claimed" ? "Watch live" : "View run"}
                      </a>
                    )}
                  </td>
                  <td>
                    <TextPreview text={item.error} />
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>
    </>
  );
}
