import { spawn } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ignoredNames = new Set([".git", "__pycache__", ".pytest_cache"]);

interface PatchOptions {
  taskDir: string;
  fixedDir: string;
  allowMultiline?: boolean;
  tempRoot?: string;
}

function inside(directory: string, path: string): string {
  const destination = resolve(directory, path);
  const fromDirectory = relative(directory, destination);
  if (
    !fromDirectory ||
    isAbsolute(fromDirectory) ||
    fromDirectory === ".." ||
    fromDirectory.startsWith(`..${sep}`)
  ) {
    throw new Error(`Path is outside the directory: ${path}`);
  }
  return destination;
}

async function copyTree(source: string, destination: string): Promise<void> {
  if (!(await lstat(source)).isDirectory()) {
    throw new Error(`Expected a directory: ${source}`);
  }
  await mkdir(destination, { recursive: true });
  for (const name of await readdir(source)) {
    if (ignoredNames.has(name.toLowerCase())) continue;
    const from = inside(source, name);
    const to = inside(destination, name);
    const entry = await lstat(from);
    if (entry.isDirectory()) {
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to);
    } else {
      throw new Error(`Cannot copy a symlink or special file: ${from}`);
    }
  }
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function runGit(args: string[], cwd: string, tempDir: string): Promise<string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.toUpperCase().startsWith("GIT_"),
    ),
  );
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull,
    GIT_CEILING_DIRECTORIES: tempDir,
  });
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(stdout);
      else
        reject(new Error(`git ${args[0]} failed (${code}): ${stderr.trim()}`));
    });
  });
}

function changedLineIssue(patch: string): string | undefined {
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    if (line.startsWith("@@ ")) inHunk = true;
    if (!inHunk) continue;
    if (/^[+-]\s*$/.test(line)) {
      return "The patch adds or removes a whitespace-only line";
    }
    if (line.startsWith("+") && /[ \t]\r?$/.test(line)) {
      return "The patch adds a line with trailing whitespace";
    }
  }
}

function lineEndings(contents: Buffer): "LF" | "CRLF" {
  return contents.includes("\r\n") ? "CRLF" : "LF";
}

export async function makeReferencePatch({
  taskDir,
  fixedDir,
  allowMultiline = false,
  tempRoot = tmpdir(),
}: PatchOptions) {
  const task = resolve(taskDir);
  const buggy = join(task, "repo");
  const fixed = resolve(fixedDir);
  const temp = await mkdtemp(join(tempRoot, "repo-fixer-patch-"));
  try {
    const working = join(temp, "working");
    const applied = join(temp, "applied");
    const candidate = join(temp, "reference.patch");
    const git = (args: string[]) => runGit(args, working, temp);
    await copyTree(buggy, working);
    await git(["init", "--template="]);
    await git(["config", "core.autocrlf", "false"]);
    await git(["config", "user.name", "repo-fixer"]);
    await git(["config", "user.email", "repo-fixer@example.invalid"]);
    await git(["add", "--force", "."]);
    await git(["commit", "--allow-empty", "-m", "buggy"]);
    await copyTree(fixed, working);
    // Refresh tracked contents even when an overlay has the same size and timestamp.
    await git(["add", "--renormalize", "."]);
    await git(["add", "--force", "."]);

    const diff = [
      "diff",
      "--cached",
      "HEAD",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-color",
    ];
    await git([...diff, `--output=${candidate}`]);
    const patch = await readFile(candidate, "utf8");
    if (!patch.length) throw new Error("The patch is empty.");
    const stats = (await git([...diff, "--numstat", "-z"]))
      .split("\0")
      .slice(0, -1);
    if (stats.length !== 1) {
      throw new Error(
        `Expected exactly one changed file. Found ${stats.length}.`,
      );
    }
    const stat = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(stats[0]);
    if (!stat) throw new Error("Expected a text patch with line counts.");
    const [, additions, removals, path] = stat;
    const added = Number(additions);
    const removed = Number(removals);
    const counts = `1 changed file, ${added} added, ${removed} removed`;
    const lowerPath = path.toLowerCase();
    if (
      lowerPath === "tests" ||
      lowerPath.startsWith("tests/") ||
      lowerPath === "pytest.ini"
    ) {
      throw new Error(`Patch touches a protected path: ${path} (${counts}).`);
    }
    const buggyPath = inside(buggy, path);
    const original = await statIfPresent(buggyPath);
    if (!original?.isFile()) {
      throw new Error(
        `Changed file does not exist in the buggy repo: ${path} (${counts}).`,
      );
    }
    const [buggyContents, expected] = await Promise.all([
      readFile(buggyPath),
      readFile(inside(fixed, path)),
    ]);
    const buggyEndings = lineEndings(buggyContents);
    const fixedEndings = lineEndings(expected);
    if (buggyEndings !== fixedEndings) {
      throw new Error(
        `Line endings differ between the buggy and fixed file (${path}): buggy is ${buggyEndings}, fixed is ${fixedEndings}. Edit the fixed copy with LF line endings.`,
      );
    }
    const lineIssue = changedLineIssue(patch);
    if (lineIssue) throw new Error(`${lineIssue} (${counts}).`);

    const multiline = added !== 1 || removed !== 1;
    if (multiline && !allowMultiline) {
      throw new Error(
        `Expected exactly one added and one removed line (${counts}). Use --allow-multiline for other line counts.`,
      );
    }
    if (added + removed === 0) {
      throw new Error(
        `Expected at least one added or removed line (${counts}).`,
      );
    }

    await copyTree(buggy, applied);
    await runGit(["apply", "--whitespace=nowarn", candidate], applied, temp);
    const actual = await readFile(inside(applied, path));
    if (!actual.equals(expected)) {
      throw new Error(
        `The applied patch differs from the fixed file: ${path} (${counts}).`,
      );
    }

    const output = join(task, "reference.patch");
    const prior = await statIfPresent(output);
    if (prior && (!prior.isFile() || prior.nlink !== 1)) {
      throw new Error("reference.patch must be an unlinked regular file.");
    }
    await git([...diff, `--output=${output}`]);
    return { patch, counts, multiline, taskId: basename(task) };
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main(args: string[]): Promise<void> {
  try {
    const { values } = parseArgs({
      args,
      options: {
        task: { type: "string" },
        fixed: { type: "string" },
        "allow-multiline": { type: "boolean" },
      },
    });
    if (!values.task || !values.fixed) {
      throw new Error(
        "Usage: npm run task:patch -- --task bench/tasks/<id> --fixed <dir> [--allow-multiline]",
      );
    }
    const result = await makeReferencePatch({
      taskDir: values.task,
      fixedDir: values.fixed,
      allowMultiline: values["allow-multiline"],
    });
    process.stdout.write(result.patch);
    console.log(result.counts);
    if (result.multiline)
      console.warn(
        "Warning: the reference patch does not replace exactly one line.",
      );
    console.log("PASS: the patch reproduces the fixed file byte for byte.");
    console.log(
      `next: npm run harness -- run-all --only ${result.taskId} --no-db`,
    );
  } catch (error) {
    console.error(
      `FAIL: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main(process.argv.slice(2));
}
