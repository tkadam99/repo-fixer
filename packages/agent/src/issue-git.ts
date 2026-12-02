import { spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";

const protectedNames =
  /^(?:conftest\.py|test_.*\.py|.*_test\.py|pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini|jenkinsfile(?:\..*)?|(?:ci|azure-pipelines|bitbucket-pipelines|appveyor|buildspec|cloudbuild)\.ya?ml)$/i;

const dangerousPatterns: [string, RegExp][] = [
  ["os.system", /\bos\s*\.\s*system\b/],
  ["os.popen", /\bos\s*\.\s*popen\b/],
  ["os.exec*", /\bos\s*\.\s*exec\w*\b/],
  ["subprocess", /\bsubprocess\b/],
  ["eval(", /(?<!\.\s*|\w)eval\s*\(/],
  ["exec(", /(?<!\.\s*|\w)exec\s*\(/],
  ["compile(", /(?<!\.\s*|\w)compile\s*\(/],
  ["__import__", /\b__import__\b/],
  ["importlib", /\bimportlib\b/],
  ["socket", /\bsocket\b/],
  ["urllib", /\burllib\b/],
  ["requests", /\brequests\b/],
  ["http.client", /\bhttp\s*\.\s*client\b/],
  ["ftplib", /\bftplib\b/],
  ["smtplib", /\bsmtplib\b/],
  ["ctypes", /\bctypes\b/],
  ["pickle.loads", /\bpickle\s*\.\s*loads\b/],
  ["base64.b64decode", /\bbase64\s*\.\s*b64decode\b/],
  [
    "open (write or append mode)",
    /(?:\bopen\s*\((?:[^()]|\([^()]*\))*?,\s*(?:mode\s*=\s*)?|\bopen\s*\(\s*mode\s*=\s*|\.\s*open\s*\(\s*)(['"])(?:[wax][bt+]*|r[bt]*\+[bt]*)\1/,
  ],
];

function checkAddedLines(diff: string) {
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    if (line.startsWith("@@ ")) inHunk = true;
    if (!inHunk || !line.startsWith("+")) continue;
    const matched = dangerousPatterns.find(([, pattern]) =>
      pattern.test(line.slice(1)),
    );
    if (matched)
      throw new Error(
        "The patch adds a call that looks dangerous: " + matched[0] + ".",
      );
  }
}

function segments(path: string): string[] {
  return path
    .split(/[\\/]/)
    .map((part) => part.toLowerCase().replace(/[ .]+$/, ""));
}

export function protectedPath(path: string) {
  const parts = segments(path);
  return (
    parts.includes("tests") ||
    parts.includes("ci") ||
    path.split(/[\\/]/).some((part) => part.startsWith(".")) ||
    protectedNames.test(parts.at(-1) ?? "")
  );
}

async function git(
  cwd: string,
  args: string[],
  {
    input,
    identity,
    error,
  }: {
    input?: string;
    identity?: boolean;
    error: string;
  },
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(?:GIT_|GITHUB_TOKEN$|LLM_API_KEY$|DATABASE_URL$)/i.test(name),
    ),
  );
  env.GIT_TERMINAL_PROMPT = "0";
  if (!identity) {
    env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : devNull;
    env.GIT_CONFIG_NOSYSTEM = "1";
  }
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      "git",
      identity ? args : ["-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 60_000,
        killSignal: "SIGKILL",
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stdin.on("error", () => {}); // A rejecting git command may close stdin early.
    child.stdin.end(input);
    child.once("error", () => reject(new Error(error)));
    child.once("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(error)),
    );
  });
}

export async function gitIdentity(cwd: string) {
  const error =
    "Configure a Git user.name and user.email before opening a pull request.";
  const [name, email] = await Promise.all(
    ["user.name", "user.email"].map((field) =>
      git(cwd, ["config", "--get", field], { identity: true, error }),
    ),
  );
  if (!name.trim() || !email.trim()) throw new Error(error);
  return { name: name.trim(), email: email.trim() };
}

export async function cloneIssueRepo(
  parent: string,
  destination: string,
  source: string,
  base: string,
) {
  await git(parent, ["check-ref-format", "refs/heads/" + base], {
    error: "Invalid base branch.",
  });
  await git(
    parent,
    [
      "-c",
      "http.followRedirects=false",
      "clone",
      "--depth",
      "1",
      "--no-recurse-submodules",
      "--template=",
      "--branch",
      base,
      "--",
      source,
      destination,
    ],
    {
      error:
        "Could not clone the public repository or check out the base branch.",
    },
  );
}

export async function issueRestorePaths(directory: string): Promise<string[]> {
  const files = (
    await git(directory, ["ls-files", "-z"], {
      error: "Could not list repository files.",
    })
  )
    .split("\0")
    .filter(Boolean);
  const directoryTests = (
    await lstat(join(directory, "tests")).catch(() => undefined)
  )?.isDirectory();
  const configured =
    directoryTests ||
    files.includes("pytest.ini") ||
    (
      await Promise.all(
        ["pyproject.toml", "setup.cfg"]
          .filter((path) => files.includes(path))
          .map(async (path) => {
            if (!(await lstat(join(directory, path))).isFile()) return false;
            const text = await readFile(join(directory, path), "utf8");
            return /^\s*\[(?:tool\.pytest(?:\.ini_options)?|tool:pytest)\]\s*$/m.test(
              text,
            );
          }),
      )
    ).some(Boolean);
  if (!configured)
    throw new Error(
      "Only Python/pytest repositories are supported. Expected tests/ or a pytest configuration.",
    );
  return files.filter(protectedPath);
}

const patchError = "The candidate patch could not be applied.";

export async function applyAndCheckIssuePatch(
  directory: string,
  patch: string,
  { allowNewFiles = false }: { allowNewFiles?: boolean } = {},
) {
  if (/^(?:GIT binary patch|Binary files .+ differ)\r?$/m.test(patch))
    throw new Error("The patch contains a binary or non-text file.");
  // Apply only to the temporary clone, then inspect what Git actually staged.
  await git(directory, ["apply", "--index", "--whitespace=nowarn", "-"], {
    input: patch,
    error: patchError,
  });
  const options = { error: "Could not inspect the staged patch." };
  const diff = [
    "diff",
    "--cached",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
  ];
  const entries = (
    await git(directory, [...diff, "--raw", "-z"], options)
  ).split("\0");
  let additions = false;
  let deletions = false;
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const path = entries[index + 1];
    if (protectedPath(path))
      throw new Error("The patch touches a protected or hidden path.");
    const modes = /^:(000000|100644|100755) (000000|100644|100755) /.exec(
      entries[index],
    );
    if (!modes) throw new Error("The patch contains a non-regular file.");
    additions ||= modes[1] === "000000";
    deletions ||= modes[2] === "000000";
  }
  if (deletions) throw new Error("The patch deletes a file.");
  if (additions && !allowNewFiles)
    throw new Error(
      "The patch adds a file. Use --allow-new-files to allow additions.",
    );
  const counts = (await git(directory, [...diff, "--numstat", "-z"], options))
    .split("\0")
    .filter(Boolean);
  let lines = 0;
  for (const count of counts) {
    const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(count);
    if (!match)
      throw new Error("The patch contains a binary or non-text file.");
    const path = join(directory, match[3]);
    if (!(await lstat(path)).isFile())
      throw new Error("The patch contains a non-regular file.");
    const data = await readFile(path);
    try {
      if (data.includes(0)) throw new Error();
      new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Error("The patch contains a binary or non-text file.");
    }
    lines += Number(match[1]) + Number(match[2]);
  }
  if (lines > 200)
    throw new Error("The patch exceeds the 200 changed-line limit.");
  if (entries.length < 3) throw new Error("The patch has no staged changes.");
  checkAddedLines(
    await git(directory, [...diff, "--no-color", "--unified=0"], options),
  );
}

export async function publishIssueBranch(
  directory: string,
  branch: string,
  message: string,
  identity: { name: string; email: string },
  token: string,
) {
  await git(directory, ["switch", "-c", branch], {
    error: "Could not create the issue branch.",
  });
  await git(
    directory,
    [
      "-c",
      "user.name=" + identity.name,
      "-c",
      "user.email=" + identity.email,
      "commit",
      "-m",
      message,
    ],
    {
      error: "Could not commit the issue patch.",
    },
  );
  const header = Buffer.from("x-access-token:" + token).toString("base64");
  const ref = "refs/heads/" + branch;
  await git(
    directory,
    [
      "-c",
      "http.followRedirects=false",
      "-c",
      "http.extraheader=Authorization: Basic " + header,
      "push",
      "--force-with-lease=" + ref + ":",
      "origin",
      "HEAD:" + ref,
    ],
    {
      error:
        "Could not push the issue branch. Check token write access and whether the branch already exists.",
    },
  );
}
