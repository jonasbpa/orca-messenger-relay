# Messenger Relay for Orca

An Orca plugin that runs and configures [orca-relay](../README.md), the gateway between your Orca bots and Telegram and WhatsApp. Its **Messenger Relay** panel, in Orca's right sidebar, follows the bot selected in the left sidebar.

## Install

```sh
orca plugin install jonasbpa/orca-messenger-relay
```

Orca takes the newest release, shows the access the plugin asks for and prints the command to approve it.

## Use

1. Select a bot in the left sidebar and open **Messenger Relay**.
2. **No relay yet:** press **Install relay** if orca-relay is missing, choose how the relay runs, and press **Set up relay**. A relay already running on this computer that serves no bot is listed: pick it to link it.
   - **At logon, as a service** (default): Task Scheduler, systemd or launchd starts it when you log in; it keeps receiving messages while Orca is closed.
   - **Inside Orca:** the plugin starts it with Orca and stops it when Orca closes (messages sent meanwhile wait at Telegram and WhatsApp).
   You can switch later; the relay keeps its configuration.
3. **Webhook:** create the bot's webhook automation in Orca ([setup guide](../docs/orca-setup.md#3-create-the-bots-webhook-automation-in-orca)), copy its URL with **Copy URL** on its card and its signing secret under **Checks**, and paste both under **Webhook**. This is the one manual step: Orca shows that URL only on the card.
4. **Channels:** add Telegram or WhatsApp, the people allowed to talk and, if you want, the groups the bot takes part in.

The status bar shows how many relays run and turns red when a channel has a problem. Bots get the tools `relay_send`, `relay_react` and `relay_history` from the plugin's MCP server (`orca-relay mcp`); it needs `orca-relay` on the PATH of Orca's agents (Install relay adds it on Windows; restart Orca once afterwards). A relay on another machine is linked under **Relay on another machine** with its URL and admin token.

## How it links without a token

A running relay writes a private file in the user's data folder (`orca-relay paths` prints it): its URL, the bot it serves (`orca_bot_id` in relay.toml) and a session token made at each start. The plugin and `orca-relay mcp` read it; the file goes away when the relay stops. Only programs of the same user account can read it, as with `relay.toml`.

## What it may do

- **Runs a worker** (`trusted-worker`): a Node process with your user's access that runs `orca-relay` (setup, services, the relay itself inside Orca) and talks to the relays' API. It downloads orca-relay only from this project's GitHub releases and checks the SHA-256 GitHub records for the file.
- **`workspace:read`**: to know which bot is selected (a bot's home folder holds its `bot.json`).
- **`storage:own`**: which relays it set up, and links to relays on other machines.
- **`secrets:own`**: the admin tokens of relays on other machines, in Orca's encrypted secrets. The panel never gets a token back.

The worker sends a token only to the relay it belongs to, refuses plain `http` to another machine, and acts only on the bot selected at that moment.

## How a change is applied

The panel calls the relay's API (`PUT /v1/connectors/{id}`, `PUT /v1/settings`). The relay writes the change into its `relay.toml` (comments and layout kept), checks the file as it would at start, and restarts its channels in the same process; messages waiting in its database are kept. Settings decided by `RELAY_*` variables are shown read only. See [the reference](../docs/reference.md#connector-settings-the-orca-plugin).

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
