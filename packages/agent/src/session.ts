import { spawn } from "node:child_process";
import { devNull } from "node:os";
import { join } from "node:path";
import { prepareWorkspace } from "@repo-fixer/harness";
import type { LoadedTask } from "@repo-fixer/harness";

export interface SessionOptions {
  tmpRoot?: string;
}

export interface Session {
  workspaceDir: string;
  diff(): Promise<string>;
  cleanup(): Promise<void>;
}

function gitEnvironment(rootDir: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.toUpperCase().startsWith("GIT_") &&
        !["GITHUB_TOKEN", "LLM_API_KEY", "DATABASE_URL"].includes(
          key.toUpperCase(),
        ),
    ),
  );
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull,
    GIT_CEILING_DIRECTORIES: rootDir,
  };
}

function runGit(
  args: string[],
  rootDir: string,
  workspaceDir: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      [
        `--git-dir=${join(rootDir, "git")}`,
        `--work-tree=${workspaceDir}`,
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        cwd: rootDir,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 30_000,
        killSignal: "SIGKILL",
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.once("error", () =>
      reject(new Error(`Could not start git ${args[0]}.`)),
    );
    child.once("close", (code, signal) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`git ${args[0]} failed (${code ?? signal}).`));
    });
  });
}

export async function startSession(
  task: LoadedTask,
  options: SessionOptions = {},
): Promise<Session> {
  const workspace = await prepareWorkspace(task, "", options);
  const { workspaceDir, rootDir, cleanup } = workspace;
  const env = gitEnvironment(rootDir);
  const git = (args: string[]) => runGit(args, rootDir, workspaceDir, env);

  async function withCleanupOnFailure<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  await withCleanupOnFailure(async () => {
    await git(["init", "--template="]);
    await git(["config", "core.autocrlf", "false"]);
    await git(["config", "user.name", "repo-fixer"]);
    await git(["config", "user.email", "repo-fixer@example.invalid"]);
    await git(["add", "-A"]);
    await git(["commit", "--allow-empty", "-m", "Baseline"]);
  });

  return {
    workspaceDir,
    cleanup,
    diff: () =>
      withCleanupOnFailure(async () => {
        await git(["add", "-A"]);
        return git([
          "diff",
          "--cached",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "HEAD",
        ]);
      }),
  };
}
