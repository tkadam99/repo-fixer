import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { runInSandbox } from "../src/sandbox.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const spawnMock = vi.mocked(spawn);
const options = {
  language: "python" as const,
  workspaceDir: "workspace,with a comma",
  command: ["python", "-c", "print('a; b')"],
  timeoutMs: 1_000,
  memoryMb: 128,
  cpus: 0.5,
  pidsLimit: 32,
};

function mockChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  spawnMock.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

afterEach(() => {
  vi.useRealTimers();
  spawnMock.mockReset();
});

test("captures the end of both streams when tail capture is requested", async () => {
  const child = mockChild();
  const result = runInSandbox({
    ...options,
    maxOutputChars: 4,
    captureTail: true,
  });
  child.stdout.write("abc");
  child.stdout.write("def");
  child.stderr.write("abcdef");
  child.emit("close", 1);
  await expect(result).resolves.toMatchObject({
    stdout: "cdef",
    stderr: "cdef",
    exitCode: 1,
  });
});

test("runs Docker with isolation limits and captures capped output from both streams", async () => {
  const child = mockChild();
  const result = runInSandbox({ ...options, maxOutputChars: 4 });
  const [executable, args] = spawnMock.mock.calls[0];
  const flags = args as string[];
  expect(executable).toBe("docker");
  expect(flags).toEqual(
    expect.arrayContaining([
      "run",
      "--rm",
      "--network",
      "none",
      "128m",
      "0.5",
      "32",
      "--read-only",
      "--tmpfs",
      "ALL",
      "no-new-privileges",
      "sandbox:sandbox",
    ]),
  );
  expect(flags[flags.indexOf("--mount") + 1]).toMatch(
    /source=.*workspace,with a comma",target=\/workspace,readonly,bind-recursive=disabled$/,
  );
  expect(flags.slice(-5)).toEqual([
    "--entrypoint",
    "python",
    "repo-fixer-python",
    "-c",
    "print('a; b')",
  ]);

  child.stdout.write("abcd");
  child.stdout.write("ignored");
  child.stderr.write("abcdef");
  child.emit("close", 7);
  await expect(result).resolves.toMatchObject({
    exitCode: 7,
    stdout: "abcd",
    stderr: "abcd",
    timedOut: false,
  });
});

test("kills the named container when the deadline expires", async () => {
  vi.useFakeTimers();
  const child = mockChild();
  const kill = mockChild();
  const result = runInSandbox(options);
  const flags = spawnMock.mock.calls[0][1] as string[];
  const name = flags[flags.indexOf("--name") + 1];

  await vi.advanceTimersByTimeAsync(options.timeoutMs);
  expect(spawnMock.mock.calls[1].slice(0, 2)).toEqual([
    "docker",
    ["kill", name],
  ]);
  kill.emit("close", 0);
  child.emit("close", 137);

  await expect(result).resolves.toMatchObject({
    exitCode: 137,
    timedOut: true,
  });
  expect(child.kill).not.toHaveBeenCalled();
});

test.each([undefined, "test-suite"])(
  "adds the Docker label only when requested (%s)",
  async (containerLabel) => {
    const child = mockChild();
    const result = runInSandbox(
      containerLabel === undefined ? options : { ...options, containerLabel },
    );
    child.emit("close", 0);
    await result;

    const flags = spawnMock.mock.calls[0][1] as string[];
    if (containerLabel === undefined) {
      expect(flags).not.toContain("--label");
    } else {
      const index = flags.indexOf("--label");
      expect(index).toBeGreaterThan(0);
      expect(flags[index + 1]).toBe(`repo-fixer-run=${containerLabel}`);
    }
  },
);

test("rejects an unlimited PID setting before spawning Docker", async () => {
  await expect(runInSandbox({ ...options, pidsLimit: -1 })).rejects.toThrow(
    RangeError,
  );
  expect(spawnMock).not.toHaveBeenCalled();
});
