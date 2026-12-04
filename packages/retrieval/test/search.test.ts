import { expect, it, vi } from "vitest";
import { main } from "../src/bin.js";
import { EMBEDDING_DIMS } from "../src/embed.js";
import { vectorString } from "../src/index.js";

const args = [
  "search",
  "--corpus",
  "bench",
  "--chunker",
  "ast",
  "--query",
  "find a function",
];
const env = {
  DATABASE_URL: "postgres://fake:example-secret@localhost/example",
};
const vector = Array<number>(EMBEDDING_DIMS).fill(0.125);

it.each([
  { tail: ["--k", "0"], error: "--k must be an integer from 1 to 20." },
  { tail: ["--k", "21"], error: "--k must be an integer from 1 to 20." },
  { tail: ["--k", "1.5"], error: "--k must be an integer from 1 to 20." },
  { tail: ["--query", " "], error: "Provide a query of 1 to 2000 characters." },
  {
    tail: ["--query", "x".repeat(2001)],
    error: "Provide a query of 1 to 2000 characters.",
  },
  { tail: ["--dry-run"], error: "Invalid retrieval options." },
  { tail: ["--repo", ""], error: "--repo must be a non-empty repository ID." },
])("rejects invalid search args $tail", async ({ tail, error }) => {
  const stderr = vi.fn();
  const makeDatabase = vi.fn();
  const embed = vi.fn();
  expect(
    await main([...args, ...tail], { env, stderr, makeDatabase, embed }),
  ).toBe(2);
  expect(stderr).toHaveBeenCalledWith(error);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining("retrieval search"),
  );
  expect(makeDatabase).not.toHaveBeenCalled();
  expect(embed).not.toHaveBeenCalled();
});

it("requires DATABASE_URL for search", async () => {
  const stderr = vi.fn();
  expect(await main(args, { env: {}, stderr })).toBe(2);
  expect(stderr).toHaveBeenCalledExactlyOnceWith(
    "Set DATABASE_URL to search chunks in Postgres.",
  );
});

it.each([
  { flags: [], repo: null, k: 5 },
  { flags: ["--repo", "a' OR true", "--k", "1"], repo: "a' OR true", k: 1 },
  { flags: ["--k", "20"], repo: null, k: 20 },
])(
  "searches with SQL parameters and prints only the first three source lines ($k)",
  async ({ flags, repo, k }) => {
    const db = {
      connect: vi.fn(),
      close: vi.fn(),
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            distance: 0.123456,
            repo: "sample",
            path: "file.py",
            start_line: 4,
            end_line: 8,
            symbol: "Class.method",
            kind: "method",
            content: "a\r\nb example-secret\r\nc\r\nd",
          },
        ],
      }),
    };
    const stdout = vi.fn();
    const embed = vi.fn().mockResolvedValue([vector]);
    const index = vi.fn();
    const initAst = vi.fn();
    expect(
      await main([...args, ...flags], {
        env,
        makeDatabase: () => db,
        embed,
        stdout,
        index,
        initAst,
      }),
    ).toBe(0);
    expect(embed).toHaveBeenCalledExactlyOnceWith(["find a function"]);
    expect(db.query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /^SELECT[\s\S]+FROM public\.code_chunks[\s\S]+ORDER BY embedding <=> \$1::vector\s+LIMIT \$5$/,
      ),
      [vectorString(vector), "bench", "ast", repo, k],
    );
    expect(stdout).toHaveBeenCalledExactlyOnceWith(
      "1. 0.1235 sample/file.py:4-8 symbol=Class.method kind=method\na\nb [redacted]\nc",
    );
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(db.connect).not.toHaveBeenCalled();
    expect(index).not.toHaveBeenCalled();
    expect(initAst).not.toHaveBeenCalled();
  },
);
