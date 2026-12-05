import { expect, it } from "vitest";
import { createBm25, inverseDocumentFrequency, tokenize } from "../src/bm25.js";
import type { KeywordChunk } from "../src/bm25.js";

function chunk(
  content: string,
  overrides: Partial<KeywordChunk> = {},
): KeywordChunk {
  return {
    repo: "sample",
    path: "src/app.py",
    start_line: 1,
    end_line: 1,
    symbol: null,
    kind: "window",
    content,
    ...overrides,
  };
}

it("splits punctuation, snake_case, camelCase and acronym boundaries before lowercasing", () => {
  expect(
    tokenize("snake_case.userName HTTPServer|py2+42; _A_b_7! naïveÉlan"),
  ).toEqual([
    "snake",
    "case",
    "user",
    "name",
    "http",
    "server",
    "py2",
    "42",
    "naïve",
    "élan",
  ]);
  expect(tokenize("")).toEqual([]);
});

it("uses the fixed formula and unique query terms to rank a three-chunk corpus", () => {
  const rank = createBm25([
    chunk("alpha gamma", { path: "second.py" }),
    chunk("delta", { path: "unmatched.py" }),
    chunk("alpha alpha beta", { path: "first.py" }),
  ]);
  // N = 3 and n(alpha) = 2, so IDF(alpha) = ln(1 + 1.5/2.5) = ln(1.6).
  expect(inverseDocumentFrequency(3, 2)).toBeCloseTo(Math.log(1.6), 12);
  expect(inverseDocumentFrequency(3, 1)).toBeCloseTo(Math.log(8 / 3), 12);
  const ranked = rank("alpha alpha unknown");
  expect(ranked.map(({ path }) => path)).toEqual(["first.py", "second.py"]);
  // avgLen = 2. For first.py, len = 3 and f = 2, so the numerator factor
  // is 4.4 and the denominator is 2 + 1.2 * (0.25 + 0.75 * 3/2) = 3.65.
  expect(ranked[0].score).toBeCloseTo((Math.log(1.6) * 4.4) / 3.65, 12);
  expect(ranked[1].score).toBeCloseTo(Math.log(1.6), 12);
  expect(rank("")).toEqual([]);
  expect(rank("unknown")).toEqual([]);
});

it("breaks ties by repo, then path, then starting line", () => {
  const rank = createBm25([
    chunk("alpha", { repo: "b", path: "a.py" }),
    chunk("alpha", { repo: "a", path: "a.py", start_line: 4, end_line: 4 }),
    chunk("alpha", { repo: "a", path: "b.py" }),
    chunk("alpha", { repo: "a", path: "a.py", start_line: 2, end_line: 2 }),
  ]);
  expect(
    rank("alpha").map(({ repo, path, start_line }) => [repo, path, start_line]),
  ).toEqual([
    ["a", "a.py", 2],
    ["a", "a.py", 4],
    ["a", "b.py", 1],
    ["b", "a.py", 1],
  ]);
});

it("uses corpus-wide frequencies and mean length even when ranking one repo", () => {
  const rank = createBm25([
    chunk("alpha beta beta", { repo: "repo-a" }),
    chunk("alpha alpha", { repo: "repo-b" }),
    chunk("gamma", { repo: "repo-b", path: "other.py" }),
  ]);
  const scoped = rank("alpha", new Set(["repo-a"]));
  expect(scoped).toEqual(rank("alpha").filter(({ repo }) => repo === "repo-a"));
  // N = 3, n(alpha) = 2, and avgLen = 2 even though only repo-a is eligible.
  expect(scoped[0].score).toBeCloseTo((Math.log(1.6) * 2.2) / 2.65, 12);
});
