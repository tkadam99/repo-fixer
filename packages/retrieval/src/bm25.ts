import type { SearchHit } from "./search.js";

export type KeywordChunk = Omit<SearchHit, "distance">;
export type Bm25Hit = KeywordChunk & { score: number };

const k1 = 1.2;
const b = 0.75;

export function tokenize(text: string): string[] {
  const words = text.match(/[\p{L}\p{Nd}]+/gu) ?? [];
  return words
    .flatMap((word) =>
      word
        .replace(/\p{Lu}(?=\p{Lu}\p{Ll})|[\p{Ll}\p{Nd}](?=\p{Lu})/gu, "$& ")
        .toLowerCase()
        .split(" "),
    )
    .filter((token) => Array.from(token).length >= 2);
}

export function inverseDocumentFrequency(
  chunks: number,
  containing: number,
): number {
  return Math.log(1 + (chunks - containing + 0.5) / (containing + 0.5));
}

export function createBm25(chunks: readonly KeywordChunk[]) {
  const documentFrequency = new Map<string, number>();
  let totalLength = 0;
  const documents = chunks.map((chunk) => {
    const tokens = tokenize(chunk.content);
    const frequencies = new Map<string, number>();
    for (const token of tokens) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    for (const token of frequencies.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
    totalLength += tokens.length;
    return { chunk, frequencies, length: tokens.length };
  });
  const averageLength = chunks.length ? totalLength / chunks.length : 0;
  const idf = new Map(
    Array.from(
      documentFrequency,
      ([term, containing]) =>
        [term, inverseDocumentFrequency(chunks.length, containing)] as const,
    ),
  );

  const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return function rank(query: string, repos?: ReadonlySet<string>): Bm25Hit[] {
    const terms = new Set(tokenize(query));
    if (!terms.size || !averageLength) return [];
    const ranked: Bm25Hit[] = [];
    for (const { chunk, frequencies, length } of documents) {
      if (repos && !repos.has(chunk.repo)) continue;
      const normalization = k1 * (1 - b + (b * length) / averageLength);
      let score = 0;
      for (const term of terms) {
        const frequency = frequencies.get(term);
        if (frequency)
          score +=
            ((idf.get(term) ?? 0) * frequency * (k1 + 1)) /
            (frequency + normalization);
      }
      if (score > 0) ranked.push({ ...chunk, score });
    }
    return ranked.sort(
      (a, b) =>
        b.score - a.score ||
        compareText(a.repo, b.repo) ||
        compareText(a.path, b.path) ||
        a.start_line - b.start_line,
    );
  };
}
