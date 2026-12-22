# orca-messenger-relay

**Talk to your [Orca](https://github.com/stablyai/orca) bot from Telegram or WhatsApp.** A small, self-hosted gateway that forwards your messages to the bot's webhook and sends its replies, questions and files back.

[![Latest release](https://img.shields.io/github/v/release/jonasbpa/orca-messenger-relay)](https://github.com/jonasbpa/orca-messenger-relay/releases/latest)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![PR CI](https://github.com/jonasbpa/orca-messenger-relay/actions/workflows/ci.yml/badge.svg?event=pull_request)](https://github.com/jonasbpa/orca-messenger-relay/actions/workflows/ci.yml?query=event%3Apull_request)

[Quick start](#quick-start) · [Setup guide](docs/orca-setup.md) · [Reference](docs/reference.md) · [Get help](https://github.com/jonasbpa/orca-messenger-relay/discussions/categories/q-a) · [Contribute](CONTRIBUTING.md)

```
phone ─► Telegram / WhatsApp ─► orca-relay ─► Orca webhook automation ─► the bot
phone ◄─ Telegram / WhatsApp ◄─ orca-relay ◄─ orca-relay send (run by the bot)
```

The bot is the brain (persona, memory, tools, tasks); the relay only moves messages. `orca-relay` is one program for Windows, Linux and macOS, on x64 and ARM64. It needs no public URL or open port: it polls Telegram, joins WhatsApp as a linked device, and its API listens only on your machine unless you change that.

> **Unofficial.** This is an independent project, not affiliated with or endorsed by Orca, WhatsApp, Meta or Telegram. Telegram is reached through its official Bot API. WhatsApp is reached through its linked-device protocol without WhatsApp's approval, and **WhatsApp can restrict or ban the account**: use a secondary number you can afford to lose.

## Quick start

You need an Orca bot, and a Telegram account or a secondary WhatsApp number.

### With the Orca plugin

The easiest way to start: a panel in Orca installs the relay and walks you through the rest. It needs Orca 1.4.276 or newer.

1. Install the plugin, then approve it with the command Orca prints:

   ```sh
   orca plugin install jonasbpa/orca-messenger-relay
   ```

2. Select your bot in Orca's left sidebar and open **Messenger Relay** in the right one. On **Home**, press **Install orca-relay**, then **Set up relay**.
3. In **Settings**, press **Copy prompt** and paste it into the bot's chat: the bot makes its webhook. Copy the URL from the webhook's card into **Webhook URL**. Until then, messages wait in the relay.
4. In **Telegram**, paste a token from [@BotFather](https://t.me/BotFather); or in **WhatsApp**, press **Add WhatsApp** and scan the QR code with the secondary phone. Then add who may talk to the bot.

[More about the plugin](#orca-plugin)

### By hand

For a relay without the plugin. These steps connect Telegram; [WhatsApp](docs/orca-setup.md#whatsapp) can come first or later.

**1. Install.** On Linux (glibc 2.35 or newer, as in Ubuntu 22.04 and Debian 12) and macOS, pick your target and make sure `~/.local/bin` is on your `PATH`:

<!-- x-release-please-start-version -->

```sh
version=0.3.0
target=x86_64-unknown-linux-gnu   # or aarch64-unknown-linux-gnu, aarch64-apple-darwin, x86_64-apple-darwin
name="orca-relay-$version-$target"
mkdir -p ~/.local/bin
curl -fsSL "https://github.com/jonasbpa/orca-messenger-relay/releases/download/v$version/$name.tar.gz" |
  tar -xz -C ~/.local/bin --strip-components 1 "$name/orca-relay" "$name/whatsmeow-connector"
```

On Windows, in PowerShell:

```powershell
$version = "0.3.0"
$target = "x86_64-pc-windows-msvc"   # or aarch64-pc-windows-msvc
$name = "orca-relay-$version-$target"
$dir = "$env:LOCALAPPDATA\Programs\orca-relay"
Invoke-WebRequest -UseBasicParsing "https://github.com/jonasbpa/orca-messenger-relay/releases/download/v$version/$name.zip" -OutFile "$env:TEMP\$name.zip"
Expand-Archive "$env:TEMP\$name.zip" $env:TEMP -Force
New-Item -ItemType Directory -Force $dir | Out-Null
Copy-Item "$env:TEMP\$name\*.exe" $dir
$env:Path += ";$dir"   # this window only: add the folder to your user PATH to keep it
```

<!-- x-release-please-end -->

There is also a [container image](docs/orca-setup.md#container-image), and you can [build from source](docs/orca-setup.md#1-install-orca-relay).

**2. Connect Telegram.** Create a bot with [@BotFather](https://t.me/BotFather) and give its token to the relay:

```sh
orca-relay init --bot-name "<your bot>" --telegram-token "<token from BotFather>"
orca-relay run
```

Message your new Telegram bot. It answers with your Telegram user ID. `init` printed where it wrote `relay.toml`: put the ID there, in `allowed = ["<your id>"]`.

**3. Connect Orca.** [Create the bot's webhook automation](docs/orca-setup.md#3-create-the-bots-webhook-automation-in-orca), copy its URL into `[webhook]` in `relay.toml`, and [teach the bot to reply](docs/orca-setup.md#4-teach-the-bot-to-reply). Until the URL is set, a relay set up by hand drops the messages it receives. Then stop the relay with Ctrl+C, check the setup and start it again:

```sh
orca-relay doctor
orca-relay run
```

The [setup guide](docs/orca-setup.md) covers each step in detail, plus [WhatsApp](docs/orca-setup.md#whatsapp), [starting at logon](docs/orca-setup.md#5-start-the-relay-at-logon-optional) and a [relay on another machine](docs/orca-setup.md#6-relay-on-another-machine-optional).

## Orca plugin

The **Messenger Relay** plugin installs, runs and configures the relay from Orca, on Windows, macOS and Linux. Its panel follows the bot selected in the left sidebar:

- **Set up:** installs orca-relay when it is missing (checked against the release's SHA-256) and sets up a relay for the bot that runs at logon as a service or inside Orca; you can switch later. A relay already running on the computer is linked with one click. No URL or token is typed: a running relay describes itself in a private discovery file the plugin reads.
- **Configure:** Telegram and WhatsApp channels, who can talk, the groups the bot takes part in (every message or only when mentioned), one-time invites, the bot's webhook, and optional voice transcription. No secret is shown back after it is saved.
- **Live:** the panel and a status bar item follow the relay's events.
- **Tools for the bot:** the bot gets `relay_send`, `relay_react` and `relay_history` (`orca-relay mcp`, registered as the bot's own tool), so it answers without a token or command line setup.

Orca does not sandbox the plugin's worker: it runs with your user's access, so approve it only if you trust this project. It has no telemetry, and it never updates the relay by itself. Installing orca-relay from the panel also puts the program on your `PATH`; the panel shows the paths first.

[Plugin guide](orca-plugin/README.md): [what it may do and why](orca-plugin/README.md#what-it-may-do-and-why), [what is stored and where](orca-plugin/README.md#what-is-stored-and-where) and [how to remove it](orca-plugin/README.md#remove-it).

## Features

- **Telegram:** private chats and groups, through a bot of your own from [@BotFather](https://t.me/BotFather).
- **WhatsApp:** private chats and groups, through a linked secondary number paired with a QR code or a pairing code.
- **Groups:** off by default. The bot takes part only in the groups you allow, on every message or only when mentioned or replied to, and by default answers only the people you allow. [Group settings and limits](docs/reference.md#inbound-the-webhook)
- **Questions (Telegram):** inline buttons with a recommended option and "answer all", native polls and forced replies, in private chats. The bot gets the answer as data in a webhook call. Every call has its own `eventId`, so several taps on one message can each start a run. [Answers to questions](docs/reference.md#answers-to-questions)
- **Files and more:** photos, documents, audio, stickers, locations, contacts, replies, reactions, typing, edits and deletes, where the platform allows. Anything a connector cannot do fails with a clear `unsupported` error. [What each channel supports](docs/reference.md#outbound-the-api)
- **One webhook call per burst:** messages sent close together reach the bot as one call, so a voice note plus a line of text arrive together.
- **Quotes:** the webhook says what you replied to, from the platform or from the relay's own history.
- **Voice notes:** optional transcription on the relay's own machine, echoed back to you. You install FFmpeg and whisper.cpp; the plugin's panel can download a speech model. Without it, the bot still gets the audio file. [Setting it up](docs/orca-setup.md#local-voice-transcription)
- **Durable:** every accepted message waits in SQLite until its batch is done and is replayed after a crash. Webhook delivery retries with backoff, and you are told when the bot did not get a message. A crash right after a delivery can send it twice, and a button tap or poll vote can be lost in one.
- **Pluggable:** platforms are connectors, built in or external in any language over JSON-RPC on stdio. [Writing a connector](docs/connectors.md)

### Known limits

- WhatsApp has no buttons, polls or forced replies here; the bot asks in plain text.
- In WhatsApp groups, the connector remembers who wrote only the latest 2,000 messages since it started. After a restart, a reply to an older group message goes out without the quote, and a reaction to one fails.
- A Telegram bot sees every message of a group only with its privacy mode off (`/setprivacy` in [@BotFather](https://t.me/BotFather)).
- The Baileys connector does not pass group messages on.
- Files received on Telegram are limited to 20 MB, a Bot API limit.

## Connectors

| Connector | Platform | How it runs |
| --- | --- | --- |
| `telegram` | Telegram Bot API | Built in |
| [`whatsmeow`](connectors/whatsmeow/README.md) | WhatsApp, recommended | Go program in the release archives |
| [`baileys`](connectors/baileys/README.md) | WhatsApp, example connector | Node program, source in the releases |
| `whatsapp-rust` | WhatsApp, experimental | Built into the release binaries |

## Security

- **Who can talk.** Only the senders you allow (`allowed` per connector), in private chats and in the groups you allow (`allowedGroups`). `groupSenders = "anyone"` opens those groups to all their members. The connector checks the sender and the relay checks it again. Broadcasts and statuses are dropped.
- **Strangers.** Nothing they write reaches the bot. The relay keeps their name, ID and the start of their latest message as a request you can allow or ignore in the panel. On Telegram they are told their own user ID.
- **Network.** The API binds to loopback unless `allow_non_loopback` is set explicitly; every endpoint but `/healthz` needs the bearer token. Webhook calls can be [signed](docs/reference.md#signed-calls).
- **Files out.** A relay set up by the Orca plugin sends only received files and files in the bot's `outbox` folder. That is a guard rail, not a sandbox: a bot that runs commands can copy other files there. Set up by hand for a bot on the same machine, `send` uploads any absolute path it is given unless `restrict_files` is on, so the API token is as sensitive as the machine's files. Keep it out of logs and prompts.
- **Messages are data.** The relay never acts on message content; it only forwards it.
- **Child processes.** Connectors, ffmpeg and whisper.cpp start without the relay's tokens or the webhook URL in their environment. External connectors run under the same OS account as the relay and get their own settings: install only connectors you trust. Pairing codes and QR codes stay out of the log (`orca-relay pair` shows them), and `config check` hides connector settings and arguments.
- **Secrets on disk.** `relay.toml`, `.env` and the state folder (database, inbox, audit log, WhatsApp session keys) are private: keep them out of git and backups you share. The audit log records events, never message text.

Report vulnerabilities through the [private reporting process](SECURITY.md), not in a public issue.

## FAQ

**Do I need a server or a public URL?** No. The relay can run on the computer where Orca runs. It has to reach Telegram or WhatsApp and the webhook URL Orca gives you.

**Is the WhatsApp connection official?** No. Every WhatsApp connector here is an unofficial client on the linked-device protocol, which WhatsApp does not allow, and WhatsApp can restrict or ban the account. Use a secondary number you can afford to lose.

**Where are my messages stored?** In a SQLite database and an inbox folder on the relay's machine. Nothing is pruned automatically, and nothing is encrypted on disk. Messages also pass through Telegram or WhatsApp and reach your bot, which has its own storage and model provider.

**I used the first (TypeScript) release. Can I upgrade?** Yes. The webhook body, the `/internal/*` API, the `RELAY_*` variables and the PowerShell scripts keep working. [Migration guide](docs/migration.md)

## Community and contributing

- [Ask a question](https://github.com/jonasbpa/orca-messenger-relay/discussions/categories/q-a) or [suggest an idea](https://github.com/jonasbpa/orca-messenger-relay/discussions/categories/ideas).
- [Report a bug](https://github.com/jonasbpa/orca-messenger-relay/issues/new/choose), or start with the [contributor guide](CONTRIBUTING.md) and [Code of Conduct](CODE_OF_CONDUCT.md).
- [Architecture and repository layout](docs/architecture.md) · [Connector protocol](docs/connector-protocol.md) and its [JSON Schema](schema/v1/) · [Releasing](docs/releasing.md)
- [Releases](https://github.com/jonasbpa/orca-messenger-relay/releases) · [Changelog](CHANGELOG.md)

Thank you to everyone who has contributed:

[![Contributors](https://contrib.rocks/image?repo=jonasbpa/orca-messenger-relay&max=100)](https://github.com/jonasbpa/orca-messenger-relay/graphs/contributors)

## License

orca-messenger-relay is licensed under the [MIT License](LICENSE). The whatsmeow connector links whatsmeow (MPL-2.0) and the Baileys connector depends on the `baileys` npm package (MIT); see each connector's README.
