import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { LlmError } from "./errors.js";
import type {
  CompleteRequest,
  CompleteResponse,
  LlmProvider,
  ToolCall,
} from "./types.js";

type ProviderResponse = Awaited<ReturnType<LlmProvider["complete"]>>;
const schemaVersion = 1;

export function cacheKey(
  provider: string,
  request: CompleteRequest,
  namespace?: string,
): string {
  const { model, messages, tools, temperature, maxTokens } = request;
  const canonical = JSON.stringify(
    {
      provider,
      model,
      messages,
      tools,
      temperature: temperature ?? 0,
      maxTokens,
      ...(namespace && { namespace }),
    },
    (_key, value: unknown) => {
      if (!isRecord(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    },
  );
  return createHash("sha256").update(canonical).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolCall(value: unknown): value is ToolCall {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    isRecord(value.arguments) &&
    (value.parseError === undefined || typeof value.parseError === "string") &&
    (value.rawArguments === undefined ||
      typeof value.rawArguments === "string") &&
    (value.extraContent === undefined || isRecord(value.extraContent))
  );
}

function isProviderResponse(value: unknown): value is ProviderResponse {
  return (
    isRecord(value) &&
    value.schemaVersion === schemaVersion &&
    typeof value.model === "string" &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.text === "string" &&
    Array.isArray(value.toolCalls) &&
    value.toolCalls.every(isToolCall) &&
    (value.finishReason === "stop" ||
      value.finishReason === "tool_calls" ||
      value.finishReason === "length" ||
      value.finishReason === "other") &&
    isRecord(value.usage) &&
    typeof value.usage.inputTokens === "number" &&
    typeof value.usage.outputTokens === "number" &&
    typeof value.latencyMs === "number"
  );
}

function cacheError(message: string) {
  return new LlmError(message, { retryable: false });
}

export function resolveCacheDirectory(
  cwd: string,
  configuredPath?: string,
): string {
  const path = configuredPath?.trim() || join("cache", "llm");
  if (isAbsolute(path)) return resolve(path);

  let directory = cwd;
  while (true) {
    try {
      const manifest: unknown = JSON.parse(
        readFileSync(join(directory, "package.json"), "utf8"),
      );
      if (isRecord(manifest) && Object.hasOwn(manifest, "workspaces"))
        return resolve(directory, path);
    } catch {
      // A missing or unreadable manifest does not identify a workspace root.
    }
    const parent = dirname(directory);
    if (parent === directory) return resolve(cwd, path);
    directory = parent;
  }
}

export function createDiskCache(env: NodeJS.ProcessEnv) {
  const mode = env.LLM_CACHE_MODE?.trim() || "readwrite";
  if (mode !== "readwrite" && mode !== "readonly" && mode !== "off") {
    throw cacheError("LLM_CACHE_MODE must be readwrite, readonly, or off.");
  }
  const cacheDir = resolveCacheDirectory(process.cwd(), env.LLM_CACHE_DIR);
  const apiKey = env.LLM_API_KEY?.trim();

  return {
    mode,
    async read(key: string): Promise<ProviderResponse | undefined> {
      try {
        const value: unknown = JSON.parse(
          await readFile(join(cacheDir, `${key}.json`), "utf8"),
        );
        if (isProviderResponse(value)) {
          const { text, toolCalls, finishReason, usage, latencyMs } = value;
          return { text, toolCalls, finishReason, usage, latencyMs };
        }
      } catch (error) {
        if (
          !(error instanceof SyntaxError) &&
          (!isRecord(error) || error.code !== "ENOENT")
        ) {
          throw cacheError("Could not read the LLM cache entry.");
        }
      }
    },
    async write(key: string, model: string, response: ProviderResponse) {
      const { text, toolCalls, finishReason, usage, latencyMs } = response;
      const json = JSON.stringify({
        schemaVersion,
        createdAt: new Date().toISOString(),
        model,
        text,
        toolCalls,
        finishReason,
        usage,
        latencyMs,
      });
      // Keep the complete response intact, including opaque provider metadata.
      // A response that echoes the credential cannot be cached.
      if (
        apiKey &&
        (json.includes(apiKey) ||
          json.includes(JSON.stringify(apiKey).slice(1, -1)))
      )
        return;

      const temporary = join(cacheDir, `${key}.${randomUUID()}.tmp`);
      try {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        await writeFile(temporary, json, { flag: "wx", mode: 0o600 });
        await rename(temporary, join(cacheDir, `${key}.json`));
      } catch {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw cacheError("Could not write the LLM cache entry.");
      }
    },
    async logUsage(
      model: string,
      totalMs: number,
      response?: CompleteResponse,
    ) {
      const entry = {
        timestamp: new Date().toISOString(),
        model: apiKey ? model.replaceAll(apiKey, "[redacted]") : model,
        inputTokens: response?.usage.inputTokens ?? 0,
        outputTokens: response?.usage.outputTokens ?? 0,
        latencyMs: response?.latencyMs ?? 0,
        cached: response?.cached ?? false,
        outcome: response ? (response.cached ? "hit" : "miss") : "error",
        totalMs: Math.round(totalMs),
        costUsd: 0,
      };
      try {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        await appendFile(
          join(cacheDir, "usage.jsonl"),
          `${JSON.stringify(entry)}\n`,
          { mode: 0o600 },
        );
      } catch {
        throw cacheError("Could not append to the LLM usage log.");
      }
    },
  };
}
