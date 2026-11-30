import { vi } from "vitest";
import type { LlmProvider } from "../src/index.js";

type Result = Awaited<ReturnType<LlmProvider["complete"]>>;

export function fakeProvider(...script: (Result | Error)[]) {
  return {
    complete: vi.fn<LlmProvider["complete"]>().mockImplementation(async () => {
      const next = script.shift();
      if (next === undefined) throw new Error("Fake provider script exhausted");
      if (next instanceof Error) throw next;
      return next;
    }),
  };
}
