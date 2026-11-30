import { LlmError } from "./errors.js";
import type {
  CompleteRequest,
  LlmProvider,
  Message,
  ToolCall,
} from "./types.js";

function encodeMessage(message: Message) {
  switch (message.role) {
    case "tool":
      return {
        role: message.role,
        content: message.content,
        tool_call_id: message.toolCallId,
      };
    case "assistant":
      return {
        role: message.role,
        content: message.content,
        tool_calls: message.toolCalls?.map((call) => ({
          id: call.id,
          type: "function",
          ...(call.extraContent !== undefined && {
            extra_content: call.extraContent,
          }),
          function: {
            name: call.name,
            arguments: call.rawArguments ?? JSON.stringify(call.arguments),
          },
        })),
      };
    default:
      return { role: message.role, content: message.content };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(reason: string) {
  return new LlmError(
    `The LLM provider returned an invalid completion response (${reason}).`,
    {
      retryable: false,
    },
  );
}

function decodeToolCall(call: unknown): ToolCall {
  if (!isRecord(call)) throw invalidResponse("tool_calls[] is not an object");
  if (call.type !== "function")
    throw invalidResponse("tool_calls[].type is not function");
  if (typeof call.id !== "string")
    throw invalidResponse("tool_calls[].id missing");
  if (!isRecord(call.function))
    throw invalidResponse("tool_calls[].function missing");
  if (typeof call.function.name !== "string")
    throw invalidResponse("tool_calls[].function.name missing");
  if (typeof call.function.arguments !== "string")
    throw invalidResponse("tool_calls[].function.arguments is not a string");

  const { name, arguments: rawArguments } = call.function;
  const toolCall = {
    id: call.id,
    name,
    ...(isRecord(call.extra_content) && { extraContent: call.extra_content }),
  };
  try {
    const args: unknown = JSON.parse(rawArguments);
    if (isRecord(args)) return { ...toolCall, arguments: args };
  } catch {
    // Keep the original string for replay without exposing it in the diagnostic.
  }
  return {
    ...toolCall,
    arguments: {},
    parseError: "Tool arguments must be a JSON object.",
    rawArguments,
  };
}

function decodeCompletion(
  data: unknown,
): Omit<Awaited<ReturnType<LlmProvider["complete"]>>, "latencyMs"> {
  if (!isRecord(data)) throw invalidResponse("body is not an object");
  if (data.choices == null) throw invalidResponse("choices missing");
  if (!Array.isArray(data.choices))
    throw invalidResponse("choices is not an array");
  const choice: unknown = data.choices[0];
  if (!isRecord(choice)) throw invalidResponse("choices[0] missing");
  if (!isRecord(choice.message))
    throw invalidResponse("choices[0].message missing");
  const { content, tool_calls: calls } = choice.message;
  if (content != null && typeof content !== "string")
    throw invalidResponse("message.content has an unexpected type");
  if (calls != null && !Array.isArray(calls))
    throw invalidResponse("tool_calls is not an array");

  if (!isRecord(data.usage)) throw invalidResponse("usage missing");
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens } =
    data.usage;
  if (typeof inputTokens !== "number")
    throw invalidResponse("usage.prompt_tokens is not a number");
  if (typeof outputTokens !== "number")
    throw invalidResponse("usage.completion_tokens is not a number");

  const reason = choice.finish_reason;
  return {
    text: content ?? "",
    toolCalls: calls?.map(decodeToolCall) ?? [],
    finishReason:
      reason === "stop" || reason === "tool_calls" || reason === "length"
        ? reason
        : "other",
    usage: { inputTokens, outputTokens },
  };
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1_000
    : Date.parse(value) - Date.now();
  return Number.isSafeInteger(ms) ? Math.max(0, ms) : undefined;
}

async function debugDetail(response: Response, apiKey: string | undefined) {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return "";
  }
  if (Array.isArray(data)) data = data[0];
  if (
    !isRecord(data) ||
    !isRecord(data.error) ||
    typeof data.error.message !== "string"
  ) {
    return "";
  }
  // Redact before truncating so the cutoff cannot expose part of the key.
  const message = apiKey
    ? data.error.message.replaceAll(apiKey, "[redacted]")
    : data.error.message;
  return message.trim().slice(0, 300);
}

async function httpError(
  response: Response,
  debug: boolean,
  apiKey: string | undefined,
): Promise<LlmError> {
  const { status } = response;
  const detail = new Map([
    [400, "Check the request, tool schemas, and model parameters."],
    [401, "Check LLM_API_KEY."],
    [403, "Check the key's permissions and model access."],
    [404, "Check LLM_MODEL and model access."],
    [429, "The rate limit or quota was exceeded."],
  ]).get(status);
  const retryAfter = retryAfterMs(response.headers.get("retry-after"));
  const providerDetail = debug ? await debugDetail(response, apiKey) : "";
  if (!debug) void response.body?.cancel().catch(() => undefined);
  return new LlmError(
    [`LLM provider request failed (HTTP ${status}).`, detail, providerDetail]
      .filter(Boolean)
      .join(" "),
    {
      status,
      retryable: status === 429 || (status >= 500 && status < 600),
      retryAfterMs: retryAfter,
    },
  );
}

export function readBaseUrl(value: string | undefined) {
  const invalidBaseUrl = () =>
    new LlmError(
      "LLM_BASE_URL must be an HTTPS base URL or use HTTP with localhost or 127.0.0.1. Omit credentials, query parameters, and fragments.",
      { retryable: false },
    );
  let url: URL;
  try {
    url = new URL(value?.trim() || "https://api.openai.com/v1");
  } catch {
    throw invalidBaseUrl();
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw invalidBaseUrl();
  }
  return {
    endpoint: `${url.origin}${url.pathname.replace(/\/+$/, "")}/chat/completions`,
    local,
  };
}

function transportError(signal: AbortSignal) {
  return new LlmError(
    signal.aborted
      ? "The LLM provider request timed out."
      : "Could not reach the LLM provider.",
    { retryable: true },
  );
}

export function createOpenAICompatibleProvider(
  env: NodeJS.ProcessEnv,
): LlmProvider {
  const { endpoint, local } = readBaseUrl(env.LLM_BASE_URL);
  const apiKey = env.LLM_API_KEY?.trim() || undefined;
  if (!apiKey && !local)
    throw new LlmError("Set LLM_API_KEY to use the LLM provider.", {
      retryable: false,
    });

  const timeoutMs = Number(env.LLM_TIMEOUT_MS?.trim() || "60000");
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  ) {
    throw new LlmError(
      "LLM_TIMEOUT_MS must be a positive integer up to 2147483647.",
      { retryable: false },
    );
  }
  const maxTokensParam = env.LLM_MAX_TOKENS_PARAM?.trim() || "max_tokens";
  const debug = env.LLM_DEBUG_ERRORS === "1";

  return {
    async complete(req: CompleteRequest) {
      let body: string;
      try {
        body = JSON.stringify({
          model: req.model,
          messages: req.messages.map(encodeMessage),
          tools: req.tools?.map((tool) => ({
            type: "function",
            function: tool,
          })),
          temperature: req.temperature ?? 0,
          ...(req.maxTokens !== undefined && {
            [maxTokensParam]: req.maxTokens,
          }),
        });
      } catch {
        throw new LlmError(
          "Could not encode the LLM provider request as JSON.",
          { retryable: false },
        );
      }

      // A provider error can echo the opaque data sent back on a tool call.
      const allowDebug =
        debug &&
        !req.messages.some(
          (message) =>
            message.role === "assistant" &&
            message.toolCalls?.some((call) => call.extraContent !== undefined),
        );
      const startedAt = performance.now();
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
            "Content-Type": "application/json",
          },
          body,
        });
      } catch {
        throw transportError(signal);
      }
      if (!response.ok) throw await httpError(response, allowDebug, apiKey);

      let data: unknown;
      try {
        data = await response.json();
      } catch (error) {
        throw signal.aborted || !(error instanceof SyntaxError)
          ? transportError(signal)
          : invalidResponse("body is not valid JSON");
      }
      const result = decodeCompletion(data);
      return { ...result, latencyMs: performance.now() - startedAt };
    },
  };
}
