"use server";

import { redirect } from "next/navigation";
import { enqueueRun, QueueRequestError } from "../../data/queue";

export async function startRun(
  _previous: string | null,
  form: FormData,
): Promise<string> {
  const checkbox = (name: string) => {
    const value = form.get(name);
    return value === null ? false : value === "on" ? true : value;
  };
  const rounds = form.get("maxRounds");
  let id: string;
  try {
    id = await enqueueRun({
      taskId: form.get("taskId"),
      prompt: form.get("prompt"),
      tools: form.get("tools"),
      runTests: checkbox("runTests"),
      roundWarning: checkbox("roundWarning"),
      maxRounds:
        typeof rounds === "string" && /^\d{1,2}$/.test(rounds)
          ? Number(rounds)
          : null,
    });
  } catch (error) {
    return error instanceof QueueRequestError
      ? error.message
      : "Could not queue the run. Check the local database setup.";
  }
  redirect("/start?request=" + encodeURIComponent(id));
}
