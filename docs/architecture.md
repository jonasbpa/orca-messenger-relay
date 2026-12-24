# Architecture

orca-relay is one Rust binary that hosts connectors, batches what they receive, posts it to the bot's webhook and serves the API the bot answers through. [AGENTS.md](../AGENTS.md) has the module-level notes and the rules for changing each part.

## How a message travels

```
in:   connector ─► allowlist ─► SQLite buffer ─► debounce per chat ─► webhook POST ─► Orca bot
                                                 (media saved, voice notes transcribed)
out:  Orca bot ─► orca-relay send ─► HTTP API ─► capability check ─► connector
```

A message is acknowledged to the platform only after it is in the buffer, and it stays there until its batch is done with. After a crash the relay replays what is left. [Reference](reference.md) describes the webhook body, the batching rules and the API.

## The hub and the bots

```
connection ─► hub: which bot has this chat? ─► Nova's part  ─► Nova's webhook
                                            └► Atlas's part ─► Atlas's webhook
```

The hub owns the connections, who may talk, requests, invites and the API's door. Each bot's part has its own database, inbox, webhook client, outbox and transcription settings. A relay for one bot is the same code with one part. Each connection has its own event loop, one bot's settings start only that bot again, and a part that fails is off by itself. [Several bots](reference.md#several-bots) has the settings and the rules.

## Repository layout

| Path | Role |
| --- | --- |
| `crates/orca-relay` | The binary and its commands |
| `crates/relay-server` | The runtime: configuration, API, webhook delivery, connector host, transcription |
| `crates/relay-core` | Pure logic: webhook body, debounce, quotes, questions, request validation |
| `crates/relay-store` | SQLite store and migrations |
| `crates/relay-connector` | `Connector` trait, protocol v1 wire types, JSON-RPC codec, JSON Schema |
| `crates/relay-conformance` | The suite every connector must pass |
| `connectors/telegram` | Built-in Telegram connector (Rust) |
| `connectors/whatsapp-rust` | Built-in WhatsApp connector (Rust, experimental) |
| `connectors/whatsmeow` | External WhatsApp connector (Go) |
| `connectors/baileys` | External WhatsApp connector (Node), the example to read |
| `connectors/template` | The smallest connector, for an invented channel: a starting point to copy |
| `orca-plugin`, `orca-plugin.json` | Orca plugin (manifest at the root so Orca installs it from the repository): a sidebar panel that shows and edits every connection, bot and relay of the computer through the admin API (worker in TypeScript with no build step; the panel in Preact, bundled into `orca-plugin/panel/panel.js`) |
| `schema/v1` | Generated JSON Schema of the protocol and of a connector's manifest (checked in CI) |
| `scripts` | Windows helpers (send, history, Orca terminal), the release lockfile sync, and the build and Linux check of the release archives |
| `docs` | Setup guide, reference, protocol, connectors, releasing |

## Built with

| Layer | Technology |
| --- | --- |
| Language | [Rust](https://www.rust-lang.org) (edition 2024), one workspace |
| Runtime and HTTP | [Tokio](https://tokio.rs), [axum](https://github.com/tokio-rs/axum), [reqwest](https://github.com/seanmonstar/reqwest) with [rustls](https://github.com/rustls/rustls) |
| Storage | SQLite through [rusqlite](https://github.com/rusqlite/rusqlite) (bundled) |
| Telegram | Bot API through [frankenstein](https://github.com/ayrat555/frankenstein) |
| WhatsApp | [whatsmeow](https://github.com/tulir/whatsmeow) (Go connector), [Baileys](https://github.com/WhiskeySockets/Baileys) (Node connector), [whatsapp-rust](https://github.com/oxidezap/whatsapp-rust) (built in, experimental) |
| Connector protocol | [JSON-RPC 2.0](https://www.jsonrpc.org/specification) over stdio, schema from [schemars](https://github.com/GREsau/schemars), checked with [jsonschema](https://github.com/Stranger6667/jsonschema) |
| Transcription | [ffmpeg](https://ffmpeg.org) and [whisper.cpp](https://github.com/ggml-org/whisper.cpp) as child processes |
| Command line | [clap](https://github.com/clap-rs/clap) |
| Orca plugin | TypeScript worker (Orca's plugin API); panel in [Preact](https://preactjs.com), bundled with [esbuild](https://esbuild.github.io) |
| Releases | [Release Please](https://github.com/googleapis/release-please), GitHub Actions, GHCR |
