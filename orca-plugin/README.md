# Messenger Relay for Orca

An Orca plugin that adds a **Messenger Relay** panel to Orca's right sidebar. The panel follows the bot selected in the left sidebar and shows the channels of the `orca-relay` that serves that bot: Telegram and WhatsApp, who may talk to the bot on each, whether each is on and connected, and the relay's webhook and queue. From the panel you can add a channel, turn one on or off, change who can talk, choose the groups the bot takes part in (every message, or only when it is mentioned or replied to, and whether anyone there may talk to it) and replace the Telegram bot token. Groups the bot got messages from are offered to tick, so you never need to look up a group id. A Behavior card sets, for the whole relay, whether voice notes get their transcript echoed and how long the relay waits for more messages before it sends a burst to the bot.

The relay stays its own program; the plugin is only its settings screen. Without the plugin the relay works as before.

## Install

The relay needs an admin token, which the panel uses and the bot never gets. Add one to `relay.toml` and restart the relay:

```toml
[api]
admin_token = "<orca-relay token>"   # a new value from `orca-relay token`
```

Install the plugin (Orca takes the newest release):

```sh
orca plugin install jonasbpa/orca-messenger-relay
```

Orca shows the access the plugin asks for and prints the command to approve it. Then select a bot in the left sidebar, open **Messenger Relay** in the right sidebar and link the relay: its URL (`http://127.0.0.1:7780` by default) and the admin token.

## What it may do

- **Runs a worker** (`trusted-worker`): a small Node process that talks to the relay's admin API.
- **`workspace:read`**: to know which bot is selected (a bot's home folder holds its `bot.json`).
- **`storage:own`**: which relay URL belongs to which bot.
- **`secrets:own`**: the relay's admin token, in Orca's encrypted secrets. The panel never shows it again, and the plugin never shows a bot token back: the relay only says whether one is set.

The worker sends the admin token only to the relay URL you linked, refuses plain `http` to another machine (use `https` there), and acts only on the bot selected at that moment.

## How a change is applied

The panel calls `PUT /v1/connectors/{id}` on the relay. The relay writes the change into its `relay.toml` (comments and layout kept), checks the file as it would at start, and restarts its channels in the same process; messages waiting in its database are kept. Channels set by `RELAY_*` variables are shown read only, and a relay started without a `relay.toml` cannot be edited. See [the reference](../docs/reference.md#connector-settings-the-orca-plugin).

## Develop

The plugin has no build step: Orca transpiles the TypeScript when it loads.

The manifest, `orca-plugin.json`, is at the repository root so Orca can install from the repository; the code is in this folder. From the repository root:

```sh
orca plugin validate .
orca plugin test orca-plugin                          # orca-plugin/src/*.test.ts(x) with orca/testing
orca plugin check .                                   # renders each scenario of src/panel.check.ts
orca plugin dev watch . --check --shot .orca/shots    # loads the plugin into Orca and reloads on save
```

`src/protocol.ts` declares the requests between the panel and the worker, `src/worker.ts` answers them, `src/relay.ts` calls the relay and `src/panel.tsx` draws the panel with Orca's own components. Type-check with the typings `orca plugin types .` writes to `.orca/types/` (`scripts/typecheck-plugin.sh`).
