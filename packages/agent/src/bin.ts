#!/usr/bin/env node
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { main } from "./cli.js";

try {
  loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
    process.stderr.write("Could not load .env.\n");
    process.exitCode = 2;
  }
}

if (process.exitCode !== 2)
  process.exitCode = await main(process.argv.slice(2));
