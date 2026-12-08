# Contributing

Issues and pull requests are welcome. Keep changes small and focused.

## Setup

Node 24+ with Corepack, and Go 1.24+ for `wa-bridge/`.

```sh
corepack pnpm install
corepack pnpm build
```

## Before opening a pull request

```sh
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test:bridge
corepack pnpm format:check
```

## Guidelines

- **Stay a relay.** The bot decides what to do with a message; the relay only forwards, sends and stores what it needs for that. It never acts on message content.
- **Keep the contract.** The webhook JSON and the `/internal/*` API are used by running bots: changes must be backward compatible and documented in `README.md`.
- **Pure logic, tested.** Logic lives in plain modules with a `*.test.ts` beside them; `*.service.ts` and controllers do I/O and wiring.
- **Settings** go through the zod schema in `src/config/env.ts` and into `.env.example`.
- **Database migrations** are append-only (`src/db/database.ts`): never edit an existing one.
- **Lint rules:** no `console` (use Nest's `Logger`), inline `import { type X }`, exhaustive `switch` on unions.
- **PowerShell scripts** run on Windows PowerShell 5.1: keep them ASCII.
- **No secrets** in code, tests, fixtures or commits. Use obviously fake values (`15551234567`, chat id `42`).
- Commits follow [Conventional Commits](https://www.conventionalcommits.org/) and explain why.
