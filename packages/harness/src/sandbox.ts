import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface SandboxOptions {
  language: "python" | "javascript";
  /** Host directory exposed read-only to the container's sandbox user (UID 10001). */
  workspaceDir: string;
  command: string[];
  timeoutMs: number;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  containerLabel?: string;
  /** Maximum captured characters per stream. Defaults to 20,000. */
  maxOutputChars?: number;
  captureTail?: boolean;
}

export interface SandboxResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

const images = new Map([
  ["python", "repo-fixer-python"],
  ["javascript", "repo-fixer-node"],
]);

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function killContainer(name: string): Promise<boolean> {
  const child = spawn("docker", ["kill", name], {
    stdio: "ignore",
    timeout: 1_000,
    killSignal: "SIGKILL",
  });

  return new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}

export async function runInSandbox({
  language,
  workspaceDir,
  command,
  timeoutMs,
  memoryMb,
  cpus,
  pidsLimit,
  containerLabel,
  maxOutputChars = 20_000,
  captureTail = false,
}: SandboxOptions): Promise<SandboxResult> {
  const image = images.get(language);
  if (!image || !workspaceDir || !command[0]) {
    throw new TypeError(
      "A supported language, workspace, and command are required",
    );
  }

  if (
    ![timeoutMs, memoryMb, pidsLimit].every(
      (limit) => Number.isSafeInteger(limit) && limit > 0,
    ) ||
    timeoutMs > 2_147_483_647 ||
    !Number.isFinite(cpus) ||
    cpus <= 0 ||
    !Number.isSafeInteger(maxOutputChars) ||
    maxOutputChars < 0
  ) {
    throw new RangeError("Invalid sandbox resource limits");
  }

  const started = performance.now();
  const name = `repo-fixer-${randomUUID()}`;
  // Docker parses --mount as CSV. Quote the entire field to keep paths literal.
  const source = `"source=${resolve(workspaceDir).replaceAll('"', '""')}"`;
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--name",
      name,
      ...(containerLabel === undefined
        ? []
        : ["--label", `repo-fixer-run=${containerLabel}`]),
      "--pull",
      "never",
      "--network",
      "none",
      "--memory",
      `${memoryMb}m`,
      "--memory-swap",
      `${memoryMb}m`,
      "--cpus",
      String(cpus),
      "--pids-limit",
      String(pidsLimit),
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,noexec,mode=1777",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "sandbox:sandbox",
      "--workdir",
      "/workspace",
      "--log-driver",
      "none",
      "--mount",
      `type=bind,${source},target=/workspace,readonly,bind-recursive=disabled`,
      "--entrypoint",
      command[0],
      image,
      ...command.slice(1),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdout = "";
  let stderr = "";
  function capture(current: string, chunk: string): string {
    if (captureTail && maxOutputChars > 0) {
      return (current + chunk).slice(-maxOutputChars);
    }
    return current + chunk.slice(0, maxOutputChars - current.length);
  }
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = capture(stdout, chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = capture(stderr, chunk);
  });

  let closed = false;
  const finished = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      closed = true;
      resolve(code);
    });
  });

  let exitCode = await withDeadline(finished, timeoutMs);
  const timedOut = exitCode === undefined;
  if (timedOut) {
    const cleanupDeadline = performance.now() + 5_000;
    // The first kill can race Docker's creation or start of the named container.
    while (!(await killContainer(name)) && !closed) {
      if (performance.now() >= cleanupDeadline) {
        child.kill("SIGKILL");
        throw new Error(
          `Could not confirm that Docker stopped ${name} after timeout`,
        );
      }
      await delay(50);
    }

    exitCode = await withDeadline(finished, 1_000);
    if (exitCode === undefined) {
      child.kill("SIGKILL");
      await finished;
    }
  }

  return {
    exitCode: exitCode ?? null,
    stdout,
    stderr,
    durationMs: Math.round(performance.now() - started),
    timedOut,
  };
}
