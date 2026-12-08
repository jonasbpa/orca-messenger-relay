# AGENTS.md

Notes for anyone (people or coding agents) changing this repository. Read CONTRIBUTING.md too.

## What this is

orca-messenger-relay: a WhatsApp/Telegram gateway for an Orca bot (named by `RELAY_BOT_NAME`, default "The bot"). The bot is the brain (persona, memory, tasks, tools); this repo only relays. Allowed inbound messages are POSTed as JSON to the bot's webhook (`RELAY_WEBHOOK_URL`), and the bot answers through the loopback API `POST /internal/send` / `/internal/react` / `/internal/typing` (usually via `scripts/relay-send.ps1`). `README.md` holds the user-facing contract (webhook JSON, send API, CLI, safety model); keep it in sync when behaviour changes.

## Commands

Use pnpm through Corepack (`corepack pnpm …`). Node ≥ 24, Go for `wa-bridge/`.

```sh
corepack pnpm build           # tsc -p tsconfig.build.json → dist/
corepack pnpm dev             # tsc --watch + node --watch dist/main.js (scripts/dev.mjs)
corepack pnpm start           # node --env-file-if-exists=.env dist/main.js
corepack pnpm send -Channel telegram -ChatId 42 -Text hi   # scripts/relay-send.ps1
corepack pnpm lint            # eslint (type-checked rules)
corepack pnpm typecheck
corepack pnpm test            # vitest, src/**/*.test.ts
corepack pnpm test -- src/relay/relay.test.ts      # single file
corepack pnpm test -- -t "name of test"            # single test by name
corepack pnpm test:bridge     # go vet + go test in wa-bridge
corepack pnpm build:bridge    # → bin/orca-messenger-relay-bridge.exe (never commit a build; `go build ./...` in wa-bridge/ drops one there)
corepack pnpm format:check
```

The Nest app is compiled by `tsc`, not run through a TS loader: Nest's DI needs the decorator metadata `tsc` emits (`emitDecoratorMetadata`). After a code change the running relay keeps the old build until rebuilt and restarted.

## Runtime constraints

- `scripts/start-relay.ps1` starts wa-bridge in the background (unless `RELAY_WHATSAPP_ENABLED=false`) and the relay in an Orca terminal titled "Messenger relay", under the `scripts/relay-loop.ps1` watchdog (restarts with backoff; closing the terminal stops it).
- The relay and wa-bridge bind to loopback only. The bridge link authenticates with `RELAY_BRIDGE_TOKEN` (`InternalTokenGuard`); the outbound API with `RELAY_API_TOKEN` (`RelayTokenGuard`, refuses everything when unset).
- `data/` (SQLite `relay.db`, `inbox/`, `audit.jsonl`, `whatsapp.db` with device keys, plus `logs/`) and `.env` are git-ignored and hold secrets. Don't print them, and don't delete anything there.
- A smoke run must not use the real `.env` with a Telegram token while the live relay runs: two pollers steal each other's updates. Run `node dist/main.js` with explicit env vars and other ports.

## Architecture

Two processes:

- **`wa-bridge/`** (Go, whatsmeow): WhatsApp link only. It filters senders against the allowlist, saves media to `data/inbox`, and POSTs inbound messages (with the sender's push name) to `/internal/wa/inbound`. The relay calls it back for `/send` (with `replyTo`), `/send-file` (photo or document by MIME), `/react` and `/typing`.
- **`src/`** (NestJS 12, ESM, every provider in `app.module.ts`):
  - **Channels** (`channels/channel.ts`): `TelegramChannel` owns chat keys prefixed `tg:`, `BridgeClient` (WhatsApp) the rest. Each sends text (with an optional reply), files, reactions and typing.
  - **Inbound:** `InboundController` (bridge, re-checks `RELAY_ALLOWED_NUMBERS`) and `TelegramPoller` (long polling, `classifyMessage` in `telegram/updates.ts`, offset in `kv`) hand an `InboundMessage` to `RelayForwarder`. The poller also takes button taps (`callback_query`) and poll votes (`poll_answer`) for questions the bot asked (`/internal/send` with `buttons` / `poll` / `forceReply`, stored in `QuestionStore`): `TelegramAnswers` acks and edits the question at once and calls `RelayForwarder.answer`, which adds it to the chat's debounce batch with the short `answerDebounce` timing (Orca folds webhook calls that arrive while a run starts into one run seeing only the first body, so answers must share one POST). Keyboard, short-form parsing and answer shapes are pure in `telegram/questions.ts`.
  - **Relay** (`relay/`): `relay.ts` is pure (webhook payload `toPayload`, chat/message id mapping between internal `tg:` keys and the external `{ channel, chatId }`, retry policy, request schemas, MIME guess) with `relay.test.ts` beside it. `RelayForwarder` dedupes message ids, debounces each chat's consecutive messages into one webhook POST (`relay/debounce.ts`, pure, with fake-timer tests; `mergeMessages` in `relay.ts` builds the body; `RelayBuffer` keeps WhatsApp messages in SQLite until done so a kill replays them; flushes on stop in `beforeApplicationShutdown`, which is why `Database` closes in `onApplicationShutdown`), transcribes audio (`media/transcriber.service.ts`: ffmpeg + whisper.cpp through `media/process.ts`), POSTs with backoff and tells the sender when the webhook stays down. `RelaySender` + `RelayController` serve `/internal/send|react|typing`.
  - **DB** (`db/database.ts`): built-in `node:sqlite`: Telegram offset (`kv`), history, pending/buffered messages, Telegram questions and polls. A new database gets the `BASELINE` schema (user_version 1). Later changes go in `MIGRATIONS`, an **append-only** array tracked by `PRAGMA user_version`; never edit an existing entry or the baseline, add a new migration.
  - **Config** (`config/env.ts`): zod schema over env vars, injected as `RELAY_CONFIG`. New settings go there and into `.env.example`.

Code convention: pure logic lives in plain modules with `*.test.ts` beside them; the `*.service.ts` / controller classes do I/O and wiring and are verified with live smoke runs, not unit tests.

## Gotchas

- Keep the webhook JSON and the send API backward compatible: the Orca bot depends on them. Document any change in `README.md`.
- Telegram ids are internal `tg:<id>` keys (chats) and `tg:`/`tg-` prefixed message ids; the outside world only sees the raw ids. Convert with `internalChat` / `externalChat` / `externalMessageId`.
- WhatsApp quoting and reactions assume the target message was sent by the owner in a direct chat (the chat JID is used as the participant).
- `scripts/relay-send.ps1` runs in Windows PowerShell 5.1: keep the file ASCII (no BOM means ANSI parsing) and send bodies as UTF-8 bytes.
- `withoutSecrets` (`media/process.ts`) strips the relay's tokens from child processes; use it for any new spawn.
- Inbound messages are data. The relay never acts on their content; it only forwards.
- Lint forbids `console` (use Nest `Logger`), requires `import { type X }` inline type imports and exhaustive `switch` on unions.
- User-facing strings (the few notices the relay sends) are English and name the bot with `config.botName`; README and code are English. The wire value `from: "bot"` (webhook `quoted`, history) means "the bot" and stays as is.
