import { expect, it, vi } from "vitest";
import { astChunker } from "../src/ast.js";
import type { PythonNode } from "../src/ast.js";

function node(
  type: string,
  start: number,
  end: number,
  children: PythonNode[] = [],
  fields: Record<string, PythonNode> = {},
  text = "",
): PythonNode {
  return {
    type,
    text,
    hasError: false,
    namedChildren: children,
    startPosition: { row: start - 1, column: 0 },
    endPosition: { row: end - 1, column: 1 },
    childForFieldName: (field) => fields[field] ?? null,
  };
}

function definition(
  type: string,
  name: string,
  start: number,
  end: number,
  body: PythonNode[],
) {
  return node(type, start, end, [], {
    name: node("identifier", start, start, [], {}, name),
    body: node("block", start + 1, end, body),
  });
}

function decorated(start: number, end: number, child: PythonNode) {
  return node("decorated_definition", start, end, [child], {
    definition: child,
  });
}

function fixture(rootNode: PythonNode) {
  const dispose = vi.fn();
  const parse = vi.fn(() => ({ rootNode, delete: dispose }));
  const loadParser = vi.fn(async () => ({ parse }));
  return { dispose, parse, loadParser };
}

it("keeps Python decorators, qualified symbols, class header and module code with exact CRLF line coverage", async () => {
  const lines = [
    "import sys",
    "COUNT = 2",
    "",
    "@traced",
    "def outer():",
    "    def inner():",
    "        return COUNT",
    "    return inner()",
    "",
    "@registered",
    "class Example:",
    '    """Example class."""',
    "    enabled = True",
    "    @staticmethod",
    "    def run():",
    "        return outer()",
    "    answer = COUNT",
    "",
    "result = Example.run()",
  ];
  const inner = definition("function_definition", "inner", 6, 7, [
    node("return_statement", 7, 7),
  ]);
  const outer = definition("function_definition", "outer", 5, 8, [
    inner,
    node("return_statement", 8, 8),
  ]);
  const method = definition("function_definition", "run", 15, 16, [
    node("return_statement", 16, 16),
  ]);
  const klass = definition("class_definition", "Example", 11, 17, [
    node("expression_statement", 12, 12),
    node("expression_statement", 13, 13),
    decorated(14, 16, method),
    node("expression_statement", 17, 17),
  ]);
  const { loadParser, parse, dispose } = fixture(
    node("module", 1, 19, [
      node("import_statement", 1, 1),
      node("expression_statement", 2, 2),
      decorated(4, 8, outer),
      decorated(10, 17, klass),
      node("expression_statement", 19, 19),
    ]),
  );
  const chunker = await astChunker({ loadParser });
  const chunks = chunker.chunk({
    repo: "py",
    path: "src/sample.py",
    text: lines.join("\r\n") + "\r\n",
  });
  expect(loadParser).toHaveBeenCalledTimes(1);
  expect(parse).toHaveBeenCalledWith(lines.join("\n"));
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(
    chunks.map(({ kind, symbol, startLine, endLine }) => [
      kind,
      symbol,
      startLine,
      endLine,
    ]),
  ).toEqual([
    ["module", undefined, 1, 3],
    ["function", "outer", 4, 8],
    ["function", "outer.inner", 6, 7],
    ["class", "Example", 10, 13],
    ["method", "Example.run", 14, 16],
    ["class-part", "Example", 17, 17],
    ["module", undefined, 18, 19],
  ]);
  for (const chunk of chunks) {
    expect(chunk.text).toBe(
      lines.slice(chunk.startLine - 1, chunk.endLine).join("\n"),
    );
  }
  const ranges = chunks.map(
    ({ startLine, endLine }) => `${startLine}:${endLine}`,
  );
  expect(new Set(ranges).size).toBe(chunks.length);
  for (const [i, line] of lines.entries()) {
    if (line.trim())
      expect(
        chunks.some(
          ({ startLine, endLine }) => startLine <= i + 1 && endLine >= i + 1,
        ),
      ).toBe(true);
  }
});

it("splits an oversized function only at statement boundaries", async () => {
  const lines = [
    "@capture",
    "def f():",
    "    title = (",
    '        "embedded string"',
    "    )",
    "    return title",
  ];
  const func = definition("function_definition", "f", 2, 6, [
    node("expression_statement", 3, 5),
    node("return_statement", 6, 6),
  ]);
  const { loadParser } = fixture(node("module", 1, 6, [decorated(1, 6, func)]));
  const chunker = await astChunker({ windowChars: 20, loadParser });
  expect(
    chunker.chunk({ repo: "py", path: "app.py", text: lines.join("\n") }),
  ).toEqual([
    {
      repo: "py",
      path: "app.py",
      startLine: 1,
      endLine: 2,
      kind: "function-part",
      symbol: "f",
      text: lines.slice(0, 2).join("\n"),
    },
    {
      repo: "py",
      path: "app.py",
      startLine: 3,
      endLine: 5,
      kind: "function-part",
      symbol: "f",
      text: lines.slice(2, 5).join("\n"),
    },
    {
      repo: "py",
      path: "app.py",
      startLine: 6,
      endLine: 6,
      kind: "function-part",
      symbol: "f",
      text: lines[5],
    },
  ]);
});

it("falls back on syntax errors and non-Python input while preserving unique overlong line ranges", async () => {
  const { loadParser, parse, dispose } = fixture({
    ...node("module", 1, 1),
    hasError: true,
  });
  const chunker = await astChunker({ windowChars: 5, loadParser });
  const broken = { repo: "py", path: "broken.py", text: "def broken(" };
  expect(chunker.chunk(broken)).toEqual([
    { ...broken, kind: "window", startLine: 1, endLine: 1 },
  ]);
  const js = { repo: "py", path: "app.ts", text: "let x = 5" };
  expect(chunker.chunk(js)).toEqual([
    { ...js, kind: "window", startLine: 1, endLine: 1 },
  ]);
  expect(parse).toHaveBeenCalledExactlyOnceWith(broken.text);
  expect(dispose).toHaveBeenCalledTimes(1);
});

it("reports the WASM loading failure without falling back or revealing the loader error", async () => {
  await expect(
    astChunker({
      loadParser: async () => {
        throw new Error("private filesystem detail");
      },
    }),
  ).rejects.toThrow("Could not load the tree-sitter Python WASM parser.");
});
