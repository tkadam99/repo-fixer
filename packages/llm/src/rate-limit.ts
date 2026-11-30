import { LlmError } from "./errors.js";
import type { LlmProvider } from "./types.js";

const minuteMs = 60_000;
const dayMs = 86_400_000;
const maxAttempts = 5;
const maxTimerMs = 2_147_483_647;

function readLimit(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
): number {
  const value = env[key];
  if (value == null || value.trim() === "") return fallback;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new LlmError(`${key} must be a positive integer.`, {
      retryable: false,
    });
  }
  return limit;
}

class TokenBucket {
  private tokens: number;
  private updatedAt = performance.now();
  private readonly tokensPerMs: number;

  constructor(
    private readonly capacity: number,
    periodMs: number,
  ) {
    this.tokens = capacity;
    this.tokensPerMs = capacity / periodMs;
  }

  waitMs(now: number): number {
    this.tokens = Math.min(
      this.capacity,
      this.tokens + (now - this.updatedAt) * this.tokensPerMs,
    );
    this.updatedAt = now;
    return this.tokens < 1
      ? Math.ceil((1 - this.tokens) / this.tokensPerMs)
      : 0;
  }

  take() {
    this.tokens -= 1;
  }
}

async function wait(ms: number) {
  // Node clamps delays larger than the maximum timer interval to 1 ms.
  const deadline = performance.now() + ms;
  let remaining = ms;
  while (remaining > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(Math.ceil(remaining), maxTimerMs));
    });
    remaining = deadline - performance.now();
  }
}

export function rateLimitProvider(
  provider: LlmProvider,
  env: NodeJS.ProcessEnv,
): LlmProvider {
  const minute = new TokenBucket(
    readLimit(env, "LLM_REQUESTS_PER_MINUTE", 60),
    minuteMs,
  );
  const day = new TokenBucket(
    readLimit(env, "LLM_REQUESTS_PER_DAY", 1_000),
    dayMs,
  );
  let queue = Promise.resolve();

  function acquire() {
    queue = queue.then(async () => {
      while (true) {
        const now = performance.now();
        const waitMs = Math.max(minute.waitMs(now), day.waitMs(now));
        if (waitMs === 0) break;
        await wait(waitMs);
      }
      minute.take();
      day.take();
    });
    return queue;
  }

  return {
    async complete(req) {
      for (let attempt = 1; ; attempt++) {
        await acquire();
        try {
          return await provider.complete(req);
        } catch (error) {
          if (
            attempt === maxAttempts ||
            !(error instanceof LlmError) ||
            !error.retryable
          ) {
            throw error;
          }
          const backoff = 250 * 2 ** (attempt - 1);
          await wait(
            Math.max(backoff * (1 + Math.random()), error.retryAfterMs ?? 0),
          );
        }
      }
    },
  };
}
