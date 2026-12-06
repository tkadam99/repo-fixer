import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import type { ToolCall, ToolDef } from "@repo-fixer/llm";
import { createWorkspaceRedaction } from "./redact.js";
import { symbolDefinition, symbolLanguage } from "./symbols.js";

export interface ToolboxLimits {
  maxOutputChars: number;
  maxReadLines: number;
  maxSearchResults: number;
  maxFileBytes: number;
}

export interface ToolboxOptions {
  workspaceDir: string;
  protectedPaths: readonly string[];
  limits?: Partial<ToolboxLimits>;
  runTests?: () => Promise<string>;
  searchSymbols?: boolean;
}

export interface ToolResult {
  content: string;
  isError: boolean;
  submitted?: string;
}

export interface Toolbox {
  definitions: ToolDef[];
  execute(call: ToolCall): Promise<ToolResult>;
  editedFiles(): string[];
}

const truncated = "[truncated]";
const ignored = new Set(["__pycache__", ".pytest_cache", ".git"]);
const defaults: ToolboxLimits = {
  maxOutputChars: 8000,
  maxReadLines: 400,
  maxSearchResults: 40,
  maxFileBytes: 200000,
};

const tools = {
  list_files: {
    description: "List entries in a directory.",
    fields: { path: "optionalString" },
  },
  read_file: {
    description:
      "Read numbered lines from a file. Each line is shown as 'N: text'; the 'N: ' prefix is not part of the file.",
    fields: {
      path: "string",
      start_line: "optionalInteger",
      end_line: "optionalInteger",
    },
  },
  search_text: {
    description:
      "Find a literal substring (not a regular expression) in text files. Results look like 'path:line: text'.",
    fields: { pattern: "string", path: "optionalString" },
  },
  search_symbols: {
    description: "Find function and class definitions by case-sensitive name.",
    fields: {
      name: "string",
      path: "optionalString",
      prefix: "optionalBoolean",
    },
  },
  edit_file: {
    description:
      "Replace one occurrence of old_string with new_string. old_string must match the file text exactly and occur once; copy it without any 'N: ' line-number prefix.",
    fields: { path: "string", old_string: "string", new_string: "string" },
  },
  submit: {
    description: "Submit the current changes.",
    fields: { summary: "optionalString" },
  },
  run_tests: {
    description:
      "Run the project's test suite on your current changes and return the pytest output.",
    fields: {},
  },
} as const;

type ToolName = keyof typeof tools;
type Fields<Name extends ToolName> = (typeof tools)[Name]["fields"];
type Arguments<Name extends ToolName> = {
  [
    Key in keyof Fields<Name> as Fields<Name>[Key] extends "string"
      ? Key
      : never
  ]: string;
} & {
  [
    Key in keyof Fields<Name> as Fields<Name>[Key] extends "string"
      ? never
      : Key
  ]?: Fields<Name>[Key] extends "optionalInteger"
    ? number
    : Fields<Name>[Key] extends "optionalBoolean"
      ? boolean
      : string;
};

class ToolError extends Error {}
class UnreadableTextError extends ToolError {}

function stripPytestElapsedTime(output: string): string {
  const count = String.raw`\d+ (?:passed|failed|skipped|deselected|xfailed|xpassed|warnings?|errors?)`;
  const summary = new RegExp(
    String.raw`^((?:=+ )?(?:${count}(?:, ${count})*|no tests ran)) in \d+(?:\.\d+)?s(?: \(\d+:\d{2}:\d{2}\))?(?=[ \t]*(?:=+[ \t]*)?\r?$)`,
    "gm",
  );
  return output.replace(summary, "$1");
}

function definitions(
  includeRunTests: boolean,
  includeSearchSymbols: boolean,
): ToolDef[] {
  const names = (Object.keys(tools) as ToolName[]).filter(
    (name) =>
      (name !== "run_tests" || includeRunTests) &&
      (name !== "search_symbols" || includeSearchSymbols),
  );
  return names.map((name) => {
    const { description, fields } = tools[name];
    const entries = Object.entries(fields);
    return {
      name,
      description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          entries.map(([key, type]) => [
            key,
            type === "optionalInteger"
              ? { type: "integer", minimum: 1 }
              : { type: type === "optionalBoolean" ? "boolean" : "string" },
          ]),
        ),
        required: entries
          .filter(([, type]) => type === "string")
          .map(([key]) => key),
        additionalProperties: false,
      },
    };
  });
}

function argumentsFor<Name extends ToolName>(
  name: Name,
  value: unknown,
): Arguments<Name> {
  const error = new ToolError("Invalid tool arguments.");
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw error;
  const fields = tools[name].fields;
  const input = value as Record<string, unknown>;
  const validated: Record<string, unknown> = {};
  if (Object.keys(input).some((field) => !Object.hasOwn(fields, field)))
    throw error;
  for (const [key, type] of Object.entries(fields)) {
    if (!Object.hasOwn(input, key)) {
      if (type === "string") throw error;
      continue;
    }
    const item = input[key];
    if (type === "optionalInteger") {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1)
        throw error;
    } else if (
      typeof item !== (type === "optionalBoolean" ? "boolean" : "string")
    ) {
      throw error;
    }
    validated[key] = item;
  }
  return validated as Arguments<Name>;
}

function pathParts(path: string): string[] {
  const slashPath = path.replaceAll("\\", "/").replace(/\/$/, "");
  const parts = slashPath.split("/");
  if (
    parts.some(
      (part) =>
        !part ||
        part === ".." ||
        /[:\0]/.test(part) ||
        (process.platform === "win32" && part !== "." && /[. ]$/.test(part)),
    )
  ) {
    throw new ToolError("Path must stay inside the workspace.");
  }
  return parts.filter((part) => part !== ".");
}

function comparisonSegment(part: string): string {
  return part.toLowerCase().replace(/[. ]+$/, "");
}

function isIgnored(part: string): boolean {
  return ignored.has(comparisonSegment(part));
}

function atOrUnder(parts: string[], parent: string[]): boolean {
  return parent.every((part, i) => parts[i] === part);
}

function localPath(root: string, absolute: string): string {
  const path = relative(root, absolute);
  if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
    throw new ToolError("Path must stay inside the workspace.");
  }
  return path.split(sep).join("/") || ".";
}

function displayName(entry: { name: string; isDirectory(): boolean }): string {
  return entry.isDirectory() ? `${entry.name}/` : entry.name;
}

async function directoryEntries(directory: string) {
  return (await readdir(directory, { withFileTypes: true })).filter(
    (entry) => !isIgnored(entry.name) && !entry.isSymbolicLink(),
  );
}

function compareNames(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function textLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

async function readText(
  path: string,
  size: number,
  maximum: number,
): Promise<string> {
  if (size > maximum)
    throw new UnreadableTextError("File exceeds the size limit.");
  const contents = await readFile(path);
  if (contents.length > maximum)
    throw new UnreadableTextError("File exceeds the size limit.");
  if (contents.includes(0))
    throw new UnreadableTextError("Binary files cannot be read.");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      contents,
    );
  } catch {
    throw new UnreadableTextError("File is not valid UTF-8 text.");
  }
}

function lf(text: string): string {
  return text.replace(/\r\n|\r/g, "\n");
}

function rawOffset(text: string, normalizedOffset: number): number {
  let raw = normalizedOffset;
  for (const match of text.matchAll(/\r\n/g)) {
    if (match.index >= raw) break;
    raw++;
  }
  return raw;
}

function replaceText(
  text: string,
  oldString: string,
  newString: string,
): string {
  if (!oldString) throw new ToolError("old_string must not be empty.");
  const normalized = lf(text);
  const needle = lf(oldString);
  const first = normalized.indexOf(needle);
  if (first < 0) throw new ToolError("old_string was not found.");
  let count = 1;
  for (
    let next = normalized.indexOf(needle, first + 1);
    next >= 0;
    next = normalized.indexOf(needle, next + 1)
  )
    count++;
  if (count !== 1)
    throw new ToolError(
      `old_string occurs ${count} times. Include more surrounding lines to make it unique.`,
    );

  const start = rawOffset(text, first);
  const end = rawOffset(text, first + needle.length);
  const existingEndings = text.slice(start, end).match(/\r\n|\n|\r/g) ?? [];
  const firstEnding =
    existingEndings[0] ?? text.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  let index = 0;
  const replacement = lf(newString).replaceAll(
    "\n",
    () => existingEndings[index++] ?? firstEnding,
  );
  const updated = text.slice(0, start) + replacement + text.slice(end);
  const finalEnding = text.match(/(?:\r\n|\r|\n)$/)?.[0];
  if (!finalEnding) return updated.replace(/(?:\r\n|\r|\n)+$/, "");
  return updated.replace(/(?:\r\n|\r|\n)?$/, finalEnding);
}

async function writeText(
  path: string,
  text: string,
  mode: number,
): Promise<void> {
  const directory = await mkdtemp(join(dirname(path), ".repo-fixer-edit-"));
  const temporary = join(directory, "file");
  try {
    await writeFile(temporary, text, { mode });
    await rename(temporary, path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof ToolError) return error.message;
  if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
    return "File or directory does not exist.";
  }
  return "Could not access the workspace path.";
}

export function createToolbox({
  workspaceDir,
  protectedPaths,
  limits,
  runTests,
  searchSymbols = false,
}: ToolboxOptions): Toolbox {
  const root = resolve(workspaceDir);
  const maximum = { ...defaults, ...limits };
  if (
    !Object.values(maximum).every(
      (limit) => Number.isSafeInteger(limit) && limit > 0,
    ) ||
    maximum.maxOutputChars < truncated.length
  ) {
    throw new RangeError("Invalid toolbox limits.");
  }
  const protectedParts = protectedPaths.map((path) =>
    pathParts(path).map(comparisonSegment),
  );
  const edited = new Set<string>();
  let testRuns = 0;

  const { redactHostPaths, redactDiagnostic } = createWorkspaceRedaction(root);

  function capOutput(text: string, keepTail = false): string {
    if (text.length <= maximum.maxOutputChars) return text;
    const available = maximum.maxOutputChars - truncated.length;
    if (keepTail) return truncated + text.slice(text.length - available);
    return text.slice(0, available) + truncated;
  }

  function checkPath(parts: string[], editing: boolean) {
    const normalized = parts.map(comparisonSegment);
    if (normalized.includes(".git")) throw new ToolError("Path is reserved.");
    if (
      editing &&
      protectedParts.some((parent) => atOrUnder(normalized, parent))
    ) {
      throw new ToolError("Path is protected.");
    }
  }

  async function locate(path: string, editing = false) {
    const parts = pathParts(path);
    checkPath(parts, editing);
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory())
      throw new ToolError("Workspace must be a directory without symlinks.");
    const canonicalRoot = await realpath(root);
    let absolute = canonicalRoot;
    let info = rootInfo;
    for (const part of parts) {
      absolute = join(absolute, part);
      info = await lstat(absolute);
      if (info.isSymbolicLink())
        throw new ToolError("Symlinks are not allowed.");
    }
    absolute = await realpath(absolute);
    const name = localPath(canonicalRoot, absolute);
    checkPath(pathParts(name), editing);
    return { absolute, info, name, canonicalRoot };
  }

  async function listFiles({ path = "." }: Arguments<"list_files">) {
    const { absolute, info } = await locate(path);
    if (!info.isDirectory()) throw new ToolError("Expected a directory.");
    return (await directoryEntries(absolute))
      .sort((a, b) => compareNames(a.name, b.name))
      .map(displayName)
      .join("\n");
  }

  async function readFileLines({
    path,
    start_line = 1,
    end_line,
  }: Arguments<"read_file">) {
    if (end_line !== undefined && end_line < start_line)
      throw new ToolError("Invalid line range.");
    const { absolute, info } = await locate(path);
    if (!info.isFile()) throw new ToolError("Expected a file.");
    const lines = textLines(
      await readText(absolute, info.size, maximum.maxFileBytes),
    );
    const end = Math.min(end_line ?? lines.length, lines.length);
    const limitedEnd = Math.min(end, start_line - 1 + maximum.maxReadLines);
    const numbered = lines
      .slice(start_line - 1, limitedEnd)
      .map((line, index) => `${start_line + index}: ${line}`);
    if (limitedEnd < end) numbered.push(truncated);
    return [`Total lines: ${lines.length}`, ...numbered].join("\n");
  }

  async function* searchFiles(
    absolute: string,
    root: string,
    symbolsOnly = false,
  ): AsyncGenerator<{ name: string; text: string }> {
    const info = await lstat(absolute);
    if (info.isDirectory()) {
      const entries = await directoryEntries(absolute);
      // The trailing slash sorts each subtree by its complete path prefix.
      for (const entry of entries.sort((a, b) =>
        compareNames(displayName(a), displayName(b)),
      )) {
        if (symbolsOnly && comparisonSegment(entry.name) === "node_modules")
          continue;
        yield* searchFiles(join(absolute, entry.name), root, symbolsOnly);
      }
    } else if (info.isFile() && (!symbolsOnly || symbolLanguage(absolute))) {
      try {
        yield {
          name: localPath(root, absolute),
          text: await readText(absolute, info.size, maximum.maxFileBytes),
        };
      } catch (error) {
        if (!(error instanceof UnreadableTextError)) throw error;
      }
    }
  }

  async function searchText({ pattern, path = "." }: Arguments<"search_text">) {
    if (pattern === "") throw new ToolError("pattern must not be empty.");
    const { absolute, canonicalRoot, name } = await locate(path);
    if (pathParts(name).some(isIgnored)) return "";
    const matches: string[] = [];
    for await (const file of searchFiles(absolute, canonicalRoot)) {
      const lines = textLines(file.text);
      for (const [index, line] of lines.entries()) {
        if (!line.includes(pattern)) continue;
        if (matches.length === maximum.maxSearchResults)
          return [...matches, truncated].join("\n");
        matches.push(`${file.name}:${index + 1}: ${line}`);
      }
    }
    return matches.join("\n");
  }

  async function findSymbols({
    name,
    path = ".",
    prefix = false,
  }: Arguments<"search_symbols">) {
    if (name === "") throw new ToolError("name must not be empty.");
    const located = await locate(path);
    if (
      pathParts(located.name).some(
        (part) => isIgnored(part) || comparisonSegment(part) === "node_modules",
      )
    )
      return "";
    const matches: string[] = [];
    for await (const file of searchFiles(
      located.absolute,
      located.canonicalRoot,
      true,
    )) {
      const language = symbolLanguage(file.name);
      if (!language) continue;
      for (const [index, line] of textLines(file.text).entries()) {
        const symbol = symbolDefinition(line, language);
        if (
          !symbol ||
          !(prefix ? symbol.name.startsWith(name) : symbol.name === name)
        )
          continue;
        if (matches.length === maximum.maxSearchResults)
          return [...matches, truncated].join("\n");
        matches.push(
          `${file.name}:${index + 1}: ${symbol.kind} ${symbol.name}`,
        );
      }
    }
    return matches.join("\n");
  }

  async function editFile({
    path,
    old_string,
    new_string,
  }: Arguments<"edit_file">) {
    const { absolute, info, name } = await locate(path, true);
    if (!info.isFile()) throw new ToolError("Expected a file.");
    if (new_string.includes("\0"))
      throw new ToolError("Replacement must be text.");
    const text = await readText(absolute, info.size, maximum.maxFileBytes);
    const updated = replaceText(text, old_string, new_string);
    if (updated === text)
      throw new ToolError("The edit would not change the file.");
    await writeText(absolute, updated, info.mode);
    edited.add(name);
    return `Edited ${name}.`;
  }

  const handlers = {
    list_files: listFiles,
    read_file: readFileLines,
    search_text: searchText,
    search_symbols: findSymbols,
    edit_file: editFile,
    submit: ({ summary = "" }: Arguments<"submit">) => ({
      content: "submitted",
      submitted: summary,
    }),
    async run_tests() {
      if (!runTests) throw new ToolError("Unknown tool.");
      if (testRuns >= 4) throw new ToolError("run_tests limit reached.");
      testRuns += 1;
      try {
        return stripPytestElapsedTime(await runTests());
      } catch {
        throw new ToolError("Could not run tests.");
      }
    },
  };

  async function invoke<Name extends ToolName>(name: Name, args: unknown) {
    const handler = handlers[name] as (
      value: Arguments<Name>,
    ) => Promise<string> | { content: string; submitted: string };
    return handler(argumentsFor(name, args));
  }

  return {
    definitions: definitions(runTests !== undefined, searchSymbols),
    editedFiles: () => [...edited],
    async execute(call) {
      try {
        if (call.parseError !== undefined) {
          const detail = call.rawArguments
            ? call.parseError.replaceAll(call.rawArguments, "[redacted]")
            : call.parseError;
          throw new ToolError(`Invalid tool arguments: ${detail}`);
        }
        if (
          !Object.hasOwn(handlers, call.name) ||
          (call.name === "run_tests" && !runTests) ||
          (call.name === "search_symbols" && !searchSymbols)
        )
          throw new ToolError("Unknown tool.");
        const result = await invoke(call.name as ToolName, call.arguments);
        return typeof result === "string"
          ? {
              content: capOutput(
                await redactHostPaths(result),
                call.name === "run_tests",
              ),
              isError: false,
            }
          : {
              ...result,
              submitted: capOutput(await redactDiagnostic(result.submitted)),
              isError: false,
            };
      } catch (error) {
        return {
          content: capOutput(await redactDiagnostic(errorMessage(error))),
          isError: true,
        };
      }
    },
  };
}
