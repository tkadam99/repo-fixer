export interface TaskSpec {
  id: string;
  language: "python" | "javascript";
  category: string;
  difficulty: "easy" | "medium" | "hard";
  split: "dev" | "heldout";
  testCommand: string[];
  targetTest: string;
  restorePaths: string[];
}

export type RunStatus = "resolved" | "unresolved" | "error";

export type RunFailure =
  | "patch_failed"
  | "target_failed"
  | "suite_failed"
  | "timeout"
  | "no_tests"
  | "error";

export interface RunResult {
  taskId: string;
  resolved: boolean;
  targetPassed: boolean;
  suitePassed: boolean;
  durationMs: number;
  output: string;
  failure?: RunFailure;
  patchApplied?: boolean;
  patchTouchedTests?: boolean;
  applyError?: string;
}

export interface Step {
  index: number;
  type: string;
  content: string;
}
