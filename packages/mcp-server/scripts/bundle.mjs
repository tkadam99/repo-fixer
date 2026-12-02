import { chmod, readFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const outfile = fileURLToPath(new URL("../bundle/bin.js", import.meta.url));
const banner = "#!/usr/bin/env node";
const source = await readFile(
  new URL("../src/bin.ts", import.meta.url),
  "utf8",
);
const { metafile } = await build({
  absWorkingDir: packageDir,
  stdin: {
    // The standalone bundle gets its own banner while tsc keeps the source shebang.
    contents: source.replace(/^#![^\n]*\n/, ""),
    loader: "ts",
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    sourcefile: "bin.ts",
  },
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: banner },
  sourcemap: false,
  minify: false,
  external: ["@modelcontextprotocol/sdk", "zod"],
  metafile: true,
});
await chmod(outfile, 0o755);
for (const input of Object.keys(metafile.inputs))
  process.stdout.write(input + "\n");
