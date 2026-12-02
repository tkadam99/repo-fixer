import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createWorkspaceRedaction } from "@repo-fixer/tools";

const maxOutputChars = 8_000;
const allowedEnvironment = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  ...(process.platform === "win32"
    ? ["SystemRoot", "windir", "COMSPEC", "PATHEXT"]
    : []),
];
const blockedEnvironment = new Set(["LLM_API_KEY", "DATABASE_URL"]);

export function validatePassEnv(names: readonly string[]): void {
  if (
    names.some(
      (name) =>
        !name ||
        /[=\0]/.test(name) ||
        blockedEnvironment.has(name.toUpperCase()),
    )
  ) {
    throw new Error("Invalid environment variable name.");
  }
}

function testEnvironment(passEnv: readonly string[]): NodeJS.ProcessEnv {
  validatePassEnv(passEnv);
  const env = Object.create(null) as NodeJS.ProcessEnv;
  // An own undefined value prevents Node from implicitly forwarding this variable.
  env.NODE_V8_COVERAGE = undefined;
  for (const name of [...allowedEnvironment, ...passEnv]) {
    const key = process.platform === "win32" ? name.toUpperCase() : name;
    env[key] = process.env[name];
  }
  return env;
}

export function parseTestCommand(text: string): [string, ...string[]] {
  const args: string[] = [];
  let token = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = undefined;
      else token += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(token);
      token = "";
      started = false;
    } else {
      token += char;
      started = true;
    }
  }
  if (started) args.push(token);
  const [program, ...parameters] = args;
  if (quote || !program || args.some((argument) => argument.includes("\0")))
    throw new Error("Invalid test command.");
  return [program, ...parameters];
}

async function terminate(pid: number): Promise<void> {
  if (process.platform === "win32") {
    const taskkill = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    await new Promise<void>((resolve) => {
      execFile(
        taskkill,
        ["/PID", String(pid), "/T", "/F"],
        {
          env: testEnvironment([]),
          windowsHide: true,
          timeout: 2_000,
        },
        () => resolve(),
      );
    });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The process group may have already exited.
    }
  }
}

export function createTestRunner(
  root: string,
  [program, ...args]: [string, ...string[]],
  timeoutMs = 60_000,
  passEnv: readonly string[] = [],
) {
  const { redactDiagnostic } = createWorkspaceRedaction(root);
  const env = testEnvironment(passEnv);
  return async () => {
    const child = spawn(program, args, {
      cwd: root,
      env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let tail = "";
    const captureSize = 2 * maxOutputChars + root.length;
    const capture = (chunk: string) => {
      tail = (tail + chunk).slice(-captureSize);
    };
    child.stdout.setEncoding("utf8").on("data", capture);
    child.stderr.setEncoding("utf8").on("data", capture);

    const outcome = await new Promise<number | "timeout" | "error" | null>(
      (resolve) => {
        let timingOut = false;
        const timer = setTimeout(async () => {
          timingOut = true;
          try {
            if (child.pid !== undefined) await terminate(child.pid);
          } finally {
            child.kill("SIGKILL");
            child.stdout.destroy();
            child.stderr.destroy();
            resolve("timeout");
          }
        }, timeoutMs);
        child.once("error", () => {
          if (timingOut) return;
          clearTimeout(timer);
          resolve("error");
        });
        child.once("close", (code) => {
          if (timingOut) return;
          clearTimeout(timer);
          resolve(code);
        });
      },
    );
    if (outcome === "timeout")
      return { text: "Test command timed out.", isError: true };
    if (outcome === "error")
      return { text: "Could not run the test command.", isError: true };
    const output = await redactDiagnostic(stripVTControlCharacters(tail));
    const fallback =
      outcome === 0 ? "Test command passed." : "Test command failed.";
    return {
      text: output.slice(-maxOutputChars) || fallback,
      isError: outcome !== 0,
    };
  };
}
