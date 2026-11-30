import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

export function useTemporaryWorkingDirectory() {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "repo-fixer-llm-test-"));
  });

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  return () => directory;
}
