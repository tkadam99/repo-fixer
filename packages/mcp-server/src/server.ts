import { readFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createToolbox } from "@repo-fixer/tools";
import { z } from "zod";

const { version } = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const string = z.string();
const line = z.int().min(1).optional();
const path = string.optional();
const schemas = {
  list_files: z.strictObject({ path }),
  read_file: z.strictObject({ path: string, start_line: line, end_line: line }),
  search_text: z.strictObject({ pattern: string, path }),
  edit_file: z.strictObject({
    path: string,
    old_string: string,
    new_string: string,
  }),
  search_symbols: z.strictObject({
    name: string,
    path,
    prefix: z.boolean().optional(),
  }),
  run_tests: z.strictObject({}),
};

function result(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

interface ServerOptions {
  root: string;
  allowEdits: boolean;
  protectedPaths: string[];
  runTests?: () => Promise<{ text: string; isError: boolean }>;
}

export function createRepositoryServer({
  root,
  allowEdits,
  protectedPaths,
  runTests,
}: ServerOptions) {
  const server = new Server(
    { name: "repo-fixer", version },
    { capabilities: { tools: {} } },
  );
  const toolbox = createToolbox({
    workspaceDir: root,
    protectedPaths,
    searchSymbols: true,
  });
  const available = new Map(
    toolbox.definitions
      .filter(
        ({ name }) =>
          Object.hasOwn(schemas, name) && (name !== "edit_file" || allowEdits),
      )
      .map(({ name, description }) => [name, description]),
  );
  if (runTests) {
    available.set(
      "run_tests",
      "Run the configured test command on the host in the repository directory.",
    );
  }

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...available].map(([name, description]) => {
      const inputSchema = z.toJSONSchema(schemas[name as keyof typeof schemas]);
      delete inputSchema.$schema;
      return { name, description, inputSchema };
    }),
  }));
  // Validate here so unknown tools and malformed inputs never echo client data.
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const { name } = params;
    if (!available.has(name)) return result("Unknown tool.", true);
    try {
      const args = schemas[name as keyof typeof schemas].safeParse(
        params.arguments ?? {},
      );
      if (!args.success) return result("Invalid tool arguments.", true);
      if (name === "run_tests" && runTests) {
        const response = await runTests();
        return result(response.text, response.isError);
      }
      const response = await toolbox.execute({
        id: name,
        name,
        arguments: args.data,
      });
      return result(response.content, response.isError);
    } catch {
      return result(
        name === "run_tests"
          ? "Could not run the test command."
          : "Could not complete the tool request.",
        true,
      );
    }
  });
  return server;
}
