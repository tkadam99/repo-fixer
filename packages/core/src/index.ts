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

export interface RunResult {
  taskId: string;
  resolved: boolean;
  targetPassed: boolean;
  suitePassed: boolean;
  durationMs: number;
  output: string;
}

export interface Step {
  index: number;
  type: string;
  content: string;
}
