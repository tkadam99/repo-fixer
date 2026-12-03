import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  {
    ignores: [
      "**/dist/",
      "**/.next/",
      "**/.env.local",
      "**/cache/",
      "**/coverage/",
      "packages/mcp-server/bundle/",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
);
