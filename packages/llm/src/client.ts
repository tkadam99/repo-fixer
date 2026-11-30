import { cacheKey, createDiskCache } from "./cache.js";
import { LlmError } from "./errors.js";
import {
  createOpenAICompatibleProvider,
  readBaseUrl,
} from "./openai-compatible.js";
import { rateLimitProvider } from "./rate-limit.js";
import type {
  CompleteRequest,
  CompleteResponse,
  LlmProvider,
} from "./types.js";

export interface ClientConfig {
  env?: NodeJS.ProcessEnv;
  provider?: LlmProvider;
  model?: string;
}

export interface LlmClient {
  complete(
    req: Omit<CompleteRequest, "model"> & { model?: string },
  ): Promise<CompleteResponse>;
}

export function createClient(config: ClientConfig = {}): LlmClient {
  const env = config.env ?? process.env;
  const providerName =
    env.LLM_PROVIDER?.trim().toLowerCase() || "openai-compatible";
  if (providerName !== "openai-compatible" && providerName !== "openai") {
    throw new LlmError(
      "Unsupported LLM_PROVIDER. Use openai-compatible or openai.",
      {
        retryable: false,
      },
    );
  }
  const cache = createDiskCache(env);
  const provider =
    cache.mode === "readonly"
      ? undefined
      : rateLimitProvider(
          config.provider ?? createOpenAICompatibleProvider(env),
          env,
        );
  const providerIdentity =
    cache.mode === "off"
      ? ""
      : JSON.stringify({
          name: "openai-compatible",
          endpoint: readBaseUrl(env.LLM_BASE_URL).endpoint,
          maxTokensParam: env.LLM_MAX_TOKENS_PARAM?.trim() || "max_tokens",
        });
  const defaultModel = config.model ?? env.LLM_MODEL;
  const namespace = env.LLM_CACHE_NAMESPACE?.trim();

  return {
    async complete(req) {
      const model = (req.model ?? defaultModel)?.trim();
      const startedAt = performance.now();
      let result: CompleteResponse | undefined;
      try {
        if (!model)
          throw new LlmError("Set LLM_MODEL or supply a model.", {
            retryable: false,
          });
        const request = { ...req, model, temperature: req.temperature ?? 0 };
        const key =
          cache.mode === "off"
            ? undefined
            : cacheKey(providerIdentity, request, namespace);
        let cached: Awaited<ReturnType<typeof cache.read>>;
        if (key !== undefined) {
          try {
            cached = await cache.read(key);
          } catch {
            // An unreadable entry is a cache miss.
          }
        }

        if (cached) {
          result = {
            ...cached,
            latencyMs: 0,
            totalMs: performance.now() - startedAt,
            cached: true,
          };
        } else {
          if (!provider)
            throw new LlmError("LLM cache miss in readonly mode.", {
              retryable: false,
            });
          const response = await provider.complete(request);
          if (key !== undefined) {
            try {
              await cache.write(key, model, response);
            } catch {
              // A provider completion can still be returned if the cache write fails.
            }
          }
          result = {
            ...response,
            totalMs: performance.now() - startedAt,
            cached: false,
          };
        }
        return result;
      } finally {
        try {
          await cache.logUsage(
            model ?? "",
            result?.totalMs ?? performance.now() - startedAt,
            result,
          );
        } catch {
          // Logging must not replace the completion or its original error.
        }
      }
    },
  };
}
