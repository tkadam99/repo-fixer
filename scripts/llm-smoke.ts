import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, LlmError } from "@repo-fixer/llm";
import type { LlmClient, Message, ToolDef } from "@repo-fixer/llm";

const startedAt = performance.now();
let calls = 0;
let passed = 0;
let client: LlmClient | undefined;
let cacheDir: string | undefined;

const privateValues = [process.env.LLM_API_KEY, process.env.LLM_MODEL]
  .map((value) => value?.trim())
  .filter((value): value is string => Boolean(value))
  .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])
  .sort((a, b) => b.length - a.length);

function print(line: string) {
  console.log(
    privateValues.reduce(
      (safe, value) => safe.replaceAll(value, "[redacted]"),
      line,
    ),
  );
}

function errorDetails(error: unknown) {
  if (error instanceof LlmError) {
    return {
      message: error.message,
      status: error.status ?? null,
      retryable: error.retryable,
    };
  }
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: "UnknownError", message: "An unexpected value was thrown" };
}

async function check<T>(number: number, name: string, run: () => Promise<T>) {
  try {
    const result = await run();
    passed++;
    print(`PASS check ${number}: ${name}`);
    return result;
  } catch (error) {
    print(
      `FAIL check ${number}: ${name} - ${JSON.stringify(errorDetails(error))}`,
    );
  }
}

function complete(
  currentClient: LlmClient,
  request: Parameters<LlmClient["complete"]>[0],
) {
  calls++;
  return currentClient.complete(request);
}

function requireText(text: string) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Expected non-empty text");
  }
}

const tools: ToolDef[] = [
  {
    name: "get_time",
    description: "Get the current time",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
];
const timeQuestion: Message = {
  role: "user",
  content: "What time is it? Use the tool.",
};

await check(1, "plain text and cache", async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "repo-fixer-llm-smoke-"));
  client = createClient({
    env: {
      ...process.env,
      LLM_CACHE_DIR: cacheDir,
      LLM_CACHE_MODE: "readwrite",
    },
  });
  const request = {
    messages: [{ role: "user" as const, content: "Say hello in five words." }],
  };
  const { text, finishReason, usage, latencyMs, totalMs, cached } =
    await complete(client, request);
  print(
    JSON.stringify({
      text,
      finishReason,
      usage,
      latencyMs: Math.round(latencyMs),
      totalMs: Math.round(totalMs),
      cached,
    }),
  );
  requireText(text);
  const replay = await complete(client, request);
  print(
    JSON.stringify({
      cached: replay.cached,
      latencyMs: Math.round(replay.latencyMs),
      totalMs: Math.round(replay.totalMs),
    }),
  );
  if (cached || !replay.cached || replay.text !== text) {
    throw new Error(
      "Expected a cache miss followed by a hit for the same prompt",
    );
  }
});

const exchange = await check(2, "tool call", async () => {
  if (!client) throw new Error("Client setup failed in check 1");
  const { text, toolCalls } = await complete(client, {
    messages: [timeQuestion],
    tools,
  });
  print(
    JSON.stringify(
      toolCalls.map((call) => ({
        id: call.id,
        name: call.name,
        argumentKeys: Object.keys(call.arguments),
        hasExtraContent: call.extraContent !== undefined,
      })),
    ),
  );
  const validCall = toolCalls.some(
    (call) =>
      call.name === "get_time" &&
      call.parseError === undefined &&
      typeof call.id === "string" &&
      Boolean(call.id.trim()) &&
      typeof call.arguments === "object" &&
      call.arguments !== null &&
      !Array.isArray(call.arguments),
  );
  if (!validCall) throw new Error("Expected a valid get_time tool call");
  return { client, text, toolCalls };
});

if (exchange) {
  await check(3, "tool round trip", async () => {
    const { text, finishReason } = await complete(exchange.client, {
      messages: [
        timeQuestion,
        {
          role: "assistant",
          content: exchange.text,
          toolCalls: exchange.toolCalls,
        },
        {
          role: "tool",
          toolCallId: exchange.toolCalls[0].id,
          content: "The time is 12:00 UTC",
        },
      ],
      tools,
    });
    print(JSON.stringify({ text, finishReason }));
    requireText(text);
  });
} else {
  print("FAIL check 3: tool round trip - skipped because check 2 failed");
}

await check(4, "error path", async () => {
  const invalidModelClient = createClient({
    env: {
      ...process.env,
      LLM_MODEL: "model-that-does-not-exist",
      LLM_CACHE_MODE: "off",
    },
  });
  try {
    await complete(invalidModelClient, {
      messages: [{ role: "user", content: "Hello" }],
    });
  } catch (error) {
    if (!(error instanceof LlmError) || error.retryable) throw error;
    print(JSON.stringify(errorDetails(error)));
    return;
  }
  throw new Error("Expected a non-retryable LlmError for the invalid model");
});

if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
print(
  `Client calls: ${calls}. Total wall time: ${Math.round(performance.now() - startedAt)} ms.`,
);
process.exitCode = passed === 4 ? 0 : 1;
