function record(data: unknown): Record<string, unknown> {
  return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
}

export function displayData(value: unknown, databaseUrl = ""): unknown {
  const redact = (text: string) => (databaseUrl ? text.replaceAll(databaseUrl, "[redacted]") : text)
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]*/gi, "[redacted]");
  function clean(item: unknown): unknown {
    if (typeof item === "string") return redact(item);
    if (item instanceof Date) return item.toISOString();
    if (Array.isArray(item)) return item.map(clean);
    if (item !== null && typeof item === "object")
      return Object.fromEntries(Object.entries(item)
        .filter(([key]) => !/^(?:extraContent|thought_signature|thoughtSignature)$/i.test(key))
        .map(([key, child]) => [redact(key), clean(child)]));
    return item;
  }
  return clean(value);
}

export function toolCalls(value: unknown) {
  return (Array.isArray(value) ? value : []).flatMap((item: unknown) => {
    const { id, name, arguments: args } = record(item);
    if (typeof name !== "string") return [];
    return [{ id: typeof id === "string" ? id : "", name, arguments: record(displayData(args)) }];
  });
}

export function toolResults(value: unknown) {
  return (Array.isArray(value) ? value : []).flatMap((item: unknown) => {
    const { toolCallId, name, isError, content } = record(item);
    if (typeof name !== "string") return [];
    return [{ toolCallId: typeof toolCallId === "string" ? toolCallId : "", name, isError: isError === true,
      content: typeof content === "string" ? content : "" }];
  });
}
