import type { LoadedTask } from "@repo-fixer/harness";

export function createRedactor() {
  const key = process.env.LLM_API_KEY;
  const url = process.env.DATABASE_URL;
  const token = process.env.GITHUB_TOKEN;
  const secrets = new Set([
    key,
    key?.trim(),
    url,
    url?.trim(),
    token,
    token?.trim(),
  ]);
  if (token?.trim())
    secrets.add(
      Buffer.from(`x-access-token:${token.trim()}`).toString("base64"),
    );
  if (url) {
    try {
      const { password } = new URL(url);
      secrets.add(password);
      secrets.add(decodeURIComponent(password));
    } catch {
      // The full connection string is still redacted.
    }
  }
  const values = [...secrets]
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => b.length - a.length);
  return (text: string) =>
    values
      .reduce((result, value) => result.replaceAll(value, "[redacted]"), text)
      .replace(/postgres(?:ql)?:\/\/[^\s"'<>]*/gi, "[redacted]")
      .replace(/(?:sk-|AIza|Bearer\s+)[A-Za-z0-9._-]{8,}/g, "[redacted]")
      .replaceAll("\0", "");
}

export function safeReason(
  error: unknown,
  redact: (text: string) => string,
): string {
  const message =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : "Unknown error";
  return redact(message).replace(/\s+/g, " ").trim().slice(0, 300);
}

export function redactTask(
  task: LoadedTask,
  redact: (text: string) => string,
): LoadedTask {
  return {
    ...task,
    id: redact(task.id),
    category: redact(task.category),
    targetTest: redact(task.targetTest),
  };
}
