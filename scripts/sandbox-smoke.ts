import assert from "node:assert/strict";
import { chmod, mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInSandbox } from "@repo-fixer/harness";

const workspaceDir = await mkdtemp(join(tmpdir(), "repo-fixer-smoke-"));
const options = {
  language: "python" as const,
  workspaceDir,
  timeoutMs: 10_000,
  memoryMb: 128,
  cpus: 1,
  pidsLimit: 32,
};

try {
  await chmod(workspaceDir, 0o755);
  const hello = await runInSandbox({
    ...options,
    command: ["python", "-c", "print('ok')"],
  });
  console.log("Python", hello);
  assert.equal(hello.exitCode, 0, hello.stderr);
  assert.equal(hello.stdout.trim(), "ok");

  const network = await runInSandbox({
    ...options,
    command: [
      "python",
      "-c",
      [
        "import errno, socket",
        "with socket.socket() as sock:",
        "    sock.settimeout(2)",
        "    try:",
        '        sock.connect(("1.1.1.1", 53))',
        "    except OSError as error:",
        "        if error.errno != errno.ENETUNREACH:",
        "            raise",
        '        print("Network unreachable")',
        "    else:",
        '        raise SystemExit("Unexpected connection")',
      ].join("\n"),
    ],
  });
  console.log("Network", network);
  assert.equal(network.exitCode, 0, network.stderr);
  assert.equal(network.stdout.trim(), "Network unreachable");

  const timeout = await runInSandbox({
    ...options,
    command: [
      "python",
      "-u",
      "-c",
      "import time; print('sleeping'); time.sleep(30)",
    ],
    timeoutMs: 3_000,
  });
  console.log("Timeout", timeout);
  assert.equal(timeout.stdout.trim(), "sleeping");
  assert.equal(timeout.timedOut, true);
} finally {
  await rmdir(workspaceDir);
}
