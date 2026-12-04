import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { TextDecoder } from "node:util";
import type { SourceFile } from "./types.js";

export const MAX_SOURCE_BYTES = 200 * 1024;
const extensions = new Set([".py", ".js", ".ts", ".jsx", ".tsx"]);
const skippedDirectories = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  "dist",
]);
const textControls = new Set([9, 10, 12, 13]);
const utf8 = new TextDecoder("utf-8", { fatal: true });

async function readSource(path: string): Promise<string | undefined> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return;
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!(await file.stat()).isFile()) return;
    const buffer = Buffer.allocUnsafe(MAX_SOURCE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_SOURCE_BYTES) return;
    const bytes = buffer.subarray(0, length);
    if (
      bytes.some(
        (byte) => (byte < 32 && !textControls.has(byte)) || byte === 127,
      )
    )
      return;
    try {
      return utf8.decode(bytes);
    } catch {
      return undefined;
    }
  } finally {
    await file.close();
  }
}

export async function walkSourceFiles(root: string): Promise<SourceFile[]> {
  if (!(await lstat(root)).isDirectory())
    throw new Error("Expected a repository directory.");
  const files: SourceFile[] = [];
  async function walk(directory: string, prefix: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      const path = prefix + entry.name;
      if (
        entry.isDirectory() &&
        !skippedDirectories.has(entry.name.toLowerCase())
      ) {
        await walk(fullPath, path + "/");
      } else if (entry.isFile() && extensions.has(extname(entry.name))) {
        const text = await readSource(fullPath);
        if (text !== undefined) files.push({ path, text });
      }
    }
  }
  await walk(root, "");
  return files;
}
