# Write your own connector

A connector links the relay to one messenger. The relay keeps everything that is the same everywhere (who may talk, batching, quotes, history, transcription, the webhook, the API); a connector only translates between the messenger and the [protocol](connector-protocol.md). It is a program in any language that the relay starts and talks to over stdin and stdout. It never opens a port, and the relay needs no change.

## From the example to the panel

The template, the manifest, `conformance --folder` and **Choose folder** in the panel come after 0.3.0. With 0.3.0, add a connector by its [command line](#without-the-panel).

1. **Look at one that works.** [`connectors/baileys`](../connectors/baileys) is a complete WhatsApp connector, groups included. Its [README](../connectors/baileys/README.md#how-it-is-built) says what each file does; start with `src/connector.js`.
2. **Copy a starting point.** [`connectors/template`](../connectors/template) is the smallest one: an invented channel whose messages are text files in a folder. Each release has it as `orca-relay-connector-template-<version>.tar.gz`. In JavaScript, keep `src/protocol.js` as it is and replace `src/hangar.js`, the messenger's side.
3. **Describe it** in `orca-connector.json` ([below](#the-manifest)): the name, the command and the settings. The panel builds the connector's page from it.
4. **Say what it can do.** `initialize` answers with your capabilities. List only what works and answer `unsupported` to the rest; the panel shows groups, login and requests only to connectors that have them.
5. **Check it**, until nothing fails:

   ```sh
   orca-relay conformance --folder path/to/my-connector
   ```

   The suite starts your program in conformance mode: no network, made-up message IDs, and `test.simulateInbound` running sample messages of your messenger through your real mapping code (`src/fake.js` in both examples).
6. **Add it in Orca.** In the Messenger Relay panel of a relay on this computer, open **Custom** and press **Choose folder**. Nothing has run yet: the panel shows the name, the exact command and what is missing. Install the dependencies if it has any, tick that you trust it and press **Check and connect**. The panel runs the same checks, connects, and shows your login (a QR code or a code), settings, people and groups.

While you work on it, turn the connector off and on to load your changes. When a watched file changes, the panel asks you to look at the connector again before it runs.

### What asks for a new review

Your approval covers the command and the files it starts with:

- `orca-connector.json`, and `package.json` next to it;
- the program, when it is in the connector's folder;
- the files the arguments name, also after `=` (`--import=./entry.js`) and without their extension (`node entry`);
- for an argument that names a folder (`node .`, `python -m planes`): its `package.json` and the file `main` names, `index.*`, `__main__.*` and `__init__.*`.

**Not watched:** other code in the folder, such as the files your entry file imports, installed packages (`node_modules`), and the runtime itself. They can change without a new review, so keep the folder where only you can write. The review lists the watched files under **Details**, and warns when the command does not say which file it starts (`npm start`). Name the file instead: `node src/main.js`.

Don't name a file the connector writes to in the command: each change would ask for a new review. Keep those in `stateDir`.

## The manifest

`orca-connector.json`, in the connector's folder. The [JSON Schema](../schema/v1/connector-manifest.json) has every field.

```json
{
  "$schema": "https://raw.githubusercontent.com/jonasbpa/orca-messenger-relay/main/schema/v1/connector-manifest.json",
  "manifestVersion": 1,
  "id": "paper-planes",
  "name": "Paper Planes",
  "channel": "paper-planes",
  "command": ["node", "src/main.js"],
  "settings": [{ "key": "passphrase", "label": "Passphrase", "type": "secret", "required": true }]
}
```

| Field | What it does |
| --- | --- |
| `id`, `channel` | Suggestions: the connector's ID and the name bots use for the channel. The owner can change the channel |
| `name`, `description`, `version`, `homepage` | Shown to the owner |
| `icon` | `path`: SVG path data on a 24 by 24 grid, `color`: `#rrggbb`, `filled`. Draw your own; do not use a messenger's logo |
| `command` | The program, then its arguments, one item each. It is never run through a shell. The program is a name on PATH (`node`) or a file in the folder (`./my-connector`; on Windows `.exe` is found too) |
| `requires` | Programs it needs, each with `name`, `command`, `versionArgs`, `min` and `url` |
| `install` | `command` installs the dependencies, `creates` is what it makes (`node_modules`). Prefer an exact version and a lockfile |
| `loginSteps` | What to do with the QR code or the code, up to 6 steps |
| `people`, `groups` | How the messenger names a person and a group: `label`, `hint`, `placeholder`, and `format`: `text` or `digits` |
| `settings` | Your own settings, passed in `initialize`. `type`: `text`, `secret`, `number`, `switch`, `choice` (with `options`), `file` or `folder`; also `hint`, `placeholder`, `required`, `default` |
| `check.sender` | The made-up sender your sample messages come from |

Texts are plain, short and on one line. Paths may not leave the folder, links included. Never put a secret in the manifest: declare a `secret` setting, which the relay stores and never shows again. `allowed`, `groups`, `allowedGroups`, `groupSenders`, `autoLeave` and `autoLeaveMinutes` are the relay's own; you receive the first four without declaring them.

## Rules that keep it safe

- Write only JSON-RPC to stdout, up to 16 MiB per line. Logs go to stderr, which the relay copies into its log: never log codes or secrets.
- Acknowledge a message to the messenger (a read receipt, an offset) only after the relay answered `{"accepted": true}`, or it can be lost.
- Do not forward senders outside `allowed`, groups while `groups` is off, broadcasts or your own messages. Tell the relay about unknown people and groups with `stranger`, so the owner can allow them.
- With groups on, forward every group message with `group` and `mentioned`; the relay applies the owner's settings. Check them yourself before you download media.
- Keep files you receive in `inboxDir`, and your login and caches in `stateDir`.
- Exit when stdin closes, and within 5 seconds of `shutdown`. The relay restarts a connector that ends by itself (after 1 s, doubling to 60 s).

A connector runs with the access of the relay's user on that computer and receives its own settings, secrets included. Add only ones you trust.

## Without the panel

```toml
[[connector]]
id = "signal"
kind = "external"
channel = "signal"                         # the webhook's `channel`
command = ["signal-connector", "--flag"]   # next to orca-relay, on PATH, or a path (relative to this file's folder)
[connector.settings]                       # passed as they are in initialize
allowed = ["+15551234567"]
```

A command written here by hand is run as it is, without a review. A program without a manifest works too: in the panel press **Choose program**; it then has no page of settings of its own.

To add a connector to this repository, put it under `connectors/<name>/` with a README (settings, capabilities, the messenger's terms of service, the licenses it uses) and add its tests and conformance run to `.github/workflows/ci.yml`.

## Built-in connector (Rust)

A crate under `connectors/<name>` that depends only on `relay-connector` and implements its `Connector` trait (the same message set as Rust values; see [`connectors/telegram`](../connectors/telegram)). Then:

1. Add it to the workspace `members` in `Cargo.toml`, as an optional dependency of `crates/orca-relay` behind a cargo feature (off by default unless the maintainers decide otherwise), and as one `match` arm in `factory()` in `crates/orca-relay/src/main.rs` keyed by its `kind`.
2. Accept `kind = "<name>"` in `crates/relay-server/src/config.rs`.
3. Add a conformance test like `connectors/whatsapp-rust/tests/conformance.rs` and run `orca-relay conformance --builtin <name>`.

## When the protocol is missing something

If a platform needs something the protocol cannot express, that is a protocol minor version: add the optional field, method or capability to `crates/relay-connector` first (structs stay `#[non_exhaustive]` with `Default`, fields optional with serde defaults), regenerate the schema with `orca-relay schema`, document it in `docs/connector-protocol.md`, and send that as its own pull request. Removing or changing anything is a major version and needs the maintainers' approval.
