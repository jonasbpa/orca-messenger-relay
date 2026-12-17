# Writing a connector

A connector links the relay to one messaging platform. The relay keeps everything platform-neutral (allowlists, dedupe, debounce, quotes, history, transcription, questions, webhook delivery); a connector only translates between the platform and the [protocol](connector-protocol.md). Adding one needs no change to the relay core, the webhook or the API.

There are two ways to write one.

## External connector (any language)

A program the relay starts as a child process and talks to over stdio (JSON-RPC 2.0, one JSON object per line). It never opens a port.

1. Read [connector-protocol.md](connector-protocol.md); the [JSON Schema](../schema/v1/) is the reference for every message. The Go ([`connectors/whatsmeow`](../connectors/whatsmeow)) and Node ([`connectors/baileys`](../connectors/baileys)) connectors are complete examples, each a few hundred lines: an RPC codec, a pure mapping from platform messages to `inbound`, the commands, and the conformance fixtures.
2. Answer `initialize` with your capabilities. Advertise only what works; anything else must answer `unsupported`.
3. Send `inbound` for allowed private messages and acknowledge them on the platform (read receipt, offset) only after the relay answered `{"accepted": true}`.
4. Implement conformance mode (`"conformance": true` or `RELAY_CONFORMANCE=1`): no network, made-up IDs, and `test.simulateInbound` running platform-native fixtures through your real mapping code.
5. Run the suite until it passes:

   ```sh
   orca-relay conformance --allowed <a sender id your fixtures use> -- <your command and arguments>
   ```

6. Put it under `connectors/<name>/` with a README (build, settings, capabilities, the platform's terms of service and the license of the libraries it uses), and add its build and conformance run to `.github/workflows/ci.yml` (`connectors` job) and, for releases, to `.github/workflows/binaries.yml`.

Users configure it like this:

```toml
[[connector]]
id = "signal"
kind = "external"
channel = "signal"                         # the webhook's `channel`
command = ["signal-connector", "--flag"]   # next to orca-relay, on PATH, or a path (relative to this file's folder)
[connector.settings]                       # passed verbatim in initialize
allowed = ["+15551234567"]
```

An external connector runs under the same OS account as the relay and receives its settings (secrets included): users must trust it like the relay itself. Lines on stdout are limited to 16 MiB. Rules that keep the relay safe: write only JSON-RPC on stdout (logs go to stderr, which the relay copies into its log, so never log pairing codes or secrets there); write received media only inside the `inboxDir` you were given; drop groups, broadcasts, your own echoes and senders outside `settings.allowed` (with protocol 1.2, tell the relay about such senders and groups with `stranger` instead of forwarding them); exit on EOF on stdin and within 5 seconds of `shutdown`. The relay restarts a connector that exits (1 s doubling to 60 s).

## Built-in connector (Rust)

A crate under `connectors/<name>` that depends only on `relay-connector` and implements its `Connector` trait (the same message set as Rust values; see [`connectors/telegram`](../connectors/telegram)). Then:

1. Add it to the workspace `members` in `Cargo.toml`, as an optional dependency of `crates/orca-relay` behind a cargo feature (off by default unless the maintainers decide otherwise), and as one `match` arm in `factory()` in `crates/orca-relay/src/main.rs` keyed by its `kind`.
2. Accept `kind = "<name>"` in `crates/relay-server/src/config.rs`.
3. Add a conformance test like `connectors/whatsapp-rust/tests/conformance.rs` and run `orca-relay conformance --builtin <name>`.

## When the protocol is missing something

If a platform needs something the protocol cannot express, that is a protocol minor version: add the optional field, method or capability to `crates/relay-connector` first (structs stay `#[non_exhaustive]` with `Default`, fields optional with serde defaults), regenerate the schema with `orca-relay schema`, document it in `docs/connector-protocol.md`, and send that as its own pull request. Removing or changing anything is a major version and needs the maintainers' approval.
