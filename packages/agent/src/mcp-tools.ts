import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  DEFAULT_INHERITED_ENV_VARS,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createToolbox } from "@repo-fixer/tools";
import type { Toolbox, ToolboxOptions } from "@repo-fixer/tools";

const remoteNames = new Set([
  "list_files",
  "read_file",
  "search_text",
  "edit_file",
]);
const serverBin = fileURLToPath(
  new URL("../../mcp-server/dist/bin.js", import.meta.url),
);
const inherited = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "SystemRoot",
  "windir",
  "COMSPEC",
  "PATHEXT",
];

function serverEnvironment(): Record<string, string> {
  // The SDK merges its defaults before spawning. Node skips undefined entries
  // and requires an own coverage entry to suppress automatic forwarding.
  const env: Record<string, string | undefined> = Object.fromEntries(
    [...DEFAULT_INHERITED_ENV_VARS, "NODE_V8_COVERAGE"].map((name) => [
      name,
      undefined,
    ]),
  );
  if (process.platform === "win32") {
    // libuv fills these keys from the parent when they are absent.
    for (const name of [
      "HOMEDRIVE",
      "HOMEPATH",
      "LOGONSERVER",
      "SYSTEMDRIVE",
      "USERDOMAIN",
      "USERNAME",
    ]) {
      env[name] = "";
    }
  }
  for (const name of inherited) {
    const sdkName =
      process.platform === "win32"
        ? DEFAULT_INHERITED_ENV_VARS.find(
            (key) => key.toUpperCase() === name.toUpperCase(),
          )
        : undefined;
    env[sdkName ?? name] = process.env[name];
  }
  return env as Record<string, string>;
}

async function waitForExit(pid: number) {
  const deadline = performance.now() + 6_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (performance.now() >= deadline)
      throw new Error("Could not confirm the MCP server stopped.");
    await delay(25);
  }
}

interface McpToolboxOptions {
  workspaceDir: string;
  protectedPaths: readonly string[];
  serverCommand?: readonly [string, ...string[]];
  extraTools?: ToolboxOptions["runTests"];
}

export async function createMcpToolbox({
  workspaceDir,
  protectedPaths,
  serverCommand: [command, ...args] = [process.execPath, serverBin],
  extraTools,
}: McpToolboxOptions): Promise<Toolbox & { close(): Promise<void> }> {
  const local = createToolbox({
    workspaceDir,
    protectedPaths,
    runTests: extraTools,
  });
  const client = new Client({ name: "repo-fixer-agent", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command,
    args: [
      ...args,
      "--root",
      workspaceDir,
      "--allow-edits",
      ...protectedPaths.flatMap((path) => ["--protect", path]),
    ],
    env: serverEnvironment(),
    stderr: "ignore",
  });
  let closing: Promise<void> | undefined;
  let serverPid: number | null = null;
  function close(): Promise<void> {
    return (closing ??= (async () => {
      const pid = serverPid ?? transport.pid;
      try {
        await client.close();
      } finally {
        await transport.close();
        if (pid !== null) await waitForExit(pid);
      }
    })());
  }

  try {
    const connecting = client.connect(transport);
    // The SDK spawns immediately and can clear its PID on an initialization failure.
    serverPid = transport.pid;
    await connecting;
    const { tools } = await client.listTools();
    const definitions = local.definitions.map((definition) => {
      if (!remoteNames.has(definition.name)) return definition;
      const tool = tools.find(({ name }) => name === definition.name);
      if (!tool)
        throw new Error("The MCP server is missing a repository tool.");
      return {
        name: tool.name,
        description: tool.description ?? definition.description,
        parameters: tool.inputSchema,
      };
    });
    const edited = new Set<string>();
    return {
      definitions,
      editedFiles: () => [...edited],
      async execute(call) {
        if (call.parseError !== undefined || !remoteNames.has(call.name))
          return local.execute(call);

        try {
          const response = CallToolResultSchema.parse(
            await client.callTool({
              name: call.name,
              arguments: call.arguments,
            }),
          );
          const content = response.content
            .flatMap((item) => (item.type === "text" ? [item.text] : []))
            .join("\n");
          const isError = response.isError === true;
          if (
            !isError &&
            call.name === "edit_file" &&
            typeof call.arguments.path === "string"
          ) {
            // The shared toolbox returns the canonical workspace-relative path.
            edited.add(
              /^Edited (.*)\.$/s.exec(content)?.[1] ?? call.arguments.path,
            );
          }
          return { content, isError };
        } catch {
          return { content: "Could not call the MCP tool.", isError: true };
        }
      },
      close,
    };
  } catch (error) {
    await close();
    throw new Error("Could not start the MCP toolbox.", { cause: error });
  }
}
