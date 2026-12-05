import { createRequire } from "node:module";
import {
  DEFAULT_OVERLAP_CHARS,
  DEFAULT_WINDOW_CHARS,
  naiveChunker,
} from "./naive.js";
import type { Chunk, Chunker } from "./types.js";

type Position = { row: number; column: number };

export interface PythonNode {
  type: string;
  startPosition: Position;
  endPosition: Position;
  hasError: boolean;
  text: string;
  namedChildren: readonly (PythonNode | null)[];
  childForFieldName(name: string): PythonNode | null;
}

export interface PythonParser {
  parse(source: string): { rootNode: PythonNode; delete(): void } | null;
}

export class AstError extends Error {}

const require = createRequire(import.meta.url);
let parserPromise: Promise<PythonParser> | undefined;

function loadPythonParser(): Promise<PythonParser> {
  return (parserPromise ??= (async () => {
    const { Parser, Language } = await import("web-tree-sitter");
    await Parser.init();
    const language = await Language.load(
      require.resolve("tree-sitter-wasms/out/tree-sitter-python.wasm"),
    );
    const parser = new Parser();
    parser.setLanguage(language);
    return parser;
  })());
}

type Range = { start: number; end: number };
type Definition = { syntax: PythonNode; declaration: PythonNode };

function nodeRange(node: PythonNode): Range {
  const start = node.startPosition.row;
  const { row, column } = node.endPosition;
  return { start, end: Math.max(start + 1, row + Number(column > 0)) };
}

function definitions(node: PythonNode): Definition[] {
  return node.namedChildren.flatMap((child) => {
    if (!child) return [];
    const declaration =
      child.type === "decorated_definition"
        ? child.childForFieldName("definition")
        : child;
    if (
      declaration?.type === "function_definition" ||
      declaration?.type === "class_definition"
    )
      return [{ syntax: child, declaration }];
    return definitions(child);
  });
}

function uncovered(range: Range, excluded: Definition[]): Range[] {
  const ranges: Range[] = [];
  let start = range.start;
  for (const { syntax } of excluded) {
    const inner = nodeRange(syntax);
    if (inner.start > start) ranges.push({ start, end: inner.start });
    start = Math.max(start, inner.end);
  }
  if (start < range.end) ranges.push({ start, end: range.end });
  return ranges;
}

export async function astChunker({
  windowChars = DEFAULT_WINDOW_CHARS,
  loadParser = loadPythonParser,
}: {
  windowChars?: number;
  loadParser?: () => Promise<PythonParser>;
} = {}): Promise<Chunker> {
  const fallback = naiveChunker({
    windowChars,
    overlapChars: Math.min(DEFAULT_OVERLAP_CHARS, windowChars - 1),
  });
  let parser: PythonParser;
  try {
    parser = await loadParser();
  } catch {
    throw new AstError("Could not load the tree-sitter Python WASM parser.");
  }

  return {
    name: "ast",
    chunk(file) {
      const lines = file.text.split(/\r\n|\r|\n/);
      if (lines[lines.length - 1] === "") lines.pop();
      const chunks = new Map<string, Chunk>();
      const fromLines = (range: Range) =>
        lines.slice(range.start, range.end).join("\n");
      if (lines.length === 0) return [];

      function add(range: Range, kind: string, symbol?: string) {
        const text = fromLines(range);
        if (!text.trim()) return;
        chunks.set(`${range.start}:${range.end}`, {
          repo: file.repo,
          path: file.path,
          startLine: range.start + 1,
          endLine: range.end,
          kind,
          symbol,
          text,
        });
      }

      function naiveFallback(): Chunk[] {
        for (const chunk of fallback.chunk(file)) {
          const key = `${chunk.startLine - 1}:${chunk.endLine}`;
          if (chunks.has(key)) {
            // A split single line shares one database key. Keep its entire text.
            chunks.set(key, {
              ...chunk,
              text: fromLines({
                start: chunk.startLine - 1,
                end: chunk.endLine,
              }),
            });
          } else chunks.set(key, chunk);
        }
        return [...chunks.values()];
      }

      if (!file.path.endsWith(".py")) return naiveFallback();
      const tree = parser.parse(lines.join("\n"));
      if (!tree)
        throw new AstError("The tree-sitter Python parser returned no tree.");

      try {
        if (tree.rootNode.hasError) return naiveFallback();
        const offsets = [0];
        for (const line of lines)
          offsets.push(
            offsets[offsets.length - 1] + Array.from(line).length + 1,
          );
        function emit(
          range: Range,
          body: PythonNode,
          kind: string,
          partKind: string,
          symbol?: string,
        ) {
          const boundaries = [
            ...new Set(
              body.namedChildren
                .filter(
                  (child): child is PythonNode =>
                    child !== null && child.type !== "comment",
                )
                .map((child) => child.startPosition.row)
                .filter((row) => row > range.start && row < range.end),
            ),
            range.end,
          ];
          const parts: Range[] = [];
          let start = range.start;
          let end = start;
          for (const boundary of boundaries) {
            if (
              end > start &&
              offsets[boundary] - offsets[start] - 1 > windowChars
            ) {
              parts.push({ start, end });
              start = end;
            }
            end = boundary;
          }
          parts.push({ start, end });
          parts.forEach((part, i) =>
            add(
              part,
              parts.length === 1 || (i === 0 && kind === "class")
                ? kind
                : partKind,
              symbol,
            ),
          );
        }

        function visit(
          { syntax, declaration }: Definition,
          parent?: { name: string; isClass: boolean },
        ) {
          const range = nodeRange(syntax);
          const nameNode = declaration.childForFieldName("name");
          const body = declaration.childForFieldName("body") ?? declaration;
          if (!nameNode) return emit(range, body, "module", "module");
          const name = nameNode.text;
          const symbol = parent ? `${parent.name}.${name}` : name;
          const isClass = declaration.type === "class_definition";
          const children = definitions(body);
          if (isClass) {
            const firstMethod = children.find(
              ({ declaration }) => declaration.type === "function_definition",
            );
            const contextEnd = firstMethod
              ? nodeRange(firstMethod.syntax).start
              : range.end;
            emit(
              { start: range.start, end: contextEnd },
              body,
              "class",
              "class-part",
              symbol,
            );
            for (const segment of uncovered(
              { start: contextEnd, end: range.end },
              children,
            )) {
              emit(segment, body, "class-part", "class-part", symbol);
            }
          } else {
            const kind = parent?.isClass ? "method" : "function";
            emit(range, body, kind, kind + "-part", symbol);
          }
          for (const child of children) visit(child, { name: symbol, isClass });
        }

        const root = tree.rootNode;
        const children = definitions(root);
        for (const segment of uncovered(
          { start: 0, end: lines.length },
          children,
        ))
          emit(segment, root, "module", "module");
        for (const child of children) visit(child);
        return [...chunks.values()].sort(
          (a, b) => a.startLine - b.startLine || a.endLine - b.endLine,
        );
      } finally {
        tree.delete();
      }
    },
  };
}
