import { expect, test } from "vitest";
import { defaultPrompt, getPrompt, prompts } from "../src/index.js";

const v1Text = [
  "Fix a bug in a Python project from the issue description.",
  "Use the tools to list, read, and search files and to edit source files. Never edit tests or pytest.ini.",
  "Search and read before editing. Make the smallest change that fixes the reported behavior.",
  "Copy old_string exactly as it appears in the file, without line-number prefixes.",
  "Call submit when finished. If you cannot find the cause, say so and submit nothing.",
].join("\n");

test("preserves the exact v1 prompt as the default", () => {
  expect(prompts.v1).toEqual({ version: "v1", text: v1Text });
  expect(defaultPrompt).toBe(prompts.v1);
});

test("adds only the test-reading instruction before the final line in v2", () => {
  const lines = v1Text.split("\n");
  lines.splice(
    -1,
    0,
    "Reading the tests shows what the code is expected to do; read them when the issue is unclear.",
  );
  expect(prompts.v2).toEqual({ version: "v2", text: lines.join("\n") });
});

test("adds only the test-running instruction before the final line in v3", () => {
  const lines = v1Text.split("\n");
  lines.splice(
    -1,
    0,
    "After editing, call run_tests to check your change, and fix any failures it reports.",
  );
  expect(prompts.v3).toEqual({ version: "v3", text: lines.join("\n") });
});

test.each(["v1", "v2", "v3"] as const)("looks up the %s prompt", (version) => {
  expect(getPrompt(version)).toBe(prompts[version]);
});

test("rejects an unknown version with the fixed error message", () => {
  expect(() => getPrompt("v4")).toThrow(/^Unknown prompt version "v4"$/);
});
