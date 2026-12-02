import { extname } from "node:path";

const scriptExtensions = new Set([".js", ".ts", ".tsx", ".jsx"]);
const pythonDefinition =
  /^\s*(?:async\s+)?(def|class)\s+([\p{ID_Start}_][\p{ID_Continue}]*)/u;
const scriptDefinition =
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class)(?:\s*\*\s*|\s+)([$_\p{ID_Start}][$_\p{ID_Continue}]*)/u;
const arrowDefinition =
  /^\s*(?:export\s+)?const\s+([$_\p{ID_Start}][$_\p{ID_Continue}]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[$_\p{ID_Start}][$_\p{ID_Continue}]*)\s*(?::[^=]+)?=>/u;

export function symbolLanguage(path: string) {
  const extension = extname(path).toLowerCase();
  if (extension === ".py") return "python";
  if (scriptExtensions.has(extension)) return "script";
}

export function symbolDefinition(line: string, language: "python" | "script") {
  const match = (
    language === "python" ? pythonDefinition : scriptDefinition
  ).exec(line);
  if (match)
    return {
      kind: match[1] === "class" ? "class" : "function",
      name: match[2],
    };
  if (language === "script") {
    const arrow = arrowDefinition.exec(line);
    if (arrow) return { kind: "function", name: arrow[1] };
  }
}
