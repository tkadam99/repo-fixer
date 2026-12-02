#!/usr/bin/env node
import { realpath, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRepositoryServer } from "./server.js";
import {
  createTestRunner,
  parseTestCommand,
  validatePassEnv,
} from "./test-command.js";

const usage =
  'Usage: repo-fixer-mcp --root <dir> [--allow-edits] [--protect <path>]... [--test-command "<cmd>"] [--pass-env <NAME>]...';

async function configure() {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      "allow-edits": { type: "boolean", default: false },
      protect: { type: "string", multiple: true, default: [] },
      "test-command": { type: "string" },
      "pass-env": { type: "string", multiple: true, default: [] },
    },
  });
  const passEnv = values["pass-env"];
  validatePassEnv(passEnv);
  if (!values.root) throw new Error("Workspace root is required.");
  const root = await realpath(values.root);
  if (!(await stat(root)).isDirectory())
    throw new Error("Workspace root must be a directory.");
  const command = values["test-command"];
  return createRepositoryServer({
    root,
    allowEdits: values["allow-edits"],
    protectedPaths: values.protect,
    runTests:
      command === undefined
        ? undefined
        : createTestRunner(root, parseTestCommand(command), undefined, passEnv),
  });
}

const server = await configure().catch(() => {
  process.stderr.write(
    "Invalid workspace root or server options.\n" + usage + "\n",
  );
  process.exitCode = 2;
});

if (server) {
  server.onerror = () => process.stderr.write("MCP protocol error.\n");
  try {
    await server.connect(new StdioServerTransport());
  } catch {
    process.stderr.write("Could not start the MCP server.\n");
    process.exitCode = 1;
  }
}
