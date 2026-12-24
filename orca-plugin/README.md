# Messenger Relay for Orca

Talk to your Orca bots from WhatsApp and Telegram. This plugin installs, runs and configures [orca-relay](../README.md), the gateway between a bot and your messengers. Its **Messenger Relay** panel is in Orca's right sidebar.

> [!WARNING]
> **Unofficial.** This is an independent project, not affiliated with or endorsed by Orca, WhatsApp, Meta or Telegram; their names only say what it connects to. Telegram is reached through its official Bot API. **WhatsApp is reached through its linked-device protocol without WhatsApp's approval, and WhatsApp can restrict or ban the account.** Use a secondary number you can afford to lose.

![The connections, a WhatsApp account two bots answer on, and a bot's page in the panel, with invented data](media/channels-light.png)

## Install

```sh
orca plugin install jonasbpa/orca-messenger-relay
```

It needs Orca 1.4.276 or newer, on Windows, macOS or Linux (x64 or ARM64; Linux needs glibc 2.35, as in Ubuntu 22.04 and Debian 12). Orca takes the newest eligible release, shows the access the plugin asks for and prints the command to approve it. Orca manages plugin updates. A Git checkout pinned to a commit stays on that commit. Releases before the plugin was added can be downloaded as relay binaries but do not contain an installable plugin.

## Use

Open **Messenger Relay**. One relay serves all your bots, and the panel has three tabs. What you change saves by itself; a small mark says when it is saved.

- **Connections**: every WhatsApp, Telegram and other connection of this computer, with its account, state and the bots that answer there. **Add** connects another one:
  - **WhatsApp**: pick the connector, press **Add WhatsApp** and scan the QR code (it renews by itself) from the phone's **Linked devices**.
  - **Telegram**: paste a token from @BotFather (Telegram checks it at once).
  - **Your own**: a connector you have or write ([how to write one](../docs/connectors.md)). Press **Choose folder** (or **Choose program**), read what it is and the exact command, install its dependencies if it has any, tick that you trust it and press **Check and connect**. Nothing runs before that, and the panel asks again when the command, the manifest or the connector's program changed. The page shows what the connector says it has: a login, its own settings, people, groups. Only a relay on this computer takes one; for a relay on another machine these connectors are read only here, apart from who may talk and groups.
  - A connection's page holds **Who answers**, who can talk, requests, invites and groups. **One bot** answers everything there. With **Several bots**, one has the private chats and each group has its own, which reads every message or only those that mention it. Going back to one bot names the groups that change hands and asks first.
- **Bots**: one bot at a time, the one selected in Orca to begin with.
  - A bot without a relay is set up here: **Install orca-relay** (one click: the release for this computer, checked against its SHA-256), then **Set up relay**. The first bot makes the shared relay, and you pick how it runs. The next ones only join it, and nothing starts again.
  - **The webhook is required**: it is how messages reach the bot. Until it is set, the relay keeps what it receives in its database and delivers it once it is; the Connections tab and the status bar say so.
  - **Copy prompt** copies a prompt to paste into the bot's chat: the bot makes its webhook "Messenger inbox" there (it makes no second one), and Orca shows the automation's card with **Copy URL** in that chat. The plugin never makes an automation itself.
  - Press **Copy URL** on the card (also under **Settings › Bots › <bot> › Webhooks**) and paste it into **Webhook URL**. During replacement, the active URL continues to receive deliveries. Once saved, the field shows only the public hook ID, with **Replace** and **Send test message** below it.
  - Optional, recommended: on the webhook's **Set up a webhook** card in the bot's chat, open **Key and signing secret** and press **Add…** next to **Signing secret**. In **Settings › Bots › <bot> › Webhooks**, the button is **Add signing secret…**. Choose **Orca makes one**, press **Generate secret**, then **Copy secret** and paste the `whsec_` value into **Signing secret**, which activates a pending URL with it. **Continue without a secret** activates the URL unsigned. The panel shows **Secret set** with **Replace** and **Remove**.
  - **Delete webhook automation** beside **Check again** deletes a verified, bound webhook automation and its Orca run history after confirmation, and clears the URL the relay has saved. When Orca no longer lists that webhook for the bot, **Clear saved webhook…** takes its place. The automation stays in Orca, and the panel says why, in the same cases as when [removing](#removing-a-bot-or-a-relay). Incoming messages wait until you set another webhook.
  - **Answers on** lists where the bot answers, and **Messages** holds how its messages are grouped and whether voice notes are transcribed.
  - **Remove <bot>…** takes the bot out of the shared relay.
- **Relay**: whether the relay runs, how it runs, updates, the transcription programs and removal. With more than one relay it starts with a list.
  - **At logon** (default): Task Scheduler, systemd or launchd starts it when you log in; it keeps receiving messages while Orca is closed. **Inside Orca**: the plugin starts it with Orca and stops it when Orca closes (messages sent meanwhile wait at WhatsApp and Telegram).
  - When a switch of how it runs fails, the relay goes back to how it ran. When that fails too, the panel says what runs and what is registered now, and you can switch or press **Start** again. A relay that runs on without its logon service shows **Set up logon service**. A logon service that may be left behind is shown there with **Remove logon service**; removing the relay takes it too.
  - **Install orca-relay** also appears when a relay is set up but its program is missing, so that the relay can start or be removed again. The next **Start** registers its logon service with the new program. It never replaces a program that is there and stops no relay. A relay that ran a program of its own (such as a local build) runs the installed one from then on.
  - **Remove orca-relay…** appears once no relay runs or is set up on this computer.

When a part of the relay does not work, the panel says so where you would look for it, with the reason and what to do: a mistake in the settings file, a group that is closed because of one, a bot that does not run, or parts that wait after repeated crashes (**Turn on** starts them one by one). The other parts keep working.

## Moving older relays into the shared one

Earlier versions set up a relay for each bot. Those keep working as they are, for as long as you want. On such a relay's page in the **Relay** tab, **Move <bot>…** brings it into the shared relay, which is made first if there is none.

- WhatsApp stays linked. People, groups, history, the webhook and waiting messages go along. The login moves; it is never copied.
- The panel first checks what could stand against it, while the old relay still runs. During the move the old relay and its logon service are stopped, and messages wait at WhatsApp and Telegram.
- When a connection does not come back with the same account, everything goes back and the old relay runs again. When Orca is closed in the middle, the plugin finishes the move or takes it back at its next start. If neither works, the panel says so and shows **Go back**.
- **Undo move…**, under **Moved here**, gives the bot its own relay again, with the people and groups changed since. When it is not possible, the panel says why, for example that another bot answers on one of its connections now.
- While a move is not finished, nothing is removed or updated. If the shared relay's notes of a move are damaged, with their copy, the **Relay** tab says so and names the file. **Set aside…** then moves the notes, and any login no connection has, to `moves-set-aside` in the data folder; nothing is deleted. A finished move stays but cannot be undone any more. For one that was not finished, the bot stays in the shared relay if it is in its settings, and otherwise has its own relay again, with the settings from before the move. If more than one login folder could be the bot's, or more than one move was not finished, no login is moved and no relay is started: the panel names the folders.
- Chats that were open, and scripts, keep using the old port. **Close port** ends that. Undo needs the old settings, so they are kept next to the old file as `relay.toml.moved`, with the tokens, until the bot is removed.

A relay you started yourself: press **Prepare move**, stop it, and remove whatever starts it. **Move <bot>…** can be pressed once it is gone. One set up with `RELAY_*` variables or an `.env` file moves with `orca-relay import --shared`, run where those settings are. Relays in Docker or on another computer stay where they are, linked.

## Removing a bot or a relay

Taking a bot out of the shared relay deletes its settings, history, waiting messages and `orca-relay` tool. The connections stay linked, with nobody who answers there until you pick another bot. Removing a relay stops it and deletes its service, tools, data and settings; it can be running or stopped. Both ask first and name what goes.

The webhook automation bound to each bot goes too, unless you select **Keep webhook**. It stays, and the panel says why, naming the other relay or bot when it can, when another relay on this computer uses it or may use it, its automation is not only for this webhook, it belongs to another bot, or the panel cannot tell which one it is (such as `relay.toml` missing or in a format this version does not know). When the saved URL does not say which webhook it is and the bot has only one, you decide in the confirmation. Otherwise the panel names the webhook automations the bot still has in Orca, so that you can delete the right one there.

What is already gone counts as done. When a step fails, the panel says which one and what is still there, and removing again goes on from there. On Windows, an open chat of the bot can still run the relay's program as its tool: the removal finishes anyway, and moves that program to `removed-programs` in the data folder. The plugin deletes it once the chat has let go of it, at the latest when the plugin next starts after that. Nothing is deleted while the relay may still run, or while the `orca-relay` program needed to remove a logon service is missing: **Relay › Install orca-relay** brings it back.

## More about the settings

**Who can talk** shows names the relay learned from messages, approved requests, invites, or a lookup of existing Telegram private chats. People whose names the relay has yet to learn appear by ID. Telegram authorization still uses the numeric ID. Hover over a named row to see its ID, or use its copy control. Groups show their titles when available.

**Transcription** is optional. Its programs and model are set once in the **Relay** tab, and each bot has it on or off in **Bots**. The card checks the relay host and shows four steps (FFmpeg, Whisper.cpp, model, on) with one recommended model for the host's memory, CPU and free disk. **Download <model> and turn on** fetches that model into the managed folder, checks its SHA-256 and turns transcription on (or **Turn on transcription** when a compatible model is already installed). FFmpeg and Whisper.cpp are installed by you or by an agent. A program or model the relay does not find gets a path field right in its step: **Choose…** opens the system's own file dialog (Orca's panel API has no open dialog and a file input never reveals a path, so the plugin's worker asks Windows, macOS, or zenity/kdialog on Linux), and **Check and use** checks the path at once (found, a file or a folder holding the program, runs and looks like ffmpeg or whisper-cli, or has the GGML model header) and saves it to the relay. A configured path the relay cannot use reads "configured path X: not found" instead of "not installed", and a path pasted with quotes (Windows' Copy as path) is accepted. **Advanced** holds the tradeoff (balanced, speed or quality, kept per bot), other models, detected models, the three paths, the spoken language (a list, auto by default, saved as soon as it is picked), the model folder (with **Choose…**; the best model in a chosen folder is used at once and downloads go there, and the folder is kept per bot) and the optional acceleration check, which runs a locally generated sample through the configured Whisper runtime. For remote relays, install the programs and model on that host and use its local paths.

**Copy prompt for an agent** copies a ready-to-send prompt for the bot's chat (or any agent on the relay's computer). It names the recommended model with its pinned URL, size and SHA-256, the target file, the official install commands for this OS, and the command that applies everything: `orca-relay transcription --bot <id> set --ffmpeg <path> --whisper <path> --model <path> --language auto --enable`. That command finds the bot's relay through its discovery file, so the agent needs no token and no access to this panel (Orca's CLI cannot call an installed plugin), restarts the relay and prints the new status; `orca-relay transcription --bot <id>` shows it again. A relay program without the command (`orca-relay paths` lacks `features.transcriptionCli`) makes the prompt ask the agent to stop and report the paths instead.

**Update relay** appears when the connected relay predates this panel or lacks its transcription settings API. For a relay currently running inside Orca under this panel, **Check for update** looks for a compatible stable GitHub release with a SHA-256-verified archive for this computer. **Update and restart** verifies the downloaded build before stopping that bot's relay, then checks that the same relay reconnects with compatible settings. The previous program is available for rollback. The shared relay can be updated however it runs: messages wait until every bot and connection that worked is back, and otherwise the previous version runs again by itself, with its databases as they were. Messages that arrive meanwhile reach the bots after either. Logon services of relays for one bot, remote relays and independently managed relays show instructions to update through their own installer or process manager. Development builds can need a matching relay build before a production release is available. For those, **Use a local build** (desktop Orca only) takes the absolute path to an `orca-relay` executable on this computer (typed, or picked with **Choose…**, which opens the system's own file dialog) and shows its SHA-256. After the owner confirms they trust it, the panel copies exactly those bytes into the bot's own `programs/` folder, checks `orca-relay paths` reports transcription setup, and restarts only that bot's relay with its settings and data kept. The shared program is not changed. The selection and its digest are kept for later starts, and the relay is not started again if the copy no longer matches. A failed switch restarts the previous program. The relay itself reports whether it is an official release program (`build` in its API, set only by the release workflows), so a relay running a local build shows a **Local build** badge next to its version, with the program's path on hover, and a notice in **Update relay** for as long as it runs one, also after restarts. **Check for update** then also offers the published release of the same version, which is the way back to the official program.

**Requests and invites** (WhatsApp, Telegram): people and groups the relay sees but has yet to allow appear under **Requests** with **Allow** and **Ignore**. **Invite someone** makes a one-time link and QR code. On Telegram, open the link and press **Start**. On WhatsApp, open the link and send the prefilled message. If the paired phone number is unavailable, the panel gives you a code to share. Invites expire after 24 hours.

**Leave groups you have not allowed** is on by default for Telegram and WhatsApp. The bot leaves 10 minutes after the relay first sees an unallowed group. Use the switch on the connection's page to opt out. On Telegram, `/setjoingroups` in @BotFather stops others from adding the bot to groups.

A dot on a tab says something there needs a look. The status bar shows how the bots' relays do and turns red when a connection has a problem. Bots get the tools `relay_send`, `relay_react` and `relay_history` from `orca-relay mcp`: the panel gives the bot of each relay it runs its own tool named `orca-relay` through Orca's CLI (`orca bot tools add`), pinned to that bot's relay with `--bot` when the program supports it; `orca bot tools --bot <bot>` lists it. It only adds or updates that one tool, never the bot's others. Only the bot gets it: the plugin offers no MCP server to the agents Orca starts in workspaces. A relay on another machine is linked under **Relay on another machine** on the Bots tab of a bot without a relay, with its URL and admin token.

## When a bot is deleted in Orca

A few minutes after you delete a bot in Orca, the plugin takes it out of the shared relay, with its settings and data there, and leaves a note in its log. The shared relay, its connections and the other bots go on. A relay the plugin set up for that bot alone is removed. It cleans this computer only: it ends the relay, then deletes its logon service, settings and data. It never starts the relay, logs an account out, or touches a webhook, so a copy of the bot on another computer keeps working. Relays the plugin did not set up are left alone.

It does so only when it is certain: two complete lists of Orca's bots, some minutes apart, lack the bot's ID, and either the bot's folder is gone too or Orca listed the bot earlier, since the plugin started. It looks once more right before it removes the relay. A relay belongs to a bot of this computer: the same bot on a paired computer or server, which Orca also lists, does not keep it, and is not touched. Selecting that bot here does not open the relay it left on this computer. An error, an empty or partial list, or a server out of reach never counts as deleted. In these cases the relay stays, and the panel shows it as **Relay without a bot**, on the **Relay** tab, with the reason and **Remove relay of <bot>…** (or **Bot not in Orca**, for one in the shared relay):

- Orca does not list the bot on this computer, but it may still exist here: its folder is still there (the bot may belong to another Orca profile), a bot folder cannot be read or has no `bot.json` (such as a link to a drive that is not connected), or the list is empty, incomplete or has only bots of other computers.
- Its own relay runs at logon and messages are waiting in it: stopping it sends them to its webhook. It goes by itself once none waits.
- A step of the removal failed: the panel says which one and what is still there.

## How it links without a token

A running relay writes a private file in the user's data folder (`orca-relay paths` prints it): its URL, the bot it serves (`orca_bot_id` in relay.toml) and a session token made at each start. The plugin and `orca-relay mcp` read it; the file goes away when the relay stops. Only programs of the same user account can read it.

## What it may do, and why

Orca shows this access before you approve the plugin:

| Access | Why |
| --- | --- |
| A worker with your user's access (`trusted-worker`) | Installs and runs `orca-relay`, manages its logon service and talks to the relays' API. Orca does not sandbox such a worker: approve it only if you trust this project. |
| `workspace:read` | To know which bot is selected, and whether a relay's bot is still in Orca (a bot's home folder holds its `bot.json`, which the worker reads for its ID and name). |
| `storage:own` | The list of relays it set up, links to relays on other machines and panel choices. |
| `secrets:own` | The admin tokens of relays on other machines, in Orca's encrypted secrets. The panel never gets a token back. |

**On your computer** the worker also:

- runs Orca's own command line: `orca bot list` to tell whether a relay's bot was deleted, `orca webhooks list` for the bot's webhooks (and `orca automations list` for their names when Orca's webhook service is away), `orca bot tools` to give the bot its `orca-relay` tool or take it away, and `orca automations remove` when you confirm deleting the webhook's automation. It uses no private Orca interface;
- reads the picture of the bot's mascot from Orca's installed files, to show it in the panel;
- when you press **Install orca-relay**, adds its program folder to your user `PATH` on Windows, or makes the link `~/.local/bin/orca-relay` on macOS and Linux. The panel shows both paths first;
- when you choose **At logon**, creates a Task Scheduler task, systemd user unit or launchd agent for that relay.

**On the network** the plugin and the relays it runs contact only:

- **GitHub**, when you press an install or update button: this project's releases, checked against the SHA-256 GitHub records. Nothing updates by itself and there is no background update check;
- **Telegram**, with your bot token (once to check a token you paste, then for messages), and **WhatsApp**, with the linked account;
- **the bot's webhook URL** you set;
- **Hugging Face**, when you press the button that downloads a speech model;
- **a relay on another machine**, if you link one. A token goes only to the relay it belongs to, and plain `http` to another machine is refused.

There is no telemetry, and no server of this project is involved.

**Files a bot sends.** A relay set up here only sends files from the `outbox` folder in the bot's home (`restrict_files` and `send_dirs` in `relay.toml`), so a bot cannot send your other files through `relay_send` by naming their path. It is a guard rail, not a sandbox: a bot that runs commands as your user can copy a file into that folder. A relay set up by hand keeps its own settings.

## What is stored, and where

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Settings (`relay.toml`: tokens, webhook URL, who may talk) | `%APPDATA%\orca-relay\config` | `~/Library/Application Support/orca-relay` | `~/.config/orca-relay` |
| Data (messages, received files, WhatsApp session keys, logs) | `%APPDATA%\orca-relay\data` | `~/Library/Application Support/orca-relay` | `~/.local/share/orca-relay` |
| Program installed by the panel | `%LOCALAPPDATA%\orca-relay\bin` | `~/Library/Application Support/orca-relay/bin` | `~/.local/share/orca-relay/bin` |

Linux follows `XDG_CONFIG_HOME` and `XDG_DATA_HOME`. Messages and received files stay on that computer until you remove the relay; nothing is pruned automatically. They are not encrypted on disk: anyone who can read your user's files can read them, and the WhatsApp session keys give access to the linked account. Messages also pass through WhatsApp or Telegram, and reach your bot, which has its own storage and model provider. Keep these folders out of shared backups.

## Remove it

Uninstalling the plugin alone leaves relays that start at logon running. In this order:

1. For each relay, **Relay › Remove …**: stops it and deletes its service, settings, data and the bots' `orca-relay` tools. Remove the linked device on your phone too (WhatsApp › **Linked devices**).
2. **Relay › Remove orca-relay…**: deletes the installed program, then undoes the `PATH` entry or link. Open chats of your bots may still run it on Windows: that program moves to `%LOCALAPPDATA%\orca-relay\removed-programs`, and the plugin deletes it once it has ended. Any other program in use there is named, with what to close; press it again to finish.
3. Uninstall the plugin in Orca.

## How a change is applied

The panel calls the relay's API (`PUT` and `DELETE /v1/connectors/{id}`, `PUT /v1/bots/{id}`, `PUT /v1/settings`). The relay writes the change into its `relay.toml` (comments and layout kept), checks the file as it would at start, and starts again only the bot or connection the change is about; messages waiting in its database are kept. The panel names the connection as it showed it, and a change is refused when somebody else changed who answers there meanwhile. Settings decided by `RELAY_*` variables are shown read only. See [the reference](../docs/reference.md#connector-settings-the-orca-plugin).

## Develop

The worker has no build step: Orca transpiles its TypeScript when it loads. The panel is [Preact](https://preactjs.com) in `src/panel/`, bundled with esbuild into `panel/panel.js`, which is committed (Orca installs plugins from the repository and runs no build); CI checks the bundle matches the sources.

The manifest, `orca-plugin.json`, is at the repository root so Orca can install from the repository; the code is in this folder. From the repository root:

```sh
(cd orca-plugin && corepack pnpm install && corepack pnpm build)   # after changing src/panel/
orca plugin validate .
orca plugin test orca-plugin                          # orca-plugin/src/*.test.ts with orca/testing
orca plugin check .
orca plugin dev watch .                               # loads the plugin into Orca and reloads on save
```

`src/protocol.ts` declares the requests between the panel and the worker, `src/worker.ts` answers them, `src/relay.ts` calls the relay and `src/webhooks.ts` Orca's CLI. `src/shared-update.ts` updates the shared relay with a way back, `src/moves.ts` moves relays into it and back, and `src/removal.ts` removes bots and relays. In the panel, `store.ts` holds the state and the actions, `logic.ts` the rules, `ui.tsx` the shared components (tabs with icons, status dots, secret field, QR card, setup steps, empty, loading and error states), `tabs.tsx` the tabs and `styles.ts` the stylesheet, which uses only Orca's `--orca-*` theme variables so light and dark follow Orca. Type-check with the typings `orca plugin types .` writes to `.orca/types/` (`scripts/typecheck-plugin.sh`, after `pnpm install` in this folder).
