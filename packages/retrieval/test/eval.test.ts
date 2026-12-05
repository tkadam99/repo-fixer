import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../src/bin.js";
import { EMBEDDING_DIMS, EMBEDDING_MODEL } from "../src/embed.js";
import {
  evaluateCorpus,
  evaluationOutputPath,
  formatEvaluation,
  loadEvaluationTasks,
  scoreRanking,
} from "../src/eval.js";
import { overlaps, parseGold } from "../src/gold.js";
import { vectorString } from "../src/index.js";
import type { SearchHit } from "../src/search.js";

const replacement = [
  "--- a/src/app.py",
  "+++ b/src/app.py",
  "@@ -5 +5 @@",
  "-before",
  "+after",
].join("\n");

it("parses an old-side hunk with omitted counts and strips Git path prefixes", () => {
  expect([...parseGold(replacement)]).toEqual([
    ["src/app.py", [{ start: 5, end: 5 }]],
  ]);
});

it("parses multiple hunks and files, including insertion and deletion", () => {
  const patch = [
    "diff --git a/src/app.py b/src/app.py",
    "--- a/src/app.py",
    "+++ b/src/app.py",
    "@@ -2,2 +2,2 @@",
    " context",
    "-old",
    "+new",
    "@@ -9,0 +10 @@ def example():",
    "+inserted",
    "diff --git a/src/removed.py b/src/removed.py",
    "--- a/src/removed.py",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-a",
    "-b",
    "diff --git a/src/added.py b/src/added.py",
    "--- /dev/null",
    "+++ b/src/added.py",
    "@@ -0,0 +1 @@",
    "+new",
  ].join("\r\n");
  expect([...parseGold(patch)]).toEqual([
    [
      "src/app.py",
      [
        { start: 2, end: 3 },
        { start: 9, end: 9 },
      ],
    ],
    ["src/removed.py", [{ start: 1, end: 2 }]],
  ]);
});

it("does not mistake deleted and added lines for file headers", () => {
  expect([
    ...parseGold(
      [
        "--- a/code.py",
        "+++ b/code.py",
        "@@ -1 +1 @@",
        "--- payload",
        "+++ payload",
        "@@ -5 +5 @@",
        "-old",
        "+new",
      ].join("\n"),
    ),
  ]).toEqual([
    [
      "code.py",
      [
        { start: 1, end: 1 },
        { start: 5, end: 5 },
      ],
    ],
  ]);
});

it("counts touching either endpoint as overlap", () => {
  const gold = { start: 5, end: 7 };
  expect(overlaps(gold, { start: 1, end: 5 })).toBe(true);
  expect(overlaps(gold, { start: 7, end: 8 })).toBe(true);
  expect(overlaps(gold, { start: 8, end: 9 })).toBe(false);
  expect(overlaps(gold, { start: 1, end: 4 })).toBe(false);
});

function hit(overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    repo: "sample-dev",
    path: "src/app.py",
    start_line: 5,
    end_line: 5,
    symbol: "example",
    kind: "function",
    content: "abcd",
    distance: 0.2,
    ...overrides,
  };
}

it("scores line and file hits separately, counts characters, and filters after ranking", () => {
  const task = {
    id: "sample-dev",
    split: "dev" as const,
    query: "issue",
    truncated: false,
    gold: parseGold(replacement),
  };
  const ranking = [
    hit({ path: "src/tests/helper.py", content: "123" }),
    hit({ path: "tests/test_app.py", content: "a" }),
    hit({ repo: "sample-held", content: "😀" }),
    hit({ start_line: 6, end_line: 7, content: "xy" }),
    hit(),
  ];
  expect(scoreRanking(task, ranking, "all-files", [1, 4, 5])).toMatchObject({
    firstHitRank: 5,
    firstHitDistance: 0.2,
    atK: [
      { k: 1, hit: false, fileHit: false, characters: 3 },
      { k: 4, hit: false, fileHit: true, characters: 7 },
      { k: 5, hit: true, fileHit: true, characters: 11 },
    ],
  });
  expect(scoreRanking(task, ranking, "source-only", [1, 2, 3])).toMatchObject({
    firstHitRank: 3,
    top: { repo: "sample-held" },
    atK: [
      { k: 1, hit: false, fileHit: false, characters: 1 },
      { k: 2, hit: false, fileHit: true, characters: 3 },
      { k: 3, hit: true, fileHit: true, characters: 7 },
    ],
  });
});

it("scores file recall and reciprocal ranks at k and counts all three chunk origins", () => {
  const task = {
    id: "sample-dev", split: "dev" as const, query: "issue", truncated: false,
    gold: parseGold(replacement + "\n" + replacement.replaceAll("app.py", "helper.py")),
  };
  const repos = new Set(["sample-dev", "sample-held"]);
  const ranking = [
    hit({ repo: "distractor" }),
    hit({ start_line: 1, end_line: 4 }),
    hit({ repo: "sample-held", path: "src/helper.py" }),
    hit(),
    hit({ path: "src/helper.py" }),
  ];
  const scored = scoreRanking(task, ranking, "source-only", [1, 2, 4, 5], [], "embedding", repos);
  expect(scored.atK).toMatchObject([
    { fileRecall: 0, lineReciprocalRank: 0, fileReciprocalRank: 0, ownRepoChunks: 0, otherBenchmarkChunks: 0, distractorChunks: 1 },
    { fileRecall: 0.5, lineReciprocalRank: 0, fileReciprocalRank: 1 / 2, ownRepoChunks: 1, otherBenchmarkChunks: 0, distractorChunks: 1 },
    { fileRecall: 0.5, lineReciprocalRank: 1 / 4, fileReciprocalRank: 1 / 2, ownRepoChunks: 2, otherBenchmarkChunks: 1, distractorChunks: 1 },
    { fileRecall: 1, lineReciprocalRank: 1 / 4, fileReciprocalRank: 1 / 2, ownRepoChunks: 3, otherBenchmarkChunks: 1, distractorChunks: 1 },
  ]);
  const partial = scoreRanking(task, ranking.slice(0, 4), "source-only", [4], ["src/helper.py"]);
  expect(partial.atK).toMatchObject([
    { hit: false, fileHit: false, fileRecall: 0.5, lineReciprocalRank: 1 / 4, fileReciprocalRank: 1 / 2 },
  ]);
});

let tmp: string;
let benchRoot: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "repo-fixer-eval-test-"));
  benchRoot = join(tmp, "bench", "tasks");
  for (const [id, split, issue] of [
    ["sample-dev", "dev", " \nIssue text\n"],
    ["sample-held", "heldout", "x".repeat(2_001)],
  ]) {
    const dir = join(benchRoot, id);
    await mkdir(dir, { recursive: true });
    await Promise.all([
      writeFile(join(dir, "task.json"), JSON.stringify({ id, split })),
      writeFile(join(dir, "issue.md"), issue),
      writeFile(join(dir, "reference.patch"), replacement),
    ]);
  }
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const vector = Array<number>(EMBEDDING_DIMS).fill(0.125);
const inventory = [
  { chunker: "naive", repo: "sample-dev", path: "src/app.py", chunks: 2 },
  { chunker: "naive", repo: "sample-held", path: "src/app.py", chunks: 1 },
  { chunker: "ast", repo: "sample-dev", path: "src/app.py", chunks: 1 },
  { chunker: "ast", repo: "sample-held", path: "src/helper.py", chunks: 1 },
];
function fakeDb() {
  const db = {
    close: vi.fn(),
    connect: vi.fn(),
    query: vi
      .fn()
      .mockImplementation(async (sql: string, values: unknown[]) => {
        if (sql.includes("GROUP BY")) return { rows: inventory };
        if (!sql.includes("embedding <=>")) {
          return {
            rows: inventory
              .filter(({ chunker }) => chunker === values[1])
              .map(({ repo, path }) => ({
                repo,
                path,
                start_line: 5,
                end_line: 5,
                symbol: "example",
                kind: "function",
                content: repo === "sample-dev" ? "issue text" : "other source",
              })),
          };
        }
        const ids = values[3] as string[];
        return {
          rows: ids.map((repo) =>
            hit({
              repo,
              path:
                values[2] === "ast" && repo === "sample-held"
                  ? "src/helper.py"
                  : "src/app.py",
              content: repo === "sample-dev" ? "abcd" : "abcdef",
            }),
          ),
        };
      }),
  };
  const embed = vi.fn(async (texts: string[]) => texts.map(() => vector));
  return { db, embed };
}

it("uses metadata splits and trimmed, capped issue text without opening the buggy repo", async () => {
  const tasks = await loadEvaluationTasks(benchRoot);
  expect(
    tasks.map(({ id, split, query, truncated }) => ({
      id,
      split,
      query,
      truncated,
    })),
  ).toEqual([
    { id: "sample-dev", split: "dev", query: "Issue text", truncated: false },
    {
      id: "sample-held",
      split: "heldout",
      query: "x".repeat(2_000),
      truncated: true,
    },
  ]);
  await writeFile(
    join(benchRoot, "sample-held", "task.json"),
    '{"id":"sample-held"}',
  );
  await expect(loadEvaluationTasks(benchRoot)).rejects.toThrow(
    "must have split dev or heldout in task.json",
  );
});

it("queries both scopes, aggregates each split, and flags absent gold files", async () => {
  const { db, embed } = fakeDb();
  const report = await evaluateCorpus({
    root: benchRoot,
    corpus: "bench",
    chunkers: ["naive", "ast"],
    rankers: ["embedding"],
    ks: [1, 3],
    db,
    embed,
    now: () => new Date("2026-12-04T12:00:00Z"),
  });
  expect(embed).toHaveBeenCalledExactlyOnceWith([
    "Issue text",
    "x".repeat(2_000),
  ]);
  expect(db.query).toHaveBeenCalledTimes(9);
  expect(db.query).toHaveBeenCalledWith(
    expect.stringContaining("repo = ANY($4::text[])"),
    [vectorString(vector), "bench", "naive", ["sample-held"], 50],
  );
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining("LIMIT $5"), [
    vectorString(vector),
    "bench",
    "ast",
    ["sample-dev", "sample-held"],
    50,
  ]);
  expect(report.settings).toMatchObject({
    model: EMBEDDING_MODEL,
    date: "2026-12-04T12:00:00.000Z",
    chunksPerChunker: { naive: 3, ast: 2 },
    reposPerChunker: { naive: 2, ast: 2 },
    distractorReposPerChunker: { naive: 0, ast: 0 },
    queries: [{ truncated: false }, { truncated: true }],
  });
  const scope = report.summary.filter(
    (row) =>
      row.chunker === "naive" &&
      row.scope === "all-repos" &&
      row.filter === "source-only" &&
      row.k === 1,
  );
  expect(scope).toMatchObject([
    { split: "dev", n: 1, hit: 1, fileHit: 1, meanCharacters: 4 },
    { split: "heldout", n: 1, hit: 0, fileHit: 0, meanCharacters: 4 },
    {
      split: "all",
      n: 2,
      hit: 1,
      fileHit: 1,
      hitPercent: 50,
      meanCharacters: 4,
    },
  ]);
  const within = report.summary.find(
    (row) =>
      row.split === "all" &&
      row.chunker === "naive" &&
      row.scope === "within-repo" &&
      row.filter === "source-only" &&
      row.k === 1,
  );
  expect(within).toMatchObject({ n: 2, hit: 2, meanCharacters: 5 });
  expect(report.missingGoldRows).toBe(4);
  expect(report.details).toContainEqual(
    expect.objectContaining({
      taskId: "sample-held",
      chunker: "ast",
      missingGoldFiles: ["src/app.py"],
      firstHitRank: null,
    }),
  );
  expect(formatEvaluation(report).join("\n")).toContain("1 of 2 (50.0%)");
});

it("includes distractors in both all-repos rankings and evaluates only benchmark tasks", async () => {
  const { db, embed } = fakeDb();
  const extra = "distractor";
  db.query.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.includes("GROUP BY")) {
      return { rows: [...inventory, { chunker: "naive", repo: extra, path: "src/app.py", chunks: 1 }] };
    }
    if (sql.includes("embedding <=>")) {
      const repoIds = values[3] as string[];
      return { rows: [extra, "sample-dev", "sample-held"]
        .filter((repo) => repoIds.includes(repo))
        .map((repo) => hit({ repo })) };
    }
    return { rows: [
      hit({ repo: extra, content: "issue text" }),
      hit({ content: "issue text" }),
      hit({ repo: "sample-held", content: "unmatched" }),
    ] };
  });
  const report = await evaluateCorpus({
    root: benchRoot, corpus: "pooled", chunkers: ["naive"], ks: [1, 2], db, embed,
  });
  expect(report.settings).toMatchObject({
    chunksPerChunker: { naive: 4 },
    reposPerChunker: { naive: 3 },
    distractorReposPerChunker: { naive: 1 },
  });
  expect(report.settings.queries.map(({ taskId }) => taskId)).toEqual(["sample-dev", "sample-held"]);
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining("embedding <=>"),
    [vectorString(vector), "pooled", "naive", ["sample-dev", "sample-held", extra], 50]);
  for (const ranker of ["embedding", "bm25"]) {
    const [within, all] = report.details.filter((row) =>
      row.taskId === "sample-dev" && row.ranker === ranker && row.filter === "source-only",
    );
    expect(within.atK[0]).toMatchObject({ hit: true, ownRepoChunks: 1, distractorChunks: 0 });
    expect(all.atK).toMatchObject([
      { hit: false, fileRecall: 0, distractorChunks: 1 },
      { hit: true, fileRecall: 1, lineReciprocalRank: 0.5, fileReciprocalRank: 0.5, distractorChunks: 1 },
    ]);
  }
  expect(report.summary.find((row) => row.split === "dev" && row.ranker === "bm25" &&
    row.scope === "all-repos" && row.filter === "source-only" && row.k === 2,
  )).toMatchObject({ n: 1, fileRecall: 1, lineMrr: 0.5, fileMrr: 0.5 });
});
it.each([
  { rows: [], message: "has no chunks for ast" },
  { rows: [inventory[2]], message: "has no ast chunks for task sample-held" },
])(
  "fails before embedding if corpus coverage is missing",
  async ({ rows, message }) => {
    const { db, embed } = fakeDb();
    db.query.mockResolvedValueOnce({ rows });
    await expect(
      evaluateCorpus({
        root: benchRoot,
        corpus: "bench",
        chunkers: ["ast"],
        rankers: ["embedding"],
        ks: [1],
        db,
        embed,
      }),
    ).rejects.toThrow(message);
    expect(embed).not.toHaveBeenCalled();
  },
);

const args = ["eval", "--corpus", "bench"];
const env = {
  DATABASE_URL: "postgres://fake:example-secret@localhost/example",
};

it("runs BM25-only without invoking the embedder or applying the embedding candidate cap", async () => {
  const { db, embed } = fakeDb();
  const queryKeywords = "issue text";
  const keyword = {
    repo: "sample-dev",
    path: "src/app.py",
    start_line: 5,
    end_line: 5,
    symbol: "example",
    kind: "function",
    content: queryKeywords,
  };
  db.query.mockResolvedValueOnce({ rows: inventory }).mockResolvedValueOnce({
    rows: [
      ...Array.from({ length: 51 }, (_, i) => ({
        ...keyword,
        path: `a/tests/test_${i}.py`,
      })),
      keyword,
      { ...keyword, repo: "sample-held", content: "unknown" },
    ],
  });
  const stdout = vi.fn();
  const path = join(tmp, "bm25.json");
  expect(
    await main(
      [...args, "--chunkers", "naive", "--rankers", "bm25", "--json", path],
      {
        env,
        makeDatabase: () => db,
        embed,
        benchRoot,
        stdout,
      },
    ),
  ).toBe(0);
  expect(embed).not.toHaveBeenCalled();
  expect(db.query).toHaveBeenCalledTimes(2);
  expect(db.query.mock.calls[1]).toEqual([
    expect.stringMatching(
      /SELECT repo, path, start_line, end_line, symbol, kind, content\s+FROM[\s\S]+WHERE corpus = \$1 AND chunker = \$2/,
    ),
    ["bench", "naive"],
  ]);
  const report = JSON.parse(await readFile(path, "utf8"));
  expect(report.settings.rankers).toEqual(["bm25"]);
  expect(report.details).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        taskId: "sample-dev",
        ranker: "bm25",
        scope: "within-repo",
        filter: "all-files",
        firstHitRank: 52,
      }),
      expect.objectContaining({
        taskId: "sample-dev",
        ranker: "bm25",
        scope: "within-repo",
        filter: "source-only",
        firstHitRank: 1,
        firstHitDistance: null,
        firstHitScore: expect.any(Number),
      }),
    ]),
  );
});

it("keeps the embedding queries, detail rows, and aggregate rows when both rankers run", async () => {
  const options = {
    root: benchRoot,
    corpus: "bench",
    chunkers: ["naive", "ast"],
    ks: [1, 3],
  } as const;
  const baseline = fakeDb();
  const both = fakeDb();
  const embedding = await evaluateCorpus({
    ...options,
    ...baseline,
    rankers: ["embedding"],
  });
  const combined = await evaluateCorpus({
    ...options,
    ...both,
    rankers: ["embedding", "bm25"],
  });
  expect(both.embed.mock.calls).toEqual(baseline.embed.mock.calls);
  expect(
    both.db.query.mock.calls.filter(([sql]) => sql.includes("embedding <=>")),
  ).toEqual(
    baseline.db.query.mock.calls.filter(([sql]) =>
      sql.includes("embedding <=>"),
    ),
  );
  expect(
    both.db.query.mock.calls.filter(([sql]) =>
      sql.includes("ORDER BY repo, path"),
    ),
  ).toEqual([
    [
      expect.stringContaining("WHERE corpus = $1 AND chunker = $2"),
      ["bench", "naive"],
    ],
    [
      expect.stringContaining("WHERE corpus = $1 AND chunker = $2"),
      ["bench", "ast"],
    ],
  ]);
  expect(
    combined.summary.filter(({ ranker }) => ranker === "embedding"),
  ).toEqual(embedding.summary);
  expect(
    combined.details.filter(({ ranker }) => ranker === "embedding"),
  ).toEqual(embedding.details);
  expect(
    combined.details.some(
      ({ ranker, firstHitScore }) =>
        ranker === "bm25" && typeof firstHitScore === "number",
    ),
  ).toBe(true);
});

it.each([
  {
    flags: ["--chunkers", "naive,other"],
    error: "--chunkers must contain only naive or ast.",
  },
  {
    flags: ["--rankers", "embedding,other"],
    error: "--rankers must list embedding or bm25 without duplicates.",
  },
  {
    flags: ["--rankers", "bm25,bm25"],
    error: "--rankers must list embedding or bm25 without duplicates.",
  },
  {
    flags: ["--rankers", ""],
    error: "--rankers must list embedding or bm25 without duplicates.",
  },
  {
    flags: ["--rankers", "embedding,"],
    error: "--rankers must list embedding or bm25 without duplicates.",
  },
  {
    flags: ["--rankers", "bm25", "--rankers", "bm25"],
    error: "--rankers can only be specified once.",
  },
  { flags: ["--ks", "0,5"], error: "--ks must contain integers from 1 to 20." },
  {
    flags: ["--ks", "1,21"],
    error: "--ks must contain integers from 1 to 20.",
  },
  { flags: ["--ks", "1.5"], error: "--ks must contain integers from 1 to 20." },
  { flags: ["--ks", "1,"], error: "--ks must contain integers from 1 to 20." },
  { flags: ["--json", ""], error: "--json requires a non-empty output path." },
  { flags: ["--k", "3"], error: "Invalid retrieval options." },
  { flags: ["--unknown"], error: "Invalid retrieval options." },
])("rejects invalid eval flags $flags", async ({ flags, error }) => {
  const stderr = vi.fn();
  const makeDatabase = vi.fn();
  expect(await main([...args, ...flags], { env, stderr, makeDatabase })).toBe(
    2,
  );
  expect(stderr).toHaveBeenCalledWith(error);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining("retrieval eval"),
  );
  expect(makeDatabase).not.toHaveBeenCalled();
});

it("rejects JSON destinations inside bench/tasks and through a directory link", async () => {
  const target = join(benchRoot, "output.json");
  await expect(evaluationOutputPath(target, benchRoot)).rejects.toThrow(
    "outside bench/tasks",
  );
  const link = join(tmp, "linked");
  await symlink(
    benchRoot,
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    evaluationOutputPath(join(link, "output.json"), benchRoot),
  ).rejects.toThrow("outside bench/tasks");
});

it("writes redacted JSON and emits a readable summary through the eval command", async () => {
  const { db, embed } = fakeDb();
  const stdout = vi.fn();
  const path = join(tmp, "evaluation.json");
  const command = ["eval", "--corpus", "example-secret", "--json", path];
  expect(
    await main(command, {
      env,
      makeDatabase: () => db,
      embed,
      benchRoot,
      stdout,
    }),
  ).toBe(0);
  expect(stdout).toHaveBeenCalledWith(
    "Retrieval evaluation for [redacted] (2 tasks)",
  );
  const raw = await readFile(path, "utf8");
  expect(raw).not.toContain("example-secret");
  expect(JSON.parse(raw)).toMatchObject({
    settings: {
      corpus: "[redacted]",
      chunkers: ["naive", "ast"],
      rankers: ["embedding", "bm25"],
      ks: [1, 3, 5],
    },
    missingGoldRows: 8,
  });
  expect(db.close).toHaveBeenCalledTimes(1);
  expect(db.connect).not.toHaveBeenCalled();
});
