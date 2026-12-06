import { expect, test, vi } from "vitest";
import { withRetrievalTool } from "../src/retrieval-tool.js";

const chunk = {
  repo: "sample-dev",
  path: "src/sample.py",
  start_line: 3,
  end_line: 5,
  symbol: "Sample.run",
  kind: "method",
  content: "def run():\n    return True",
  distance: 0.123456,
};

function fixture() {
  const search = vi.fn().mockResolvedValue([chunk]);
  const direct = { definitions: [], editedFiles: () => [], execute: vi.fn() };
  const toolbox = withRetrievalTool(direct, { search, close: vi.fn() });
  const call = (arguments_: Record<string, unknown>) =>
    toolbox.execute({ id: "call", name: "retrieve_code", arguments: arguments_ });
  return { call, search };
}

test("returns original line ranges and source without repo prefixes or similarity scores", async () => {
  const { call, search } = fixture();
  const result = await call({ query: "  Find the method  " });
  expect(search).toHaveBeenCalledExactlyOnceWith("Find the method", 5);
  expect(result).toEqual({
    content: "src/sample.py:3-5 (Sample.run)\ndef run():\n    return True",
    isError: false,
  });
  expect((await call({ query: "find", k: 8 })).isError).toBe(false);
  expect(search).toHaveBeenLastCalledWith("find", 8);
});

test("rejects empty queries and k outside the supported range", async () => {
  const { call, search } = fixture();
  for (const query of ["", " \r\n", undefined]) {
    expect(await call({ query })).toMatchObject({ isError: true });
  }
  for (const k of [0, 9, 2.5, "5"]) {
    expect(await call({ query: "find", k })).toMatchObject({ isError: true });
  }
  expect(search).not.toHaveBeenCalled();
});

test("truncates queries and caps responses at whole chunk boundaries", async () => {
  const { call, search } = fixture();
  search.mockResolvedValueOnce([
    { ...chunk, content: "a".repeat(4_000) },
    { ...chunk, path: "src/excluded.py", content: "b".repeat(3_000) },
  ]);
  const output = await call({ query: "q".repeat(2_001) });
  expect(search).toHaveBeenCalledExactlyOnceWith("q".repeat(2_000), 5);
  expect(output.content.length).toBeLessThanOrEqual(6_000);
  expect(output.content).toContain("Query truncated to 2000 characters.");
  expect(output.content).toContain("a".repeat(4_000));
  expect(output.content).not.toContain("src/excluded.py");
  expect(output.content).toMatch(/Output truncated at a chunk boundary\.$/);
});

test("counts failures within the six-call limit and hides driver errors", async () => {
  const { call, search } = fixture();
  search.mockRejectedValueOnce(new Error("private driver detail"));
  expect(await call({ query: "find" })).toEqual({ content: "Could not retrieve code.", isError: true });
  for (let i = 1; i < 6; i++) {
    expect((await call({ query: "find" })).isError).toBe(false);
  }
  expect(await call({ query: "find" })).toEqual({ content: "retrieve_code limit reached.", isError: true });
  expect(search).toHaveBeenCalledTimes(6);
});
