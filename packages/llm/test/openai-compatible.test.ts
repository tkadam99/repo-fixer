import { afterEach, expect, test, vi } from "vitest";
import { createClient, LlmError } from "../src/index.js";

const key = "test-key-do-not-expose";
const env = {
  LLM_PROVIDER: "openai",
  LLM_API_KEY: key,
  LLM_MODEL: "test-model",
};

function successResponse() {
  return Response.json({
    choices: [{ finish_reason: "stop", message: { content: "ok" } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("converts tool definitions, assistant calls, and tool replies", async () => {
  const tool = {
    name: "lookup",
    description: "Look up a value",
    parameters: { type: "object" },
  };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    Response.json({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [
              {
                id: "good",
                type: "function",
                function: { name: "lookup", arguments: '{"id":1}' },
              },
              {
                id: "bad",
                type: "function",
                function: { name: "lookup", arguments: "{bad" },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const result = await createClient({ env }).complete({
    messages: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "previous", name: "lookup", arguments: { id: 2 } }],
      },
      { role: "tool", content: "found", toolCallId: "previous" },
    ],
    tools: [tool],
    maxTokens: 32,
  });

  const [url, request] = fetch.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/chat/completions");
  expect(request?.headers).toMatchObject({ Authorization: `Bearer ${key}` });
  expect(JSON.parse(String(request?.body))).toEqual({
    model: "test-model",
    messages: [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "previous",
            type: "function",
            function: { name: "lookup", arguments: '{"id":2}' },
          },
        ],
      },
      { role: "tool", content: "found", tool_call_id: "previous" },
    ],
    tools: [{ type: "function", function: tool }],
    temperature: 0,
    max_tokens: 32,
  });
  expect(result).toMatchObject({
    text: "",
    toolCalls: [
      { id: "good", name: "lookup", arguments: { id: 1 } },
      {
        id: "bad",
        name: "lookup",
        arguments: {},
        parseError: expect.any(String),
        rawArguments: "{bad",
      },
    ],
    finishReason: "tool_calls",
    usage: { inputTokens: 12, outputTokens: 7 },
  });
});

test("does not read the HTTP error body with debugging off or retry a 400", async () => {
  const response = Response.json({ error: { message: key } }, { status: 400 });
  const readJson = vi.spyOn(response, "json");
  const readText = vi.spyOn(response, "text");
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetch);

  const error = await createClient({ env })
    .complete({ messages: [] })
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(LlmError);
  expect(error).toMatchObject({
    status: 400,
    retryable: false,
    message: expect.stringContaining("LLM provider"),
  });
  expect(String(error)).not.toContain(key);
  expect(readJson).not.toHaveBeenCalled();
  expect(readText).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(["2", "Mon, 30 Nov 2026 15:00:02 GMT"])(
  "honors the Retry-After header %s",
  async (header) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "performance"] });
    vi.setSystemTime(new Date("2026-11-30T15:00:00Z"));
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "Retry-After": header } }),
      )
      .mockResolvedValueOnce(successResponse());
    vi.stubGlobal("fetch", fetch);

    const completion = createClient({ env }).complete({ messages: [] });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(completion).resolves.toMatchObject({ text: "ok" });
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

test("uses a custom HTTPS base URL and max token field", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(successResponse());
  vi.stubGlobal("fetch", fetch);
  const client = createClient({
    env: {
      ...env,
      LLM_PROVIDER: "openai-compatible",
      LLM_BASE_URL: "https://provider.example/api/v1///",
      LLM_MAX_TOKENS_PARAM: "max_completion_tokens",
    },
  });

  await client.complete({ messages: [], maxTokens: 23 });
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe("https://provider.example/api/v1/chat/completions");
  expect(JSON.parse(String(options?.body))).toEqual({
    model: "test-model",
    messages: [],
    temperature: 0,
    max_completion_tokens: 23,
  });
});

test.each(["localhost", "127.0.0.1"])(
  "allows HTTP on %s without a key",
  async (host) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(successResponse());
    vi.stubGlobal("fetch", fetch);
    const base = `http://${host}:8080/v1`;
    const client = createClient({
      env: { LLM_BASE_URL: base, LLM_MODEL: "local-model" },
    });

    await client.complete({ messages: [] });
    expect(fetch).toHaveBeenCalledWith(
      `${base}/chat/completions`,
      expect.objectContaining({
        headers: { "Content-Type": "application/json" },
      }),
    );
  },
);

test.each([
  "http://provider.example/v1",
  "ftp://localhost/v1",
  `https://user:${key}@provider.example`,
])("rejects an invalid base URL without echoing it", (baseUrl) => {
  expect(() =>
    createClient({ env: { ...env, LLM_BASE_URL: baseUrl } }),
  ).toThrow(LlmError);
  expect(() =>
    createClient({ env: { ...env, LLM_BASE_URL: baseUrl } }),
  ).toThrow(/^LLM_BASE_URL must be.*\.$/);
});

test("requires a key on remote HTTPS and rejects unknown providers", () => {
  expect(() =>
    createClient({ env: { LLM_BASE_URL: "https://provider.example" } }),
  ).toThrow("Set LLM_API_KEY");
  expect(() =>
    createClient({ env: { ...env, LLM_PROVIDER: "other" } }),
  ).toThrow("Unsupported LLM_PROVIDER");
});

test.each(["fetch", "response body"])("retries a %s timeout", async (phase) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  vi.spyOn(Math, "random").mockReturnValue(0);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("Timed out", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async (_url, init) => {
      const untilAbort = () =>
        new Promise<never>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      if (phase === "fetch") return untilAbort();
      const response = successResponse();
      vi.spyOn(response, "json").mockImplementation(untilAbort);
      return response;
    })
    .mockResolvedValueOnce(successResponse());
  vi.stubGlobal("fetch", fetch);

  const completion = createClient({
    env: { ...env, LLM_TIMEOUT_MS: "20" },
  }).complete({ messages: [] });
  await vi.advanceTimersByTimeAsync(269);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(completion).resolves.toMatchObject({
    text: "ok",
    latencyMs: 0,
    totalMs: 270,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(timeout.mock.calls).toEqual([[20], [20]]);
});

test("retries a network failure and measures only the successful fetch and parse", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  vi.spyOn(Math, "random").mockReturnValue(0);
  const response = successResponse();
  const json = response.json.bind(response);
  vi.spyOn(response, "json").mockImplementation(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    return json();
  });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new TypeError(`Authorization: Bearer ${key}`))
    .mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return response;
    });
  vi.stubGlobal("fetch", fetch);

  const completion = createClient({ env }).complete({ messages: [] });
  await vi.advanceTimersByTimeAsync(265);
  await expect(completion).resolves.toMatchObject({
    text: "ok",
    latencyMs: 15,
    totalMs: 265,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("omits the transport error details and cause after exhausting retries", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValue(new TypeError(`Authorization: Bearer ${key}`));
  vi.stubGlobal("fetch", fetch);

  const completion = createClient({ env })
    .complete({ messages: [] })
    .catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  const error = await completion;
  expect(error).toBeInstanceOf(LlmError);
  expect(error).toMatchObject({
    message: "Could not reach the LLM provider.",
    retryable: true,
  });
  expect(error).not.toHaveProperty("cause");
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("includes a redacted debug message capped at 300 characters", async () => {
  const detail = `Bad input ${key} ${key} ${"x".repeat(300)}`;
  const response = Response.json(
    { error: { message: detail } },
    { status: 400 },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>().mockResolvedValue(response),
  );

  const error = await createClient({ env: { ...env, LLM_DEBUG_ERRORS: "1" } })
    .complete({ messages: [] })
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(LlmError);
  expect(String(error)).not.toContain(key);
  expect(String(error)).toContain(
    `Bad input [redacted] [redacted] ${"x".repeat(268)}`,
  );
  expect(String(error)).not.toContain("x".repeat(269));
});
