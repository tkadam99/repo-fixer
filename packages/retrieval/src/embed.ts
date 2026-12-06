export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EMBEDDING_DIMS = 384;

type ExtractionOptions = { pooling: "mean"; normalize: true };
export type Extractor = (
  texts: string[],
  options: ExtractionOptions,
) => Promise<unknown>;

export class EmbeddingError extends Error {}

let defaultExtractor: Promise<Extractor> | undefined;

async function loadEmbeddingModel() {
  try {
    const { pipeline } = await import("@huggingface/transformers");
    const pipelineModel = await pipeline("feature-extraction", EMBEDDING_MODEL, {
      device: "cpu",
    });
    const extract: Extractor = async (texts, options) =>
      (await pipelineModel(texts, options)).tolist();
    return { extract, close: () => pipelineModel.dispose() };
  } catch {
    throw new EmbeddingError("Could not load the embedding model.");
  }
}

function getExtractor(): Promise<Extractor> {
  return (defaultExtractor ??= loadEmbeddingModel()
    .then(({ extract }) => extract)
    .catch(() => {
      defaultExtractor = undefined;
      throw new EmbeddingError("Could not load the embedding model.");
    }));
}

export function createEmbeddingSession(load = loadEmbeddingModel) {
  let model: ReturnType<typeof loadEmbeddingModel> | undefined;
  return {
    async embed(texts: string[]) {
      const { extract } = await (model ??= load());
      return embedTexts(texts, { extractor: extract });
    },
    async close() {
      // Loading errors have already been reported by embed().
      const loaded = await model?.catch(() => undefined);
      await loaded?.close();
    },
  };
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
