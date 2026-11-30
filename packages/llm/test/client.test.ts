import { afterEach, expect, test, vi } from "vitest";
import { createClient, LlmError } from "../src/index.js";
import { fakeProvider } from "./fake-provider.js";
import { useTemporaryWorkingDirectory } from "./temporary-working-directory.js";

const result = {
  text: "ok",
  toolCalls: [],
  usage: { inputTokens: 1, outputTokens: 1 },
  finishReason: "stop" as const,
  latencyMs: 15,
};
const cacheDirectory = useTemporaryWorkingDirectory();
const env = {
  LLM_MODEL: "test-model",
  LLM_CACHE_MODE: "off",
  get LLM_CACHE_DIR() {
    return cacheDirectory();
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test.each([
  ["LLM_REQUESTS_PER_MINUTE", 60_000],
  ["LLM_REQUESTS_PER_DAY", 86_400_000],
])("queues requests when %s is exhausted", async (limit, periodMs) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  const provider = fakeProvider(result, result, result);
  const client = createClient({ provider, env: { ...env, [limit]: "1" } });
  const first = client.complete({
    messages: [{ role: "user", content: "first" }],
  });
  const second = client.complete({
    messages: [{ role: "user", content: "second" }],
  });
  const third = client.complete({
    messages: [{ role: "user", content: "third" }],
  });

  await expect(first).resolves.toMatchObject({ ...result, cached: false });
  await vi.advanceTimersByTimeAsync(periodMs - 1);
  expect(provider.complete).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(second).resolves.toMatchObject({
    latencyMs: 15,
    totalMs: periodMs,
  });
  expect(provider.complete).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(periodMs);
  await third;
  expect(
    provider.complete.mock.calls.map(
      ([request]) => request.messages[0].content,
    ),
  ).toEqual(["first", "second", "third"]);
});

test("retries a 429 after Retry-After and then succeeds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  const provider = fakeProvider(
    new LlmError("Rate limited", {
      status: 429,
      retryable: true,
      retryAfterMs: 2_000,
    }),
    result,
  );
  const client = createClient({ provider, env });
  const completion = client.complete({ messages: [] });

  await vi.advanceTimersByTimeAsync(1_999);
  expect(provider.complete).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(completion).resolves.toMatchObject({
    ...result,
    totalMs: 2_000,
  });
  expect(provider.complete).toHaveBeenCalledTimes(2);
  expect(provider.complete).toHaveBeenLastCalledWith({
    messages: [],
    model: "test-model",
    temperature: 0,
  });
});

test("does not retry errors marked non-retryable even with a 503 status", async () => {
  const failure = new LlmError("Bad request", {
    status: 503,
    retryable: false,
  });
  const provider = fakeProvider(failure, result);
  const client = createClient({ provider, env });

  await expect(client.complete({ messages: [] })).rejects.toBe(failure);
  expect(provider.complete).toHaveBeenCalledTimes(1);
});

test("backs off with jitter and stops after five 5xx attempts", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const failure = new LlmError("Unavailable", { status: 503, retryable: true });
  const provider = fakeProvider(
    failure,
    failure,
    failure,
    failure,
    failure,
    result,
  );
  const client = createClient({ provider, env });
  const check = expect(client.complete({ messages: [] })).rejects.toBe(failure);

  for (const [index, ms] of [375, 750, 1_500, 3_000].entries()) {
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(provider.complete).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
  }

  await check;
  expect(provider.complete).toHaveBeenCalledTimes(5);
});
