import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

async function hostPathPatterns(root: string): Promise<RegExp[]> {
  const paths = [root, resolve(tmpdir())];
  const canonical = await Promise.all(
    paths.map((path) => realpath(path).catch(() => path)),
  );
  const aliases = new Set(
    [...paths, ...canonical].flatMap((path) => [
      path.replaceAll("\\", "/"),
      path.replaceAll("/", "\\"),
    ]),
  );
  return [...aliases]
    .sort((a, b) => b.length - a.length)
    .map((path) => {
      const escaped = path.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
      return new RegExp(
        String.raw`(?<![\w./\\])${escaped}(?=$|[/\\\s"'<>|,;()[\]{}:])`,
        "g",
      );
    });
}

export function createWorkspaceRedaction(root: string) {
  let hostPatterns: Promise<RegExp[]> | undefined;

  async function redactHostPaths(text: string): Promise<string> {
    const patterns = await (hostPatterns ??= hostPathPatterns(root));
    return patterns.reduce(
      (result, pattern) => result.replace(pattern, "[path redacted]"),
      text,
    );
  }

  async function redactDiagnostic(text: string): Promise<string> {
    return (await redactHostPaths(text)).replace(
      /(?<![\w./\\])(?:[a-zA-Z]:[\\/]|\\\\|(?<!:)\/\/(?!\/)|\/(?![/*]))[^\s"'<>|,;()[\]{}]+/g,
      "[path redacted]",
    );
  }

  return { redactHostPaths, redactDiagnostic };
}
