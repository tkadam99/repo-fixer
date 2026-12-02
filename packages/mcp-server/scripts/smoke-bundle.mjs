import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function waitForExit(pid) {
  const deadline = Date.now() + 6_000;
  do {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error("MCP smoke server is still running.");
}

async function expectText(client, name, args, expected) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, name + " returned an error");
  assert.deepEqual(result.content, [{ type: "text", text: expected }]);
}

const bin = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("../bundle/bin.js", import.meta.url));
const { version } = JSON.parse(
  await readFile(resolve(dirname(bin), "../package.json"), "utf8"),
);
const root = await mkdtemp(join(tmpdir(), "repo-fixer-bundle-smoke-"));
const client = new Client({
  name: "repo-fixer-bundle-smoke",
  version,
});
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [bin, "--root", root],
});
let pid;
try {
  await writeFile(join(root, "sample.txt"), "bundle smoke check\n");
  const connecting = client.connect(transport, { timeout: 10_000 });
  pid = transport.pid;
  await connecting;
  assert.ok(pid, "Expected the MCP child process to have a PID");
  assert.equal(client.getServerVersion()?.version, version);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map(({ name }) => name),
    ["list_files", "read_file", "search_text", "search_symbols"],
  );
  await expectText(client, "list_files", {}, "sample.txt");
  await expectText(
    client,
    "read_file",
    { path: "sample.txt" },
    "Total lines: 1\n1: bundle smoke check",
  );
} finally {
  try {
    await client.close();
    if (pid) await waitForExit(pid);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
process.stdout.write("MCP bundle smoke check passed.\n");
