import { spawn } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import type { LoadedTask } from "./task.js";

export interface PrepareOptions {
  /** Copy this workspace while restoring protected paths from the task repository. */
  sourceDir?: string;
  tmpRoot?: string;
  gitTimeoutMs?: number;
  maxPatchBytes?: number;
}

export interface PreparedWorkspace {
  rootDir: string;
  workspaceDir: string;
  applied: boolean;
  applyError?: string;
  touchedPaths: string[];
  touchedRestoredPaths: string[];
  cleanup(): Promise<void>;
}

const ignoredNames = new Set([".git", "__pycache__", ".pytest_cache"]);
const copyOptions = {
  recursive: true,
  dereference: false,
  verbatimSymlinks: true,
  filter: (path: string) => !ignoredNames.has(basename(path).toLowerCase()),
};

function normalizePath(path: string): string {
  return posix.normalize(path.replaceAll("\\", "/"));
}

function isAtOrUnder(parent: string, path: string): boolean {
  const fromParent = posix.relative(parent, path);
  return (
    !posix.isAbsolute(fromParent) &&
    fromParent !== ".." &&
    !fromParent.startsWith("../")
  );
}

function runGit(
  args: string[],
  workspaceDir: string,
  rootDir: string,
  timeoutMs: number,
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    // Git for Windows accepts NUL, but rejects Node's \\.\nul device path.
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull,
    GIT_CEILING_DIRECTORIES: rootDir,
  };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
  ]) {
    delete env[key];
  }
  return new Promise<{ stdout: string; error?: string }>((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: workspaceDir,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (cause: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        new Error(
          cause.code === "ENOENT"
            ? "Could not find git on PATH"
            : "Could not run git apply",
          { cause },
        ),
      );
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ stdout, error: `git apply timed out after ${timeoutMs} ms` });
      } else if (code === 0) {
        resolve({ stdout });
      } else {
        const firstLine = stderr
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean);
        resolve({
          stdout,
          error:
            firstLine?.slice(0, 300) ?? `git apply exited with code ${code}`,
        });
      }
    });
  });
}

const gitEscapes: Record<string, string> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  '"': '"',
  "\\": "\\",
};

function decodeGitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;

  const quoted = path.slice(1, -1);
  const bytes: Buffer[] = [];
  let offset = 0;
  for (const match of quoted.matchAll(/\\([0-7]{3}|[abfnrtv"\\])/g)) {
    bytes.push(Buffer.from(quoted.slice(offset, match.index)));
    const escape = match[1];
    bytes.push(
      escape.length === 3
        ? Buffer.from([parseInt(escape, 8)])
        : Buffer.from(gitEscapes[escape]),
    );
    offset = match.index + match[0].length;
  }
  bytes.push(Buffer.from(quoted.slice(offset)));
  return Buffer.concat(bytes).toString("utf8");
}

function readTouchedPaths(numstat: string, patch: string): string[] {
  // git apply --numstat reports the new name only. The extended headers retain the old name.
  const oldByNew = new Map<string, string[]>();
  for (const match of patch.matchAll(
    /^rename from (.+)\r?\nrename to (.+)$/gm,
  )) {
    const oldPath = normalizePath(decodeGitPath(match[1]));
    const newPath = normalizePath(decodeGitPath(match[2]));
    const oldPaths = oldByNew.get(newPath) ?? [];
    oldPaths.push(oldPath);
    oldByNew.set(newPath, oldPaths);
  }

  const records = numstat.split("\0");
  const touched = new Set<string>();
  for (let index = 0; index < records.length - 1; index++) {
    const record = records[index];
    const firstTab = record.indexOf("\t");
    const path = record.slice(record.indexOf("\t", firstTab + 1) + 1);
    if (path === "") {
      touched.add(normalizePath(records[++index]));
      touched.add(normalizePath(records[++index]));
    } else {
      const normalized = normalizePath(path);
      for (const oldPath of oldByNew.get(normalized) ?? [])
        touched.add(oldPath);
      touched.add(normalized);
    }
  }
  return [...touched];
}

function hasUnsafeHeader(patch: string): boolean {
  let remainingHunkLines = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (remainingHunkLines > 0) {
      if (line.startsWith(" ") || line === "") remainingHunkLines -= 2;
      else if (/^[+-]/.test(line)) remainingHunkLines--;
      continue;
    }

    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      remainingHunkLines = Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1);
      continue;
    }

    const header =
      /^(?:---|\+\+\+|diff --git|(?:rename|copy) (?:from|to)) ("(?:\\.|[^"\\])*"|[^\t]+)/.exec(
        line,
      );
    if (!header) continue;
    const path = decodeGitPath(header[1]);
    if (
      path !== "/dev/null" &&
      (posix.isAbsolute(path) ||
        win32.isAbsolute(path) ||
        /^\.\.(?:[\\/]|$)/.test(path))
    )
      return true;
  }
  return false;
}

async function applyPatch(
  patch: string,
  workspaceDir: string,
  rootDir: string,
  timeoutMs: number,
  maxBytes: number,
) {
  if (!patch.trim()) return { applied: true, touchedPaths: [] };
  if (Buffer.byteLength(patch) > maxBytes) {
    return {
      applied: false,
      applyError: `Patch is too large (limit ${maxBytes} bytes)`,
      touchedPaths: [],
    };
  }

  const patchFile = join(rootDir, "candidate.patch");
  await writeFile(patchFile, patch, "utf8");
  const stats = await runGit(
    ["apply", "--numstat", "-z", patchFile],
    workspaceDir,
    rootDir,
    timeoutMs,
  );
  if (stats.error)
    return { applied: false, applyError: stats.error, touchedPaths: [] };

  const touchedPaths = readTouchedPaths(stats.stdout, patch);
  // Git can strip a leading absolute or parent path component before applying it.
  if (hasUnsafeHeader(patch)) {
    return {
      applied: false,
      applyError: "Patch contains an unsafe path in a file header",
      touchedPaths,
    };
  }
  const result = await runGit(
    ["apply", patchFile],
    workspaceDir,
    rootDir,
    timeoutMs,
  );
  return result.error
    ? { applied: false, applyError: result.error, touchedPaths }
    : { applied: true, touchedPaths };
}

async function checkRestoreParents(directory: string, path: string) {
  const parent = posix.dirname(path);
  if (parent === ".") return;

  let current = directory;
  for (const component of parent.split("/")) {
    current = join(current, component);
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!entry) break;
    if (entry.isSymbolicLink())
      throw new Error(`Cannot restore through a symlink: ${path}`);
  }
}

async function restorePaths(task: LoadedTask, workspaceDir: string) {
  const paths = task.restorePaths
    .map(normalizePath)
    .sort((a, b) => a.length - b.length);
  const restored: string[] = [];
  for (const path of paths) {
    if (path === "." || win32.parse(path).root || !isAtOrUnder(".", path)) {
      throw new Error(`Invalid restore path: ${path}`);
    }
    if (restored.some((parent) => isAtOrUnder(parent, path))) continue;

    await checkRestoreParents(task.repoDir, path);
    await checkRestoreParents(workspaceDir, path);
    const destination = resolve(workspaceDir, path);
    await rm(destination, { recursive: true, force: true });
    await mkdir(dirname(destination), { recursive: true });
    await cp(resolve(task.repoDir, path), destination, copyOptions);
    restored.push(path);
  }
  return restored;
}

export async function prepareWorkspace(
  task: LoadedTask,
  patch: string,
  {
    sourceDir = task.repoDir,
    tmpRoot = tmpdir(),
    gitTimeoutMs = 30_000,
    maxPatchBytes = 1_048_576,
  }: PrepareOptions = {},
): Promise<PreparedWorkspace> {
  const rootDir = await mkdtemp(resolve(tmpRoot, "repo-fixer-ws-"));
  const workspaceDir = join(rootDir, "workspace");
  const cleanup = () => rm(rootDir, { recursive: true, force: true });

  try {
    if (!(await lstat(sourceDir)).isDirectory()) {
      throw new Error(
        "Task repository must be a directory without a symlink at its root",
      );
    }
    await cp(sourceDir, workspaceDir, copyOptions);
    const result = await applyPatch(
      patch,
      workspaceDir,
      rootDir,
      gitTimeoutMs,
      maxPatchBytes,
    );
    const restored = await restorePaths(task, workspaceDir);
    const touchedRestoredPaths = result.touchedPaths.filter((path) =>
      restored.some((parent) => isAtOrUnder(parent, path)),
    );
    return { rootDir, workspaceDir, ...result, touchedRestoredPaths, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
