import type { Chunk, Chunker } from "./types.js";

export const DEFAULT_WINDOW_CHARS = 1_200;
export const DEFAULT_OVERLAP_CHARS = 200;

export function naiveChunker({
  windowChars = DEFAULT_WINDOW_CHARS,
  overlapChars = DEFAULT_OVERLAP_CHARS,
} = {}): Chunker {
  if (!Number.isSafeInteger(windowChars) || windowChars < 1)
    throw new RangeError("windowChars must be a positive integer.");
  if (
    !Number.isSafeInteger(overlapChars) ||
    overlapChars < 0 ||
    overlapChars >= windowChars
  )
    throw new RangeError(
      "overlapChars must be a non-negative integer smaller than windowChars.",
    );

  return {
    name: "naive",
    chunk({ repo, path, text }) {
      if (!text) return [];
      const lines = text.split(/\r\n|\n|\r/);
      if (lines[lines.length - 1] === "") lines.pop();
      const lengths = lines.map((line) => Array.from(line).length);
      const chunks: Chunk[] = [];
      function add(start: number, end: number, content: string) {
        chunks.push({
          repo,
          path,
          kind: "window",
          startLine: start + 1,
          endLine: end,
          text: content,
        });
      }

      let start = 0;
      while (start < lines.length) {
        if (lengths[start] > windowChars) {
          const chars = Array.from(lines[start]);
          for (
            let offset = 0;
            offset < chars.length;
            offset += windowChars - overlapChars
          ) {
            add(
              start,
              start + 1,
              chars.slice(offset, offset + windowChars).join(""),
            );
            if (offset + windowChars >= chars.length) break;
          }
          start++;
          continue;
        }

        let end = start;
        let length = 0;
        while (end < lines.length) {
          const next = lengths[end] + (end === start ? 0 : 1);
          if (length + next > windowChars) break;
          length += next;
          end++;
        }
        add(start, end, lines.slice(start, end).join("\n"));

        // Keep only enough overlap to fit at least one new line in the next window.
        let nextStart = end;
        let overlap = 0;
        const limit = Math.min(
          overlapChars,
          windowChars - (lengths[end] ?? windowChars),
        );
        while (
          nextStart > start + 1 &&
          overlap + lengths[nextStart - 1] + 1 <= limit
        ) {
          nextStart--;
          overlap += lengths[nextStart] + 1;
        }
        start = nextStart;
      }
      return chunks;
    },
  };
}
