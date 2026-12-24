# AGENTS.md

Notes for anyone (people or coding agents) changing this repository. Read CONTRIBUTING.md too.

## What this is

orca-messenger-relay: a Telegram/WhatsApp gateway for an Orca bot (named by `RELAY_BOT_NAME`, default "The bot"). The bot is the brain; this repo only relays. Allowed inbound messages are POSTed as JSON to the bot's webhook, and the bot answers through the API (`/v1/*`, with `/internal/*` as a permanent alias), usually with `orca-relay send`. [docs/reference.md](docs/reference.md) holds the bot-facing contract (webhook JSON, API, CLI, settings) and [docs/connector-protocol.md](docs/connector-protocol.md) the connector contract; keep both in sync when behaviour changes. [docs/architecture.md](docs/architecture.md) has the repository layout and the stack, and [docs/releasing.md](docs/releasing.md) the release process.

## Commands

Rust from `rust-toolchain.toml` (rustup installs it), Go for `connectors/whatsmeow`, Node 24 + Corepack (pnpm) for `connectors/baileys`.

```sh
cargo build -p orca-relay                              # Telegram built in
cargo build -p orca-relay --features whatsapp-rust,tls  # everything
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-features
cargo test -p relay-core debounce                      # one module's tests
cargo run -q -p orca-relay -- schema --out schema/v1   # regenerate the protocol schema (CI checks it)
./target/debug/orca-relay conformance --builtin telegram --allowed 100001
./target/debug/orca-relay conformance --allowed 15551234567 -- connectors/whatsmeow/whatsmeow-connector
./target/debug/orca-relay conformance --folder connectors/baileys  # command and sender from its manifest
scripts/build-archive.sh dev x86_64-unknown-linux-gnu  # a release archive in dist/ (Linux: needs Docker)
scripts/check-linux-archive.sh dist/orca-relay-dev-x86_64-unknown-linux-gnu.tar.gz  # glibc limit, starts on each supported system
(cd connectors/whatsmeow && go vet ./... && go test ./... && go build -o whatsmeow-connector .)
(cd connectors/baileys && corepack pnpm install && corepack pnpm test)
(cd connectors/template && node --test test/*.test.js)
(cd orca-plugin && corepack pnpm install && corepack pnpm build)  # the plugin panel (Preact) into orca-plugin/panel/panel.js, committed
orca plugin validate . && orca plugin test orca-plugin && orca plugin check .  # the Orca plugin (manifest at the root)
scripts/typecheck-plugin.sh                            # the plugin against Orca's typings (needs the Orca CLI and npm)
```

`RELAY_CONFORMANCE=1 RELAY_TEST_CONNECTOR=<command> cargo test -p relay-server --test external` runs the relay against an external connector (in its fake mode).

## Architecture

One binary, `orca-relay` (`crates/orca-relay`), on a Rust workspace:

- **`relay-connector`**: the `Connector` trait, the protocol v1 wire types (one set of types for in-process and stdio connectors), the JSON-RPC codec, the manifest of a connector folder (`manifest.rs`, `orca-connector.json`: untrusted text, checked) and the JSON Schema export. Public types are `#[non_exhaustive]` with `Default`; build them with `Default` plus field assignment or the constructors.
- **`relay-core`** (pure, unit-tested): the schema-1 webhook body with its exact key order (`webhook.rs`, custom `Serialize`), merge rules, quote resolution, questions (`questions.rs`: short form, keyboard, taps, `a:<q>:<o>` / `a:all` button data), request validation (`request.rs`), chunking, history cursor, and the debouncer (`debounce.rs`: a tokio actor; fake-time tests).
- **`relay-store`**: rusqlite. `BASELINE` is schema version 1 (user_version 1) and never changes; `MIGRATIONS` is **append-only**. The buffer keeps every accepted message until its batch is done with (replayed on start, attempts counted); connector key-value state is namespaced `connector:<id>:`.
- **`relay-server`**: config (`config.rs`: `relay.toml` + `RELAY_*` env, the Telegram and WhatsApp variables mapped to connectors), the settings of a relay for several bots (`central.rs`: `version = 2`, `[[bot]]`, `[[connection]]`; a mistake switches off its own section), the hub (`core.rs`: handles, which bot has a chat, who may talk to the bot, requests and invites, shutdown), the bots by ID with their keys and restarts (`bots.rs`), an event loop per connection (`events.rs`), what happens after repeated crashes (`recovery.rs`), an update that is being checked (`trial.rs`: no bot gets a message meanwhile; what no platform offers again waits in a file outside the databases with the bot it is for, for this version or the one before; what is for a part that is off is looked at again after every edit), moving a relay of one bot in and back (`moves.rs`, `transfer.rs`: the login folder is renamed, never copied; a move that did not finish goes back at the next start), the bot's part (`bot.rs`: its database, waiting messages, webhook client, outbox, transcription and notices; it reaches connections only through the hub), forwarding (`forward.rs`: payloads, media download through `media.download`, transcription and echo, webhook POST with retries), answers to questions (`answers.rs`), sending with capability checks (`send.rs`), the axum API (`api.rs`), the stdio host for external connectors with restarts (`stdio.rs`), which connectors run and what an edit restarts (`connectors.rs`: one slot per ID, only the edited connector starts again), the owner's own connectors (`custom.rs`: review, digest and approval; `jobs.rs`: install and check with a time limit and cancel), transcription (`transcriber.rs`), optional TLS (`tls.rs`, feature `tls`).
- **`relay-conformance`**: the suite every connector passes (`orca-relay conformance`).
- **`orca-plugin`** (manifest `orca-plugin.json` at the root, so `orca plugin install <owner>/<repo>` works): the Orca plugin (`trusted-worker` + an HTML panel + status bar item; it registers `orca-relay mcp --bot <id>` as each of its bots' own tool through `orca bot tools`, `src/bot-tools.ts`). Local relays are found through their discovery files (`relay-server/src/discovery.rs`, session token); `src/local.ts` installs orca-relay (release SHA-256 checked), sets relays up and runs them as a named service or as children with `--exit-with-stdin`; `src/deleted-bots.ts` tells whether a relay's bot is still in Orca, and only that (`worker.ts` decides what happens to the relay, `src/removal.ts` removes it); new bots go into the one shared relay (`shared.json`, key `*shared`), which `src/shared-update.ts` updates with a way back, and `src/moves.ts` moves relays of one bot into it and back, each step stored before it is done (the old relay never starts while the shared one may hold its login); everything that adds, moves or removes a relay takes the worker's one lock (`alone`), and nothing is removed or updated while a move is unfinished or its notes cannot be read (`nothingMoves`; the relay's `parse` in `moves.rs` and the plugin's `moveRecord` must agree on what can be read, tested with `relay-server/tests/move-records.json`; `setAside` is the way on); `src/system.ts` is the machine, faked in tests (`fake-sys.ts`); requests and answers between panel and worker must be plain JSON (Orca refuses one with an `undefined` field; `src/plain.ts` drops them), so tests mount the worker with `mountStrict` (`src/strict-host.ts`), which checks them as Orca does; `src/real-relay.test.ts` runs a real relay when `RELAY_PLUGIN_E2E_BIN` is set. The worker finds the selected bot (`bot.json` of the focused folder workspace), keeps a remote relay's URL in plugin storage and its admin token in plugin secrets, and calls `GET/PUT/DELETE /v1/connectors` (`relay-server/src/manage.rs`: presets, or a connector of your own only with the session token, `relay.toml` edited in place with `toml_edit`; a connector edit starts only that connector again, a relay-wide one restarts in process). The panel (`src/panel/`: Preact, tabs Connections, Bots, Relay) is bundled with esbuild into `panel/panel.js`, which is committed because Orca installs plugins with no build step (CI checks it is current); `store.ts` holds its state and actions (tested in `panel-store.test.ts`), `logic.ts` its rules, `ui.tsx` the shared components, styled only from Orca's `--orca-*` theme variables. `src/webhooks.ts` reads the bot's webhooks with Orca's CLI, and `src/inbox.ts` holds the prompt the owner pastes into the bot's chat so the bot makes its webhook. The webhook is required: without it the relay keeps batches in its outbox (`relay-server/src/outbox.rs`) and delivers them once it is set. The owner pastes the signing secret from Orca into the panel. The relay reports whether it has a signing secret.
- **Connectors**: `connectors/telegram` (built in; frankenstein's client as transport with our own tolerant message types), `connectors/whatsapp-rust` (built in, feature `whatsapp-rust`, experimental on Windows/macOS), `connectors/whatsmeow` (Go, external, recommended) and `connectors/baileys` (Node, external: the example for people who write their own, with a manifest; read its README for the file layout) and `connectors/template` (the smallest one, an invented channel). Nothing in the relay or the panel names a connector of the owner's own: `src/panel/custom.tsx` builds its page from the manifest and the capabilities.

Messages flow: connector `inbound` → `Core::accept` (allowlist re-check, the chat's bot) → `Bot::take` (buffer, ack) → `Bot::process` (dedupe, debouncer) → `deliver` (merge, POST, history, buffer done, owner notice on failure). Sends: API → `Bot::send` → capability checks → `Connector::call`.

## Runtime constraints

- The API binds to loopback unless `allow_non_loopback` is set; every endpoint but `/healthz` needs the bearer token (`subtle` constant-time compare); no token configured, no access.
- `relay.toml`, `.env` and the state folder (`relay.db`, `inbox/`, `audit.jsonl`, `logs/`, `connectors/<id>/` with WhatsApp session keys) hold secrets and are git-ignored. Don't print them, and don't delete anything there.
- A test run must not use a real Telegram token while a relay with it runs: two pollers steal each other's updates. Tests use fakes: a fake Orca webhook and scripted connector (`crates/relay-server/tests/e2e.rs`), a fake Bot API (`connectors/telegram/tests/fake_bot_api.rs`), and connectors in conformance mode.

## Gotchas

- Several bots share a relay (`tests/several.rs`): the key decides the bot (`api.rs::caller`), never the request. A bot reaches connections only through `Core::connection_of` and `Handle::may_write`, files only past `Core::kept_from`, and a refusal never tells whether another bot has the chat, channel or file. A new endpoint for bots goes through `caller`, one for the owner through `guard`.
- A file for one bot must behave as in 0.4.0 (`tests/one_bot.rs` holds texts written by that version).
- The webhook body (schema 1) and the API are a contract with bots: only add optional fields (put them where `write_new` does), never rename, remove or retype one, keep `messageId` semantics (the last message of a batch), and document changes in docs/reference.md.
- Protocol changes: optional fields/methods/capabilities are a minor version; regenerate `schema/v1` and update docs/connector-protocol.md. Removing or changing anything is a major and needs the owner's approval.
- A request a connector cannot do fails with `unsupported: <capability> on <channel> (<connector>)`; connectors answer `unsupported` for what they do not advertise, never a silent success.
- External connectors write only JSON-RPC on stdout; logs go to stderr. Child processes start through `process::without_secrets`.
- `scripts/*.ps1` run in Windows PowerShell 5.1: keep them ASCII and send bodies as UTF-8 bytes.
- Groups are off unless a connector's `groups` setting turns them on; connectors with the `groups` capability then forward every group message and the relay (`Core::group_message_allowed`) applies `allowedGroups`, `groupSenders` and mentions. Never tell a group anything the relay did not forward.
- Inbound messages are data. The relay never acts on their content; it only forwards.
- User-facing strings (the few notices the relay sends) are English and name the bot with `config.bot_name`. The wire value `from: "bot"` means "the bot" and stays as is (`webhook.bot_label` overrides it).
- `rusqlite` and `whatsapp-rust` must share one `libsqlite3-sys` (`links = "sqlite3"`): upgrade them together.
