
# Project: repo-fixer

A TypeScript monorepo (npm workspaces) for an LLM repo-fixing agent plus an evaluation harness.

## Rules

- TypeScript strict mode. Node 20+. ESM modules.
- Packages live in packages/*, apps in apps/*. Shared types in packages/core.
- Never commit secrets. API keys come from .env (gitignored). Provide .env.example.
- Every LLM call goes through packages/llm. Temperature 0 by default. Responses are cached on disk by hash.
- Sandboxed code execution happens only in Docker containers with no network.
- Keep dependencies minimal. Prefer the Node standard library where reasonable.
- Add tests (Vitest) for core logic. Run `npm test` before finishing a task.
- Do not add features beyond the task. Ask before changing the structure.
