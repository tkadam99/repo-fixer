import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { cacheKey, resolveCacheDirectory } from "../src/cache.js";
import { createClient } from "../src/index.js";
import type { CompleteRequest } from "../src/index.js";
import { fakeProvider } from "./fake-provider.js";
import { useTemporaryWorkingDirectory } from "./temporary-working-directory.js";

const cacheDirectory = useTemporaryWorkingDirectory();

function cacheEnv(): NodeJS.ProcessEnv {
  return { LLM_CACHE_DIR: cacheDirectory() };
}

const request: CompleteRequest = {
  model: "test-model",
  messages: [{ role: "user", content: "Hello" }],
};
const response = {
  text: "Hello!",
  toolCalls: [
    {
      id: "time",
      name: "get_time",
      arguments: {},
      extraContent: { provider: { opaque: "test-signature" } },
    },
  ],
  finishReason: "tool_calls" as const,
  usage: { inputTokens: 10, outputTokens: 5 },
  latencyMs: 45,
};

async function entryFiles() {
  return (await readdir(cacheDirectory())).filter((file) =>
    file.endsWith(".json"),
  );
}

async function usageRows() {
  const log = await readFile(join(cacheDirectory(), "usage.jsonl"), "utf8");
  return log
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("hashes nested properties in canonical order while preserving array order", () => {
  const first = {
    ...request,
    tools: [
      {
        name: "lookup",
        description: "Lookup",
        parameters: {
          properties: { id: { type: "string", description: "Identifier" } },
          required: ["id", "other"],
        },
      },
    ],
  };
  const reordered = {
    tools: [
      {
        parameters: {
          required: ["id", "other"],
          properties: { id: { description: "Identifier", type: "string" } },
        },
        description: "Lookup",
        name: "lookup",
      },
    ],
    messages: [{ content: "Hello", role: "user" as const }],
    model: request.model,
    temperature: 0,
  };
  const key = cacheKey("provider", first);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(cacheKey("provider", reordered)).toBe(key);
  expect(cacheKey("another-provider", first)).not.toBe(key);
  reordered.tools[0].parameters.required.reverse();
  expect(cacheKey("provider", reordered)).not.toBe(key);
});

test("persists a miss and serves the same response offline from a new client", async () => {
  const provider = fakeProvider(response);
  const cacheDir = cacheDirectory();
  const env = cacheEnv();
  await expect(
    createClient({ provider, env }).complete(request),
  ).resolves.toMatchObject({ ...response, cached: false });

  const [file] = await entryFiles();
  expect(file).toMatch(/^[a-f0-9]{64}\.json$/);
  expect(JSON.parse(await readFile(join(cacheDir, file), "utf8"))).toEqual({
    ...response,
    schemaVersion: 1,
    createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    model: request.model,
  });
  await expect(
    createClient({ env: { ...env, LLM_CACHE_MODE: "readonly" } }).complete(
      request,
    ),
  ).resolves.toMatchObject({
    ...response,
    cached: true,
    latencyMs: 0,
  });
  expect(provider.complete).toHaveBeenCalledTimes(1);
  expect(await usageRows()).toEqual([
    {
      timestamp: expect.any(String),
      model: request.model,
      ...response.usage,
      latencyMs: 45,
      cached: false,
      outcome: "miss",
      totalMs: expect.any(Number),
      costUsd: 0,
    },
    {
      timestamp: expect.any(String),
      model: request.model,
      ...response.usage,
      latencyMs: 0,
      cached: true,
      outcome: "hit",
      totalMs: expect.any(Number),
      costUsd: 0,
    },
  ]);
  expect((await readdir(cacheDir)).sort()).toEqual(
    [file, "usage.jsonl"].sort(),
  );
  expect(
    (await usageRows()).every((row) => Number.isInteger(row.totalMs)),
  ).toBe(true);
});

test("fails on a readonly miss without calling the provider", async () => {
  const provider = fakeProvider(response);
  const client = createClient({
    provider,
    env: { ...cacheEnv(), LLM_CACHE_MODE: "readonly" },
  });

  await expect(client.complete(request)).rejects.toMatchObject({
    message: "LLM cache miss in readonly mode.",
    retryable: false,
  });
  expect(provider.complete).not.toHaveBeenCalled();
  expect(await readdir(cacheDirectory())).toEqual(["usage.jsonl"]);
  expect(await usageRows()).toEqual([
    {
      timestamp: expect.any(String),
      model: request.model,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
      totalMs: expect.any(Number),
      cached: false,
      outcome: "error",
      costUsd: 0,
    },
  ]);
});

test("never writes the API key or headers and skips a response that echoes the key", async () => {
  const key = "secret-test-api-key";
  const env = { ...cacheEnv(), LLM_API_KEY: key };
  const provider = fakeProvider(response, {
    ...response,
    text: `Bearer ${key}`,
  });
  const client = createClient({ provider, env });

  await client.complete({
    ...request,
    messages: [{ role: "user", content: `Authorization: Bearer ${key}` }],
  });
  await client.complete({ ...request, model: `model-with-${key}` });

  const cacheDir = cacheDirectory();
  const files = await entryFiles();
  expect(files).toHaveLength(1);
  const stored = await readFile(join(cacheDir, files[0]), "utf8");
  expect(stored).not.toContain(key);
  expect(stored).not.toContain("Authorization");
  expect(await readFile(join(cacheDir, "usage.jsonl"), "utf8")).not.toContain(
    key,
  );
});

test("off mode only writes usage and calls the provider for each completion", async () => {
  const provider = fakeProvider(response, response);
  const client = createClient({
    provider,
    env: { ...cacheEnv(), LLM_CACHE_MODE: "off" },
  });

  await expect(client.complete(request)).resolves.toMatchObject({
    cached: false,
  });
  await expect(client.complete(request)).resolves.toMatchObject({
    cached: false,
  });
  expect(provider.complete).toHaveBeenCalledTimes(2);
  expect(await readdir(cacheDirectory())).toEqual(["usage.jsonl"]);
  expect(await usageRows()).toHaveLength(2);
});

test("includes only non-empty namespaces in the cache key", () => {
  const key = cacheKey("provider", request);
  expect(cacheKey("provider", request, "")).toBe(key);
  expect(cacheKey("provider", request, "first")).not.toBe(key);
  expect(cacheKey("provider", request, "first")).not.toBe(
    cacheKey("provider", request, "second"),
  );
});

test.each<Partial<CompleteRequest>>([
  { model: "different-model" },
  { temperature: 0.5 },
  { maxTokens: 10 },
  { messages: [{ role: "user", content: "Different prompt" }] },
  {
    tools: [
      {
        name: "lookup",
        description: "Look up",
        parameters: { type: "object" },
      },
    ],
  },
])("changes the key for %j", (change) => {
  expect(cacheKey("provider", { ...request, ...change })).not.toBe(
    cacheKey("provider", request),
  );
});

test("resolves relative cache paths at the nearest workspace manifest", async () => {
  const outer = cacheDirectory();
  const workspace = join(outer, "repo");
  const nested = join(workspace, "packages", "llm");
  await mkdir(nested, { recursive: true });
  await writeFile(
    join(outer, "package.json"),
    JSON.stringify({ workspaces: [] }),
  );
  await writeFile(
    join(workspace, "package.json"),
    JSON.stringify({ workspaces: [] }),
  );
  await writeFile(
    join(nested, "package.json"),
    JSON.stringify({ name: "llm" }),
  );

  expect(resolveCacheDirectory(nested)).toBe(join(workspace, "cache", "llm"));
  expect(resolveCacheDirectory(nested, "custom-cache")).toBe(
    join(workspace, "custom-cache"),
  );
  expect(resolveCacheDirectory(nested, outer)).toBe(outer);
});

test("returns the provider response when the cache path is a regular file", async () => {
  const path = join(cacheDirectory(), "file");
  await writeFile(path, "unchanged");
  const provider = fakeProvider(response);
  const client = createClient({ provider, env: { LLM_CACHE_DIR: path } });

  await expect(client.complete(request)).resolves.toMatchObject({
    ...response,
    cached: false,
  });
  expect(provider.complete).toHaveBeenCalledTimes(1);
  expect(await readFile(path, "utf8")).toBe("unchanged");
});

test("isolates usage log failures on misses, hits, and provider errors", async () => {
  await mkdir(join(cacheDirectory(), "usage.jsonl"));
  const failure = new Error("Provider failed");
  const provider = fakeProvider(response, failure);
  const client = createClient({ provider, env: cacheEnv() });

  await expect(client.complete(request)).resolves.toMatchObject({
    ...response,
    cached: false,
  });
  await expect(client.complete(request)).resolves.toMatchObject({
    text: response.text,
    cached: true,
  });
  await expect(client.complete({ ...request, temperature: 1 })).rejects.toBe(
    failure,
  );
  expect(provider.complete).toHaveBeenCalledTimes(2);
});

test.each([
  ["corrupt JSON", () => "{broken"],
  [
    "wrong schema version",
    (entry: Record<string, unknown>) =>
      JSON.stringify({ ...entry, schemaVersion: 0 }),
  ],
  ...[
    { id: 1 },
    { name: null },
    { arguments: [] },
    { parseError: false },
    { rawArguments: {} },
    { extraContent: [] },
  ].map(
    (invalid) =>
      [
        JSON.stringify(invalid),
        (entry: Record<string, unknown>) =>
          JSON.stringify({
            ...entry,
            toolCalls: [
              response.toolCalls[0],
              { ...response.toolCalls[0], ...invalid },
            ],
          }),
      ] as const,
  ),
] as const)("treats an entry with %s as a miss", async (_label, corrupt) => {
  const replacement = { ...response, text: "Replaced" };
  const provider = fakeProvider(response, replacement);
  const client = createClient({ provider, env: cacheEnv() });
  await client.complete(request);
  const [file] = await entryFiles();
  const path = join(cacheDirectory(), file);
  const entry = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, corrupt(entry));

  await expect(client.complete(request)).resolves.toMatchObject({
    text: "Replaced",
    cached: false,
  });
  expect(provider.complete).toHaveBeenCalledTimes(2);
  expect((await readdir(cacheDirectory())).sort()).toEqual(
    [file, "usage.jsonl"].sort(),
  );
});

test("concurrent identical requests both succeed and leave one valid entry", async () => {
  const provider = fakeProvider(response, response);
  const env = cacheEnv();
  const client = createClient({ provider, env });

  const results = await Promise.all([
    client.complete(request),
    client.complete(request),
  ]);
  expect(results.map(({ text }) => text)).toEqual([
    response.text,
    response.text,
  ]);
  const [file] = await entryFiles();
  expect((await readdir(cacheDirectory())).sort()).toEqual(
    [file, "usage.jsonl"].sort(),
  );
  await expect(
    createClient({ env: { ...env, LLM_CACHE_MODE: "readonly" } }).complete(
      request,
    ),
  ).resolves.toMatchObject({
    text: response.text,
    toolCalls: response.toolCalls,
    cached: true,
  });
  expect(await usageRows()).toHaveLength(3);
});

test("still rejects an invalid cache mode", () => {
  expect(() =>
    createClient({ env: { ...cacheEnv(), LLM_CACHE_MODE: "invalid" } }),
  ).toThrow("LLM_CACHE_MODE must be readwrite, readonly, or off.");
});
