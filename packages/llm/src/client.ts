import { LlmError } from "./errors.js";
import { createOpenAICompatibleProvider } from "./openai-compatible.js";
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
  const provider = rateLimitProvider(
    config.provider ?? createOpenAICompatibleProvider(env),
    env,
  );
  const defaultModel = config.model ?? env.LLM_MODEL;

  return {
    async complete(req) {
      const model = (req.model ?? defaultModel)?.trim();
      if (!model)
        throw new LlmError("Set LLM_MODEL or supply a model.", {
          retryable: false,
        });
      const startedAt = performance.now();
      const response = await provider.complete({
        ...req,
        model,
        temperature: req.temperature ?? 0,
      });
      return {
        ...response,
        cached: false,
        totalMs: performance.now() - startedAt,
      };
    },
  };
}
