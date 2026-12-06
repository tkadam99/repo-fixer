import { expect, test, vi } from "vitest";
import { createEmbeddingSession, EMBEDDING_DIMS } from "../src/embed.js";
import { vectorString } from "../src/index.js";
import { openRepoRetrieval } from "../src/session.js";

const options = { corpus: "benchmark", repo: "task-1", chunker: "ast" } as const;
const vector = Array<number>(EMBEDDING_DIMS).fill(0.125);
const chunk = {
  repo: "task-1", path: "src/app.py", start_line: 1, end_line: 2,
  symbol: null, kind: "function", content: "pass", distance: 0.2,
};

function fixture(indexed = true) {
  const query = vi.fn()
    .mockResolvedValueOnce({ rows: [{ indexed }] })
    .mockResolvedValue({
      rows: [
        { ...chunk, path: "tests/app.py" },
        { ...chunk, path: "nested/tests/app.py" },
        chunk,
        { ...chunk, path: "src/lower.py" },
      ],
    });
  const closeDatabase = vi.fn().mockResolvedValue(undefined);
  const makeDatabase = vi.fn(() => ({ query, close: closeDatabase }));
  const closeModel = vi.fn().mockResolvedValue(undefined);
  const extract = vi.fn().mockResolvedValue([vector]);
  const load = vi.fn(async () => ({ extract, close: closeModel }));
  const makeEmbedding = vi.fn(() => createEmbeddingSession(load));
  const open = () => openRepoRetrieval(options, {
    connectionString: "fake-connection", makeDatabase, makeEmbedding,
  });
  return { open, query, closeDatabase, closeModel, extract, load, makeEmbedding };
}

test("preflights without loading the model, then ranks this repo and filters tests before taking k", async () => {
  const f = fixture();
  const retriever = await f.open();
  expect(f.query).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("corpus = $1 AND chunker = $2 AND repo = $3"),
    ["benchmark", "ast", "task-1"],
  );
  expect(f.load).not.toHaveBeenCalled();
  expect(await retriever.search("find source", 1)).toEqual([chunk]);
  expect(await retriever.search("again", 1)).toEqual([chunk]);
  expect(f.load).toHaveBeenCalledTimes(1);
  expect(f.query).toHaveBeenLastCalledWith(
    expect.stringContaining("repo = ANY($4::text[])"),
    [vectorString(vector), "benchmark", "ast", ["task-1"], 50],
  );
  await retriever.close();
  await retriever.close();
  expect(f.closeDatabase).toHaveBeenCalledTimes(1);
  expect(f.closeModel).toHaveBeenCalledTimes(1);
});

test("releases the database on a missing index and never creates the model session", async () => {
  const f = fixture(false);
  await expect(f.open()).rejects.toThrow("npm run retrieval -- index --bench --chunker ast --corpus benchmark");
  expect(f.closeDatabase).toHaveBeenCalledTimes(1);
  expect(f.makeEmbedding).not.toHaveBeenCalled();
});

test("can release both resources after an inference error", async () => {
  const f = fixture();
  f.extract.mockRejectedValueOnce(new Error("inference failed"));
  const retriever = await f.open();
  await expect(retriever.search("find", 5)).rejects.toThrow("inference failed");
  await retriever.close();
  expect(f.closeDatabase).toHaveBeenCalledTimes(1);
  expect(f.closeModel).toHaveBeenCalledTimes(1);
});
