import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Localization } from "./attempts";

function normalize(path: string): string | null {
  const candidate = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!candidate || /^(?:\/|[A-Za-z]:)/.test(candidate) || candidate.split("/").includes("..")) return null;
  return candidate;
}

export function touchedPaths(patch: string): Set<string> {
  const paths = new Set<string>();
  let headers = false;
  function add(value: string) {
    let raw = value;
    if (raw.startsWith('"')) {
      try { raw = JSON.parse(raw) as string; } catch { return; }
    }
    if (raw === "/dev/null") return;
    const path = normalize(raw.replace(/^[ab]\//, ""));
    if (path) paths.add(path);
  }
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      headers = true;
      const match = /^diff --git ("(?:\\.|[^"])*"|a\/\S+) ("(?:\\.|[^"])*"|b\/\S+)$/.exec(line);
      if (match) { add(match[1]); add(match[2]); }
    } else if (line.startsWith("@@")) {
      headers = false;
    } else if (headers && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      add(line.slice(4).split("\t")[0]);
    }
  }
  return paths;
}

export function insideDirectory(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return Boolean(path) && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export function referencePath(root: string, taskId: string, knownTasks: ReadonlySet<string>) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(taskId) || taskId.trim() !== taskId || !knownTasks.has(taskId)) return null;
  const candidate = resolve(root, taskId, "reference.patch");
  return insideDirectory(root, candidate) ? candidate : null;
}

export interface LocalizationStep {
  idx: number;
  tool_calls: { name: string; arguments: { path?: unknown } }[];
}

export function localize(steps: LocalizationStep[], paths: ReadonlySet<string>): Localization {
  const result: Localization = { firstReadRound: null, firstEditRound: null };
  for (const step of steps) {
    for (const call of step.tool_calls) {
      const arg = call.arguments.path;
      const path = typeof arg === "string" ? normalize(arg) : null;
      if (!path || !paths.has(path)) continue;
      if (call.name === "read_file") result.firstReadRound = Math.min(result.firstReadRound ?? Infinity, step.idx);
      if (call.name === "edit_file") result.firstEditRound = Math.min(result.firstEditRound ?? Infinity, step.idx);
    }
  }
  return result;
}
