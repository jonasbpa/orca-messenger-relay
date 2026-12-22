# Contributing to orca-messenger-relay

Everyone taking part in the project follows the [Code of Conduct](CODE_OF_CONDUCT.md). Use [GitHub Discussions Q&A](https://github.com/jonasbpa/orca-messenger-relay/discussions/categories/q-a) for help and [Ideas](https://github.com/jonasbpa/orca-messenger-relay/discussions/categories/ideas) to propose changes. Use [Issues](https://github.com/jonasbpa/orca-messenger-relay/issues) for bugs and accepted work.

## Local setup

- Rust through [rustup](https://rustup.rs): the toolchain pinned in `rust-toolchain.toml` (with rustfmt and clippy) installs itself on the first `cargo` command.
- Go (the version in `connectors/whatsmeow/go.mod`) for the whatsmeow connector.
- Node 24 for the Rust tests (they run the template connector), with Corepack (pnpm) for the Baileys connector.
- On Windows, the MSVC build tools (Visual Studio Build Tools with "Desktop development with C++").

```sh
git clone https://github.com/jonasbpa/orca-messenger-relay.git
cd orca-messenger-relay
cargo build -p orca-relay        # Telegram built in; add --features whatsapp-rust,tls for everything
./target/debug/orca-relay --help
```

See the [architecture and repository layout](docs/architecture.md) for where things live.

## Checks

Run these from the repository root before opening a pull request. CI runs them on Linux, runs the Rust tests on Windows and macOS too, and builds the release archives (the Linux ones are [started on every supported system](docs/releasing.md#linux-archives)) and the container image:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-features
cargo run -q -p orca-relay -- schema --out schema/v1 --check

# connectors
(cd connectors/whatsmeow && gofmt -l . && go vet ./... && go test ./... && go build -o whatsmeow-connector .)
(cd connectors/baileys && corepack pnpm install && corepack pnpm test)
(cd connectors/template && node --test test/*.test.js)

# conformance, every connector
cargo build -p orca-relay --features whatsapp-rust
./target/debug/orca-relay conformance --builtin telegram --allowed 100001
./target/debug/orca-relay conformance --builtin whatsapp-rust --allowed 15551234567
./target/debug/orca-relay conformance --allowed 15551234567 -- connectors/whatsmeow/whatsmeow-connector
./target/debug/orca-relay conformance --folder connectors/baileys
./target/debug/orca-relay conformance --folder connectors/template
```

Try a change against a running relay with explicit settings and another port, never with the real Telegram token of a relay that is running: two pollers steal each other's updates. Tests use fakes (a fake Orca webhook, a fake Bot API, connectors in conformance mode); keep it that way.

## Pull requests

- Keep commits atomic and use [Conventional Commits](https://www.conventionalcommits.org/). Releases are versioned from them: `feat` bumps the minor version, `fix` the patch version, and before 1.0 a breaking change bumps the minor version. See [Releasing](docs/releasing.md).
- The webhook body (schema 1) and the `/v1` + `/internal` API are a contract with every bot using the relay: only add optional fields, and document changes in [docs/reference.md](docs/reference.md).
- Pure logic goes in `relay-core` (or a connector's mapping module) with unit tests beside it; I/O lives in `relay-server` and the connectors, covered by the end-to-end and conformance tests.
- Database changes are new entries in `MIGRATIONS` (`crates/relay-store`); never edit the baseline or an existing migration.
- English everywhere. Use synthetic data in fixtures, tests and issues; keep tokens, phone numbers and real chats out of the repository.
- Describe what changed and how you tested it. The pull request template has both sections.

## Adding a connector

New platforms are welcome as connectors, in Rust (built in) or in any language (external, over stdio). [docs/connectors.md](docs/connectors.md) explains both paths and the conformance suite every connector must pass; the Go and Node WhatsApp connectors are complete examples.

Contributions are licensed under the [MIT License](LICENSE). Report vulnerabilities through the [private reporting process](SECURITY.md).
