# orca-messenger-relay

A small, self-hosted gateway between **Telegram / WhatsApp** and an **[Orca](https://github.com/stablyai/orca) bot**. The bot is the brain (persona, memory, tools, tasks); the relay only moves messages:

- **In:** every message from an allowed sender is POSTed as JSON to the bot's webhook. Consecutive messages are batched, voice notes are transcribed locally (whisper.cpp), and photos, documents, audio and stickers are saved on disk and passed as paths (or download URLs when the relay runs on another machine).
- **Out:** the bot answers with `orca-relay send` (text, files, replies, reactions, typing, edits, deletes, stickers, locations, contacts, and on Telegram questions with inline buttons, polls or a forced reply).

`orca-relay` is one binary for Windows, Linux and macOS. Messaging platforms plug in as **connectors**: Telegram and WhatsApp ([whatsapp-rust](https://github.com/oxidezap/whatsapp-rust), experimental) are built in; external connectors in any language talk to the relay over JSON-RPC on stdio, like the WhatsApp connectors on [whatsmeow](https://github.com/tulir/whatsmeow) (Go, recommended) and [Baileys](https://github.com/WhiskeySockets/Baileys) (Node) in this repository.

## Features

- **Telegram:** long polling (no public URL needed), private chats with allowed users only, inline-button questions with a recommended option and "answer all", native polls, force reply.
- **WhatsApp:** a linked secondary number through whatsmeow, Baileys or whatsapp-rust, paired with a QR code or a pairing code from `orca-relay pair`.
- **One webhook call per burst:** per-chat debounce, so a voice note plus a line of text reaches the bot together; answers to questions go out together too.
- **Quotes:** the webhook says what the owner replied to, from the platform or from the relay's own history.
- **Voice notes:** local transcription with ffmpeg + whisper.cpp, echoed back to the owner.
- **Edits, deletes, stickers, locations and contacts** in both directions where the platform allows; anything a connector cannot do fails with a clear `unsupported` error, never silently.
- **Durable:** every accepted message waits in SQLite until delivered and is replayed after a crash; webhook delivery retries with backoff; the owner is told when the bot did not get a message.
- **Compatible:** the webhook body (schema 1), the `/internal/*` API, the `RELAY_*` variables and the PowerShell send scripts of the first release keep working; `orca-relay import` moves an existing setup over.
- **Runs anywhere:** per-user autostart with `orca-relay service install` (Windows Task Scheduler, systemd, launchd), an Orca-terminal mode, or a container image; a relay on another machine works through a private network, HTTPS or a tunnel.

## Documentation

- [Setting up orca-relay with Orca](docs/orca-setup.md): install, connect Telegram and WhatsApp, the webhook automation, how the bot replies, autostart, remote setups
- [Reference: webhook, API, command line and settings](docs/reference.md)
- [Connector protocol](docs/connector-protocol.md) and its [JSON Schema](schema/v1/)
- [Writing a connector](docs/connectors.md)
- [Moving from the first (TypeScript) relay](docs/migration.md)
- [Releasing](docs/releasing.md)
- [Changelog](CHANGELOG.md) and [releases](https://github.com/jonasbpa/orca-messenger-relay/releases)
- [Contributing](CONTRIBUTING.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Private vulnerability reporting](SECURITY.md)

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
| Releases | [Release Please](https://github.com/googleapis/release-please), GitHub Actions, GHCR |

## Layout

```
crates/
  relay-connector/    Connector trait, protocol v1 wire types, JSON-RPC codec, JSON Schema
  relay-core/         pure logic: webhook body, debounce, quotes, questions, request validation
  relay-store/        SQLite store and migrations (opens the first relay's database)
  relay-server/       the runtime: config, API, webhook delivery, connector host, transcription
  relay-conformance/  the suite every connector must pass
  orca-relay/         the binary and its commands
connectors/
  telegram/           built-in Telegram connector (Rust)
  whatsapp-rust/      built-in WhatsApp connector (Rust, experimental)
  whatsmeow/          external WhatsApp connector (Go)
  baileys/            external WhatsApp connector (Node)
schema/v1/            generated JSON Schema of the protocol (checked in CI)
scripts/              Windows helpers kept from the first release (send, history, Orca terminal)
docs/                 setup guide, reference, protocol, connectors, migration, releasing
```

## Quick start

```sh
orca-relay init --bot-name "<your bot>" --telegram-token "<from @BotFather>"
orca-relay run        # message the bot: it answers with your user id; add it to `allowed`
```

Then create the bot's webhook automation in Orca and paste its URL into `relay.toml`: the [setup guide](docs/orca-setup.md) walks through every step on Windows, Linux and macOS, including WhatsApp and autostart.

Building from source needs Rust (the toolchain pinned in `rust-toolchain.toml` installs itself through rustup), Go for the whatsmeow connector and Node 24 for the Baileys one:

```sh
cargo build --release -p orca-relay                      # Telegram built in
cargo build --release -p orca-relay --features whatsapp-rust,tls
(cd connectors/whatsmeow && go build -o whatsmeow-connector .)
```

## Security

- **Who can talk.** Only allowed senders (`allowed` per connector), in private chats. The connector checks the sender and the relay checks it again. Groups, broadcasts and statuses are dropped. Unknown Telegram users only get their own user id back.
- **Network.** The API binds to loopback unless `allow_non_loopback` is set explicitly; every endpoint but `/healthz` needs the bearer token. Inbound media paths are forwarded only when they lie inside the inbox.
- **Files out.** `send` uploads any absolute path it is given, so the API token is as sensitive as the machine's files. Keep it out of logs and prompts.
- **Messages are data.** The relay never acts on message content; it only forwards it.
- **Child processes.** Connectors, ffmpeg and whisper.cpp start without the relay's tokens or the webhook URL in their environment. External connectors run under the same OS account as the relay and get their own settings: install only connectors you trust. Pairing codes and QR codes stay out of the log (`orca-relay pair` shows them), and `config check` hides connector settings and arguments.
- **Secrets on disk.** `relay.toml`, `.env` and the state folder (database, inbox, audit log, WhatsApp session keys) stay out of git. The audit log records events, never message text.
- **WhatsApp ToS.** Every WhatsApp library here uses the unofficial multi-device protocol. Use a secondary number you can afford to lose.

Please report vulnerabilities privately through [GitHub Security Advisories](https://github.com/jonasbpa/orca-messenger-relay/security/advisories/new), not in a public issue. See [SECURITY.md](SECURITY.md) for what to include.

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) for the local setup, the checks to run, the commit style and how to add a connector, and follow the [Code of Conduct](CODE_OF_CONDUCT.md) in every project space.

Thank you to everyone who has contributed to orca-messenger-relay:

[![Contributors](https://contrib.rocks/image?repo=jonasbpa/orca-messenger-relay&max=100)](https://github.com/jonasbpa/orca-messenger-relay/graphs/contributors)

Not ready to contribute code? Star the repo and share it with people who might use it.

## License

orca-messenger-relay is licensed under the [MIT License](LICENSE). The whatsmeow connector links whatsmeow (MPL-2.0) and the Baileys connector depends on the `baileys` npm package (MIT); see each connector's README.

## Support the project

[Sponsor orca-messenger-relay on GitHub Sponsors](https://github.com/sponsors/jonasbpa).
