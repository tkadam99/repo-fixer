# repo-fixer MCP server

This local MCP server exposes repository tools over stdio. File tools are read-only by default. It uses the same workspace toolbox as the repo-fixer agent.

This guide describes version **0.1.0**. The server was manually checked with MCP Inspector for tool discovery, file reads, symbol search, and refusal of protected edits and path traversal.

**`--test-command` runs on the host with the server's permissions. Use it only with code you trust or run the server inside a container.**

## Install

After version 0.1.0 is published, install it with `npm install -g @tkadam99/repo-fixer-mcp`. The installed executable is `repo-fixer-mcp`. You can also run it directly with `npx`.

## Usage

```sh
npx @tkadam99/repo-fixer-mcp --root <dir>
```

`--root` selects the existing directory to expose. The server waits for an MCP client on stdin. It writes protocol messages to stdout and diagnostics to stderr.

## Install from source

Use a Node.js version supported by the root package, such as Node 22.13 or later on the 22.x release line. From the repository root:

```sh
npm ci
npm run build
node packages/mcp-server/dist/bin.js --root .
```

## Claude Desktop and other MCP clients

Add this entry to your client's stdio configuration. Replace the workspace path with the directory you want to expose.

```json
{
  "mcpServers": {
    "repo-fixer": {
      "command": "npx",
      "args": [
        "-y",
        "@tkadam99/repo-fixer-mcp@0.1.0",
        "--root",
        "/absolute/path/to/workspace"
      ]
    }
  }
}
```

For a source checkout, use `node` as the command and put the absolute path to `packages/mcp-server/dist/bin.js` first in `args`, followed by `--root` and the workspace path.

## Flags

`--root` must point to an existing directory. Add `--allow-edits` to enable edits. Repeat `--protect` with workspace-relative paths to block edits to files or directories. The default protected-path list is empty.

Add `--test-command` followed by one argument such as `"python -m pytest -q"` to enable tests. The server splits that argument on whitespace and supports single and double quotes for grouping. It passes an executable and argument array directly to the operating system, with no shell expansion, pipelines, or redirection. On Windows, choose an executable such as `python.exe` or `node.exe`.

The test command receives `PATH`, `HOME`, `USERPROFILE`, `TMPDIR`, `TMP`, `TEMP`, `LANG`, and `LC_ALL` when set. On Windows it also receives `SystemRoot`, `windir`, `COMSPEC`, and `PATHEXT`. Repeat `--pass-env <NAME>` to forward extra variables from the server's environment. `LLM_API_KEY` and `DATABASE_URL` are excluded, and naming either with `--pass-env` exits with a usage error.

## Tools

The server lists four tools by default, five with either optional tool enabled, and six with both enabled.

| Tool             | Arguments                      | Behavior                                                                                                                                                            |
| ---------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_files`     | `path?`                        | Lists a directory. Defaults to the workspace root.                                                                                                                  |
| `read_file`      | `path, start_line?, end_line?` | Reads numbered lines from a text file.                                                                                                                              |
| `search_text`    | `pattern, path?`               | Finds a literal substring in text files.                                                                                                                            |
| `edit_file`      | `path, old_string, new_string` | Replaces one exact occurrence. Requires `--allow-edits`.                                                                                                            |
| `search_symbols` | `name, path?, prefix?`         | Finds simple Python and JavaScript/TypeScript definitions. Returns `path:line: kind name`. Matches are case-sensitive and exact unless `prefix` is true.            |
| `run_tests`      | None                           | Runs the configured host command with a 60-second timeout and returns up to the last 8,000 characters of combined, path-redacted output. Requires `--test-command`. |

Symbol search uses regexes on individual lines and may miss definitions split over multiple lines. It skips `.git`, `node_modules`, `__pycache__`, symlinks, binary files, and files over the toolbox size limit. It returns up to 40 results and marks truncation.

## Safety

File tools take workspace-relative paths and reject directory traversal and symlinks. They hide Git metadata and cap file reads and output. Protected paths block edits. Clients can still read ordinary files within the selected directory, so choose a root that contains only files you intend to expose.

The workspace is the test command's working directory. The command inherits only the allowed environment variables and runs with the server's filesystem and network access. File-tool protections do not apply to that process.
