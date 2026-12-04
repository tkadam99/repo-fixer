import "server-only";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { insideDirectory, referencePath, touchedPaths } from "../model/localization";

export function benchDirectory() {
  const cwd = process.cwd();
  const root = basename(cwd) === "dashboard" && basename(dirname(cwd)) === "apps"
    ? resolve(cwd, "../..") : cwd;
  return resolve(process.env.BENCH_TASKS_DIR || resolve(root, "bench/tasks"));
}

export function referenceReader(knownTasks: ReadonlySet<string>) {
  const cache = new Map<string, Promise<Set<string>>>();
  async function pathsFor(taskId: string) {
    const root = benchDirectory();
    const candidate = referencePath(root, taskId, knownTasks);
    if (!candidate) return new Set<string>();
    try {
      const [actualRoot, actualFile] = await Promise.all([realpath(root), realpath(candidate)]);
      if (!insideDirectory(actualRoot, actualFile)) return new Set<string>();
      const info = await stat(actualFile);
      if (!info.isFile() || info.size > 1_048_576) return new Set<string>();
      return touchedPaths(await readFile(actualFile, "utf8"));
    } catch {
      return new Set<string>();
    }
  }
  return (taskId: string) => {
    const entry = cache.get(taskId) ?? pathsFor(taskId);
    cache.set(taskId, entry);
    return entry;
  };
}
