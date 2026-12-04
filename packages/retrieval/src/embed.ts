export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EMBEDDING_DIMS = 384;

type ExtractionOptions = { pooling: "mean"; normalize: true };
export type Extractor = (
  texts: string[],
  options: ExtractionOptions,
) => Promise<unknown>;

export class EmbeddingError extends Error {}

let defaultExtractor: Promise<Extractor> | undefined;

function getExtractor(): Promise<Extractor> {
  return (defaultExtractor ??= import("@huggingface/transformers")
    .then(async ({ pipeline }): Promise<Extractor> => {
      const extract = await pipeline("feature-extraction", EMBEDDING_MODEL, {
        device: "cpu",
      });
      return async (texts: string[], options: ExtractionOptions) =>
        (await extract(texts, options)).tolist();
    })
    .catch(() => {
      defaultExtractor = undefined;
      throw new EmbeddingError("Could not load the embedding model.");
    }));
}

export function checkedVector(value: unknown): number[] {
  if (!Array.isArray(value) || value.length !== EMBEDDING_DIMS)
    throw new EmbeddingError(
      `Expected an embedding with ${EMBEDDING_DIMS} dimensions.`,
    );
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item))
      throw new EmbeddingError("Embeddings must contain only finite numbers.");
  }
  return value as number[];
}

export async function embedTexts(
  texts: string[],
  {
    batchSize = 16,
    extractor,
  }: { batchSize?: number; extractor?: Extractor } = {},
): Promise<number[][]> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new EmbeddingError(
      "Embedding batch size must be a positive integer.",
    );
  if (texts.length === 0) return [];
  const extract = extractor ?? (await getExtractor());
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    const result = await extract(batch, { pooling: "mean", normalize: true });
    if (!Array.isArray(result) || result.length !== batch.length)
      throw new EmbeddingError("Expected one embedding per input text.");
    vectors.push(...result.map(checkedVector));
  }
  return vectors;
}
