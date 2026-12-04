"use client";

import { useActionState, useState } from "react";
import { startRun } from "./actions";

export function StartForm({ tasks }: { tasks: string[] }) {
  const [error, action, submitting] = useActionState(startRun, null);
  const [rounds, setRounds] = useState("12");
  const limit = Number(rounds);
  const worstCase =
    Number.isInteger(limit) && limit >= 1 && limit <= 20 ? limit : 20;

  return (
    <section className="panel">
      <form action={action} className="filters queue-form">
        <label>
          Task
          <select name="taskId" required>
            {tasks.map((task) => (
              <option value={task} key={task}>
                {task}
              </option>
            ))}
          </select>
        </label>
        <label>
          Prompt
          <select name="prompt" defaultValue="v1">
            <option value="v1">v1</option>
            <option value="v2">v2</option>
            <option value="v3">v3</option>
          </select>
        </label>
        <label>
          Tools
          <select name="tools" defaultValue="direct">
            <option value="direct">Direct</option>
            <option value="mcp">MCP</option>
          </select>
        </label>
        <label>
          Max rounds
          <input
            type="number"
            name="maxRounds"
            min={1}
            max={20}
            step={1}
            required
            value={rounds}
            onChange={(event) => setRounds(event.target.value)}
          />
        </label>
        <label className="queue-toggle">
          <input type="checkbox" name="runTests" /> Run tests
        </label>
        <label className="queue-toggle">
          <input type="checkbox" name="roundWarning" /> Round warning
        </label>
        <button disabled={submitting} type="submit">
          {submitting ? "Queuing…" : "Queue run"}
        </button>
      </form>
      <p>
        Worst case uses up to {worstCase} model calls. The worker must be
        running (<code>npm run worker</code>). Replays from the cache cost
        nothing. With Run tests on, rounds after the first test result are
        usually live calls.
      </p>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
