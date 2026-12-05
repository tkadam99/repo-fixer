import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../src/bin.js";
import { EMBEDDING_DIMS, EMBEDDING_MODEL, embedTexts } from "../src/embed.js";
import { MAX_SOURCE_BYTES, walkSourceFiles } from "../src/files.js";
import { indexCorpus, vectorString } from "../src/index.js";
import { naiveChunker } from "../src/naive.js";

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "repo-fixer-retrieval-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const file = (text: string) => ({
  repo: "sample",
  path: "src/example.py",
  text,
});
const vector = Array<number>(EMBEDDING_DIMS)
  .fill(0)
  .map((_, i) => (i === 0 ? 0.5 : i === 1 ? -0.25 : 0));

it("makes bounded overlapping windows with exact inclusive line numbers", () => {
  const chunker = naiveChunker({ windowChars: 8, overlapChars: 3 });
  const chunks = chunker.chunk(file("aa\nbb\ncc\ndd\nee"));
  expect(chunks).toEqual([
    { ...file("aa\nbb\ncc"), startLine: 1, endLine: 3, kind: "window" },
    { ...file("cc\ndd\nee"), startLine: 3, endLine: 5, kind: "window" },
  ]);
});

it("handles empty files and CRLF without counting a trailing phantom line", () => {
  const chunker = naiveChunker();
  expect(chunker.chunk(file(""))).toEqual([]);
  expect(chunker.chunk(file("a\r\nb\r\n"))).toEqual([
    { ...file("a\nb"), startLine: 1, endLine: 2, kind: "window" },
  ]);
});

it("splits a long line by character without splitting Unicode or changing its line number", () => {
  const chunks = naiveChunker({ windowChars: 4, overlapChars: 1 }).chunk(
    file("abcdefgh😀ij"),
  );
  expect(
    chunks.map(({ text, startLine, endLine }) => [text, startLine, endLine]),
  ).toEqual([
    ["abcd", 1, 1],
    ["defg", 1, 1],
    ["gh😀i", 1, 1],
    ["ij", 1, 1],
  ]);
});

it("advances even if the requested overlap could cover the entire previous window", () => {
  const chunks = naiveChunker({ windowChars: 4, overlapChars: 3 }).chunk(
    file("a\nb\ncccc\nd\ne"),
  );
  expect(chunks.map(({ startLine, endLine }) => [startLine, endLine])).toEqual([
    [1, 2],
    [3, 3],
    [4, 5],
  ]);
  expect(() => naiveChunker({ windowChars: 4, overlapChars: 4 })).toThrow(
    "smaller than windowChars",
  );
});

async function write(
  root: string,
  directory: string,
  name: string,
  text: string | Uint8Array,
) {
  const folder = join(root, directory);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, name), text);
}

it("walks only supported UTF-8 source files and skips large files, excluded folders and symlinks", async () => {
  const root = join(tmp, "repo");
  for (const name of [
    "app.py",
    "app.js",
    "app.ts",
    "app.jsx",
    "app.tsx",
    "readme.md",
  ])
    await write(root, "src", name, "héllo");
  for (const directory of [
    ".git",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    "dist",
  ])
    await write(root, directory, "ignored.py", "ignored");
  await write(root, "src", "large.py", Buffer.alloc(MAX_SOURCE_BYTES + 1, 65));
  await write(root, "src", "binary.py", Uint8Array.from([0, 1, 2]));
  await write(root, "src", "invalid-utf8.py", Uint8Array.from([0xc3, 0x28]));
  const outside = join(tmp, "outside");
  await write(outside, "", "outside.py", "outside");
  await symlink(
    outside,
    join(root, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(await walkSourceFiles(root)).toEqual(
    ["js", "jsx", "py", "ts", "tsx"].map((extension) => ({
      path: "src/app." + extension,
      text: "héllo",
    })),
  );
});

it("formats a pgvector parameter and rejects wrong dimensions and nonfinite values", () => {
  expect(vectorString(vector)).toBe("[0.5,-0.25" + ",0".repeat(382) + "]");
  expect(() => vectorString([1])).toThrow("384 dimensions");
  expect(() => vectorString([NaN, ...vector.slice(1)])).toThrow(
    "finite numbers",
  );
});

it("extracts in batches using mean pooling and normalization", async () => {
  const extractor = vi.fn(async (texts: string[]) => texts.map(() => vector));
  expect(
    await embedTexts(["a", "b", "c"], { batchSize: 2, extractor }),
  ).toEqual([vector, vector, vector]);
  expect(extractor.mock.calls).toEqual([
    [["a", "b"], { pooling: "mean", normalize: true }],
    [["c"], { pooling: "mean", normalize: true }],
  ]);
  await expect(
    embedTexts(["wrong"], { extractor: async () => [[1]] }),
  ).rejects.toThrow("384 dimensions");
});

function fakeIndex() {
  const query = vi.fn().mockResolvedValue({});
  const release = vi.fn();
  const db = { connect: vi.fn(async () => ({ query, release })) };
  const embed = vi.fn(async (texts: string[]) => texts.map(() => vector));
  return { query, release, db, embed };
}

it("replaces a corpus transactionally in batches and retains benchmark task IDs", async () => {
  await write(tmp, "py-task/repo/src", "one.py", "print(1)");
  await write(tmp, "py-task/repo/src", "two.ts", "let n = 2;");
  await write(tmp, "py-task", "outside.ts", "metadata outside repo");
  const { query, release, db, embed } = fakeIndex();
  expect(
    await indexCorpus({
      root: tmp,
      benchmark: true,
      corpus: "bench",
      chunker: naiveChunker(),
      db,
      embed,
      batchSize: 1,
    }),
  ).toEqual({ repos: 1, chunks: 2 });
  expect(query.mock.calls).toEqual([
    ["BEGIN ISOLATION LEVEL READ COMMITTED"],
    [expect.stringContaining("pg_advisory_xact_lock"), ["bench", "naive"]],
    [
      "DELETE FROM public.code_chunks WHERE corpus = $1 AND chunker = $2",
      ["bench", "naive"],
    ],
    [
      expect.stringContaining("$10::vector"),
      [
        "bench",
        "py-task",
        "src/one.py",
        "naive",
        "window",
        null,
        1,
        1,
        "print(1)",
        vectorString(vector),
        EMBEDDING_MODEL,
      ],
    ],
    [
      expect.stringContaining("$10::vector"),
      [
        "bench",
        "py-task",
        "src/two.ts",
        "naive",
        "window",
        null,
        1,
        1,
        "let n = 2;",
        vectorString(vector),
        EMBEDDING_MODEL,
      ],
    ],
    ["COMMIT"],
  ]);
  expect(embed.mock.calls).toEqual([[["print(1)"]], [["let n = 2;"]]]);
  expect(release).toHaveBeenCalledWith(false);
});

it("rolls back the replacement on an embedding failure", async () => {
  await write(tmp, "project", "app.py", "print(1)");
  const { query, release, db, embed } = fakeIndex();
  embed.mockRejectedValueOnce(new Error("embedded failure"));
  await expect(
    indexCorpus({
      root: tmp,
      corpus: "bench",
      chunker: naiveChunker(),
      db,
      embed,
    }),
  ).rejects.toThrow("embedded failure");
  expect(query).toHaveBeenLastCalledWith("ROLLBACK");
  expect(release).toHaveBeenCalledWith(false);
});

it("indexes benchmark and extra repos in a single replacement transaction", async () => {
  const root = join(tmp, "bench", "tasks");
  const extra = join(tmp, "extra");
  await write(root, "py-task/repo", "app.py", "benchmark body");
  await write(root, "py-task", "metadata.py", "excluded from indexing");
  await write(extra, "library", "app.py", "extra body");
  const { query, db, embed } = fakeIndex();

  expect(await indexCorpus({
    root, benchmark: true, extraRoots: [extra], corpus: "pooled",
    chunker: naiveChunker(), db, embed,
  })).toEqual({ repos: 2, chunks: 2 });
  expect(db.connect).toHaveBeenCalledTimes(1);
  expect(query.mock.calls.map(([sql]) => String(sql).split(/[ \n]/, 1)[0]))
    .toEqual(["BEGIN", "SELECT", "DELETE", "INSERT", "COMMIT"]);
  expect(query.mock.calls[2][1]).toEqual(["pooled", "naive"]);
  const values = query.mock.calls[3][1];
  expect([values[1], values[12]]).toEqual(["py-task", "library"]);
  expect(embed).toHaveBeenCalledExactlyOnceWith(["benchmark body", "extra body"]);
});

it("refuses duplicate repo IDs before embedding or replacing the corpus", async () => {
  const root = join(tmp, "bench", "tasks");
  const extra = join(tmp, "extra");
  await write(root, "py-task/repo", "app.py", "benchmark body");
  await write(extra, "py-task", "app.py", "extra body");
  const { db, embed } = fakeIndex();
  await expect(indexCorpus({
    root, benchmark: true, extraRoots: [extra], corpus: "pooled",
    chunker: naiveChunker(), db, embed,
  })).rejects.toThrow("Duplicate repo ID across index roots: py-task.");
  expect(db.connect).not.toHaveBeenCalled();
  expect(embed).not.toHaveBeenCalled();
});

it("refuses an extra root inside bench/tasks, including a directory link", async () => {
  const root = join(tmp, "bench", "tasks");
  await write(root, "py-task/repo", "app.py", "benchmark body");
  const inside = join(root, "py-task", "repo");
  const alias = join(tmp, "alias");
  await symlink(inside, alias, process.platform === "win32" ? "junction" : "dir");
  for (const extra of [inside, alias]) {
    await expect(indexCorpus({
      root, benchmark: true, extraRoots: [extra], corpus: "pooled",
      chunker: naiveChunker(), dryRun: true,
    })).rejects.toThrow("Extra roots must be outside bench/tasks.");
  }
});

it("accepts repeated extra roots and prints pooled dry-run labels and totals", async () => {
  const root = join(tmp, "bench", "tasks");
  const extraA = join(tmp, "extra-a");
  const extraB = join(tmp, "extra-b");
  await write(root, "py-task/repo", "app.py", "benchmark body");
  await write(extraA, "library-a", "app.py", "extra body");
  await write(extraB, "library-b", "app.py", "other extra body");
  const stdout = vi.fn();
  const makeDatabase = vi.fn();
  const embed = vi.fn();
  expect(await main([
    "index", "--bench", "--extra-root", extraA, "--extra-root", extraB,
    "--chunker", "naive", "--corpus", "pooled", "--dry-run",
  ], { env: {}, benchRoot: root, stdout, makeDatabase, embed })).toBe(0);
  expect(stdout.mock.calls).toEqual([
    [expect.stringContaining('"py-task" (benchmark): 1 chunks')],
    [expect.stringContaining('"library-a" (extra): 1 chunks')],
    [expect.stringContaining('"library-b" (extra): 1 chunks')],
    ["benchmark total: 1 repos, 1 chunks"],
    ["extra total: 2 repos, 2 chunks"],
  ]);
  expect(makeDatabase).not.toHaveBeenCalled();
  expect(embed).not.toHaveBeenCalled();
});

it("dry-runs the naive chunker without touching the model or database", async () => {
  await write(tmp, "project", "app.py", "abcdefg");
  const { db, embed } = fakeIndex();
  const stdout = vi.fn();
  expect(
    await indexCorpus({
      root: tmp,
      corpus: "demo",
      chunker: naiveChunker({ windowChars: 4, overlapChars: 1 }),
      db,
      embed,
      dryRun: true,
      stdout,
    }),
  ).toEqual({ repos: 1, chunks: 2 });
  expect(stdout).toHaveBeenCalledExactlyOnceWith(
    '"project": 2 chunks, average 4.0 chars, max 4 chars',
  );
  expect(db.connect).not.toHaveBeenCalled();
  expect(embed).not.toHaveBeenCalled();
});

it("rejects duplicate line ranges before replacing existing chunks", async () => {
  await write(tmp, "project", "app.py", "abcdefg");
  const { db, embed } = fakeIndex();
  await expect(
    indexCorpus({
      root: tmp,
      corpus: "demo",
      chunker: naiveChunker({ windowChars: 4, overlapChars: 1 }),
      db,
      embed,
    }),
  ).rejects.toThrow("same file and line range");
  expect(db.connect).not.toHaveBeenCalled();
  expect(embed).not.toHaveBeenCalled();
});

it.each([
  { args: ["run"], error: "Expected the index, search, or eval command." },
  {
    args: ["index", "--chunker", "naive", "--corpus", "test"],
    error: "Choose exactly one of --root or --bench.",
  },
  {
    args: [
      "index",
      "--bench",
      "--root",
      "x",
      "--chunker",
      "naive",
      "--corpus",
      "test",
    ],
    error: "Choose exactly one of --root or --bench.",
  },
  {
    args: ["index", "--root", "x", "--extra-root", "y", "--chunker", "naive", "--corpus", "test"],
    error: "--extra-root requires --bench.",
  },
  {
    args: ["index", "--bench", "--chunker", "naive"],
    error: "Provide a corpus name with --corpus.",
  },
  {
    args: ["index", "--bench", "--unknown"],
    error: "Invalid retrieval options.",
  },
])("rejects CLI args $args", async ({ args, error }) => {
  const index = vi.fn();
  const stderr = vi.fn();
  expect(await main(args, { index, env: {}, stderr })).toBe(2);
  expect(stderr).toHaveBeenCalledWith(error);
  expect(index).not.toHaveBeenCalled();
});

it("requires a database URL for live indexing and omits the model and database from a dry run", async () => {
  const index = vi.fn().mockResolvedValue({ repos: 1, chunks: 1 });
  const stderr = vi.fn();
  const args = ["index", "--bench", "--chunker", "naive", "--corpus", "test"];
  expect(await main(args, { index, env: {}, stderr })).toBe(2);
  expect(stderr).toHaveBeenCalledWith(
    "Set DATABASE_URL to index chunks in Postgres.",
  );
  expect(
    await main([...args, "--dry-run"], { index, env: {}, benchRoot: tmp }),
  ).toBe(0);
  expect(index).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      root: tmp,
      benchmark: true,
      dryRun: true,
      db: undefined,
      embed: undefined,
    }),
  );
});

it("uses the AST chunker for index dry runs and reports per-kind counts", async () => {
  await write(tmp, "project", "app.py", "def hello():\n    return 1");
  const stdout = vi.fn();
  const initAst = vi.fn().mockResolvedValue({
    name: "ast",
    chunk: ({ path, repo, text }: ReturnType<typeof file>) => [
      {
        path,
        repo,
        text,
        kind: "function",
        symbol: "hello",
        startLine: 1,
        endLine: 2,
      },
    ],
  });
  const makeDatabase = vi.fn();
  const embed = vi.fn();
  expect(
    await main(
      [
        "index",
        "--root",
        tmp,
        "--chunker",
        "ast",
        "--corpus",
        "test",
        "--dry-run",
      ],
      { env: {}, initAst, stdout, makeDatabase, embed },
    ),
  ).toBe(0);
  expect(initAst).toHaveBeenCalledTimes(1);
  expect(stdout).toHaveBeenCalledWith(
    "function 1, method 0, class 0, module 0, window 0",
  );
  expect(makeDatabase).not.toHaveBeenCalled();
  expect(embed).not.toHaveBeenCalled();
});

it.skipIf(process.env.RETRIEVAL_LIVE !== "1")(
  "loads the CPU model and embeds into 384 dimensions",
  async () => {
    const [result] = await embedTexts(["Small retrieval smoke check."]);
    expect(result).toHaveLength(384);
  },
  120_000,
);
