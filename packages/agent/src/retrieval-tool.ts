import type { RepoRetriever } from "@repo-fixer/retrieval";
import type { Toolbox } from "@repo-fixer/tools";
import { createRedactor } from "./redact.js";

const maxOutputChars = 6_000;
const queryNote = "Query truncated to 2000 characters.";
const outputNote = "Output truncated at a chunk boundary.";

function formatChunks(chunks: Awaited<ReturnType<RepoRetriever["search"]>>, truncated: boolean) {
  const redact = createRedactor();
  const blocks = chunks.map((chunk) => redact(
    `${chunk.path}:${chunk.start_line}-${chunk.end_line} (${chunk.symbol ?? "no symbol"})\n${chunk.content}`,
  ));
  const prefix = truncated ? [queryNote] : [];
  if (!blocks.length) return [...prefix, "No matching code chunks."].join("\n\n");
  const full = [...prefix, ...blocks].join("\n\n");
  if (full.length <= maxOutputChars) return full;
  const kept = [...prefix];
  for (const block of blocks) {
    if ([...kept, block, outputNote].join("\n\n").length > maxOutputChars) break;
    kept.push(block);
  }
  return [...kept, outputNote].join("\n\n");
}

const error = (content: string) => ({ content, isError: true });

export function withRetrievalTool(toolbox: Toolbox, retrieval: RepoRetriever): Toolbox {
  let calls = 0;
  return {
    ...toolbox,
    definitions: [...toolbox.definitions, {
      name: "retrieve_code",
      description: "Search the original, unedited code by meaning. The index does not see edits made during this run. Line numbers refer to the original files. Tests are excluded.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          k: { type: "integer", minimum: 1, maximum: 8, default: 5 },
        },
        required: ["query"],
        additionalProperties: false,
      },
    }],
    async execute(call) {
      if (call.name !== "retrieve_code") return toolbox.execute(call);
      if (call.parseError !== undefined || Object.keys(call.arguments).some((key) => key !== "query" && key !== "k"))
        return error("Invalid retrieve_code arguments.");
      const { query, k = 5 } = call.arguments;
      if (typeof query !== "string" || !query.trim())
        return error("retrieve_code query must be a non-empty string.");
      if (typeof k !== "number" || !Number.isInteger(k) || k < 1 || k > 8)
        return error("retrieve_code k must be an integer from 1 to 8.");
      if (calls >= 6) return error("retrieve_code limit reached.");
      calls++;
      const chars = Array.from(query.trim());
      try {
        const chunks = await retrieval.search(chars.slice(0, 2000).join(""), k);
        return { content: formatChunks(chunks, chars.length > 2000), isError: false };
      } catch {
        return error("Could not retrieve code.");
      }
    },
  };
}
