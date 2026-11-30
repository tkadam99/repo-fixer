import { expect, test } from "vitest";
import { LlmError } from "../src/index.js";

test("LlmError preserves HTTP and retry metadata", () => {
  const cause = new Error("Request failed");
  const error = new LlmError("Rate limit exceeded", {
    status: 429,
    retryable: true,
    retryAfterMs: 500,
    cause,
  });

  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    name: "LlmError",
    status: 429,
    retryable: true,
    retryAfterMs: 500,
  });
  expect(error.cause).toBe(cause);
});
