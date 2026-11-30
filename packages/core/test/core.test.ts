import { expect, test } from "vitest";
import type { TaskSpec } from "../src/index.js";

test("defines the supported task languages", () => {
  const language = "python" satisfies TaskSpec["language"];

  expect(language).toBe("python");
});
