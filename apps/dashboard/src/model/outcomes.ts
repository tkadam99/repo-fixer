export type Outcome = "in_progress" | "resolved" | "infrastructure_error" | "patch_rejected" | "round_limit" | "failed";

export interface OutcomeFields {
  resolved: boolean | null;
  stop_reason: string | null;
  failure_category: string | null;
  status: string;
}

export const outcomeLabels: Record<Outcome, string> = {
  in_progress: "In progress",
  resolved: "Resolved",
  infrastructure_error: "Infrastructure error",
  patch_rejected: "Patch rejected",
  round_limit: "Round limit",
  failed: "Failed",
};

export const outcomeExplanations: Record<Outcome, string> = {
  in_progress: "This run is waiting to start or still recording its result.",
  resolved: "The recorded grading verdict resolved the task.",
  infrastructure_error: "The model, grader, or runner reported an infrastructure error.",
  patch_rejected: "The candidate patch failed the patch checks or did not apply.",
  round_limit: "The agent reached its round limit without a resolved verdict.",
  failed: "The run ended without a resolved verdict. See the recorded grading fields for details.",
};

export function classifyOutcome(run: OutcomeFields): Outcome {
  if (run.status === "queued" || run.status === "running") return "in_progress";
  if (run.resolved === true) return "resolved";
  if (run.stop_reason === "llm_error" || run.failure_category === "error" || run.status === "error")
    return "infrastructure_error";
  if (run.failure_category === "patch_failed") return "patch_rejected";
  if (run.stop_reason === "round_limit") return "round_limit";
  return "failed";
}
