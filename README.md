# orca-messenger-relay

A small, self-hosted gateway between **Telegram / WhatsApp** and an **[Orca](https://github.com/stablyai/orca) bot**. The bot is the brain (persona, memory, tools, tasks); the relay only moves messages:

- **In:** every message from an allowed sender is POSTed as JSON to the bot's webhook. Consecutive messages are batched, voice notes are transcribed locally (whisper.cpp), and photos, documents and audio are saved on disk and passed as absolute paths.
- **Out:** the bot answers through a loopback-only HTTP API (`/internal/send`, `/internal/react`, `/internal/typing`, `/internal/history`), usually through `scripts/relay-send.ps1`. It can send text, files, reactions, typing indicators, and on Telegram ask questions with inline buttons, polls or a forced reply.

Set `RELAY_BOT_NAME` to the name your bot goes by: the relay uses it in the few notices it sends itself.

## Features

- Telegram (long polling, no public URL needed) and/or WhatsApp (a linked secondary number through [whatsmeow](https://github.com/tulir/whatsmeow)).
- Sender allowlists on both channels; private chats only.
- Per-chat debounce: a burst of messages (or a voice note plus a line of text) reaches the bot as one webhook call.
- Quoted messages: the webhook gets what the owner replied to, from the platform or from the relay's own history.
- Questions on Telegram: inline buttons (with a recommended option and an "answer all" button), native polls and force-reply; answers come back through the webhook.
- Local voice-note transcription with ffmpeg + whisper.cpp.
- Durable: messages waiting to be forwarded are stored in SQLite and replayed after a crash; webhook delivery is retried with backoff.
- Runs at logon on Windows under a watchdog that restarts it with backoff.

## Architecture

```
WhatsApp (your phone)                         Telegram (your phone)
   │  messages a secondary number                │  messages your bot
   ▼                                             ▼
wa-bridge (Go, whatsmeow)                     Telegram poller (long polling)
   │  POST /internal/wa/inbound                  │
   ▼                                             ▼
Relay (NestJS, loopback) ── allowlist, media → data/inbox, whisper.cpp transcript, debounce
   │  POST $RELAY_WEBHOOK_URL (JSON, retries with backoff)
   ▼
The Orca bot
   │  scripts/relay-send.ps1 → POST /internal/send | /internal/react | /internal/typing
   ▼
Relay → wa-bridge (/send, /send-file, /react, /typing) or the Telegram Bot API
```

Two processes:

- **`wa-bridge/`** (Go): the WhatsApp link. It filters senders, saves media to the inbox folder and POSTs inbound messages to the relay; the relay calls it back to send. Not started when `RELAY_WHATSAPP_ENABLED=false`.
- **`src/`** (NestJS, Node 24): the relay itself. Telegram polling, the allowlists, media, transcription, debounce, webhook delivery, the outbound API and the SQLite store (`data/relay.db`).

## Requirements

- Windows 10/11 (the helper scripts are PowerShell; the relay itself is plain Node and runs elsewhere too)
- Node 24+ with Corepack (pnpm), and Go 1.24+ for WhatsApp
- [Orca](https://github.com/stablyai/orca) with a bot that has a webhook trigger
- A Telegram bot token, and/or a **secondary WhatsApp number** to link to wa-bridge
- Optional, for voice notes: ffmpeg and a whisper.cpp build with a model (for example `ggml-large-v3-turbo.bin`)

## Setup

```sh
git clone https://github.com/jonasbpa/orca-messenger-relay.git
cd orca-messenger-relay
corepack pnpm install
cp .env.example .env          # then fill it in (see Configuration)
corepack pnpm token           # paste into RELAY_API_TOKEN
corepack pnpm token           # WhatsApp only: paste into RELAY_BRIDGE_TOKEN
corepack pnpm build
```

### Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and set `RELAY_TELEGRAM_BOT_TOKEN`.
2. Start the relay and message your bot. It answers only with your Telegram user id.
3. Put that id in `RELAY_TELEGRAM_ALLOWED_USERS` and restart.

Only private chats with allowed user ids are forwarded. Files are limited to 20 MB (Bot API). Outgoing text uses WhatsApp-style markup (`*bold*`, `_italic_`, `` `code` ``), converted to Telegram HTML.

### WhatsApp (optional)

1. Set `RELAY_BRIDGE_TOKEN` and `RELAY_ALLOWED_NUMBERS` (**your personal number**, digits with country code).
2. Run `corepack pnpm bridge`. The first run prints a QR code: scan it from the secondary number (WhatsApp > Linked devices > Link a device).

For Telegram only, set `RELAY_WHATSAPP_ENABLED=false`: wa-bridge is not started, the relay never calls it, and sends to `channel: "whatsapp"` answer `400 { ok: false, error: "whatsapp is disabled on this relay (RELAY_WHATSAPP_ENABLED=false)" }`.

### The Orca bot

1. In Orca, give your bot a **webhook trigger** and copy its URL into `RELAY_WEBHOOK_URL` (and its secret into `RELAY_WEBHOOK_TOKEN` if it expects a bearer token). Without a URL, inbound messages are logged and dropped.
2. Teach the bot how to answer: a skill or instructions saying that a webhook call is a message from the owner (the [payload](#inbound-the-webhook) below), and that replies go through `scripts\relay-send.ps1 -Channel <channel> -ChatId <chatId> …` with the `channel` and `chatId` from the payload. `scripts\relay-history.ps1` gives it the recent conversation.
3. The bot needs `RELAY_API_TOKEN` to send. `relay-send.ps1` reads it from the relay's `.env`, so a bot running on the same PC needs nothing else.

## Run

```sh
corepack pnpm start           # the relay (corepack pnpm dev while developing)
corepack pnpm bridge          # wa-bridge, when WhatsApp is enabled
```

After a code change, rebuild (`corepack pnpm build`) and restart the relay: it runs the compiled `dist/`.

### At logon with Task Scheduler (Windows)

`scripts/start-relay.ps1` starts wa-bridge in the background (unless `RELAY_WHATSAPP_ENABLED=false`) and the relay in an Orca terminal titled "Messenger relay". It sends `orca open` without waiting on it (at logon it can block while Orca starts), bounds every other `orca` call, waits up to 2 minutes for Orca's runtime, leaves an already running "Messenger relay" terminal alone, and exits 1 when a step fails (build, Orca unreachable, terminal not created) so a task with restart-on-failure retries. Each phase is logged to `data/logs/start-relay.log`. `-SkipTerminal` is a dry run that checks Orca and the existing terminals without starting anything.

The terminal runs `scripts/relay-loop.ps1`, a watchdog that restarts the relay whenever it exits (5 s, doubling up to 60 s, back to 5 s after 5 minutes up) and logs each restart to `data/logs/relay-restarts.log`. Closing the terminal stops both.

Register the task from the repo root (no window shows, thanks to `conhost --headless`):

```powershell
$script   = Join-Path (Get-Location) 'scripts\start-relay.ps1'
$action   = New-ScheduledTaskAction -Execute 'conhost.exe' `
              -Argument "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$trigger.Delay = 'PT1M'
$settings = New-ScheduledTaskSettingsSet -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) `
              -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'Orca Messenger Relay' -Action $action -Trigger $trigger -Settings $settings
```

## Configuration

All settings are environment variables, read from `.env` (see `.env.example`). The relay refuses to start on an invalid value and names it.

| Variable                                           | Default                                     | Meaning                                                                           |
| -------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------- |
| `RELAY_WEBHOOK_URL`                                | (none)                                      | Where inbound messages are POSTed. Unset: logged and dropped.                     |
| `RELAY_WEBHOOK_TOKEN`                              | (none)                                      | Sent to the webhook as `Authorization: Bearer …`.                                 |
| `RELAY_API_TOKEN`                                  | (none)                                      | Bearer token for the outbound API (32+ chars). Unset: the API refuses every call. |
| `RELAY_BOT_NAME`                                   | `The bot`                                   | Name used in the relay's own notices ("… did not receive this message").          |
| `RELAY_HOST` / `RELAY_PORT`                        | `127.0.0.1` / `7780`                        | Where the relay listens. Loopback only.                                           |
| `RELAY_STATE_DIR`                                  | `data`                                      | SQLite database, logs, audit log.                                                 |
| `RELAY_INBOX_DIR`                                  | `data/inbox`                                | Received files (shared with wa-bridge).                                           |
| `RELAY_DEBOUNCE_MS` / `RELAY_DEBOUNCE_MAX_WAIT_MS` | `8000` / `30000`                            | [Debounce](#debounce) quiet time and cap.                                         |
| `RELAY_ANSWER_DEBOUNCE_MS` / `…_MAX_WAIT_MS`       | `3000` / `10000`                            | The same for answers to questions.                                                |
| `RELAY_TELEGRAM_BOT_TOKEN`                         | (none)                                      | Telegram bot token. Unset: no Telegram.                                           |
| `RELAY_TELEGRAM_ALLOWED_USERS`                     | (none)                                      | Telegram user ids allowed to talk (comma separated).                              |
| `RELAY_TELEGRAM_ALL_LABEL`                         | `All recommended`                           | Label of the answer-all button when a send gives none.                            |
| `RELAY_TELEGRAM_API_URL`                           | `https://api.telegram.org`                  | Only for a self-hosted Bot API server.                                            |
| `RELAY_WHATSAPP_ENABLED`                           | `true`                                      | `false` runs Telegram only.                                                       |
| `RELAY_BRIDGE_TOKEN`                               | (none)                                      | Relay ↔ wa-bridge secret (32+ chars). Required while WhatsApp is enabled.         |
| `RELAY_ALLOWED_NUMBERS`                            | (none)                                      | WhatsApp numbers allowed to talk. Required while WhatsApp is enabled.             |
| `RELAY_BRIDGE_URL` / `RELAY_BRIDGE_ADDR`           | `http://127.0.0.1:7781` / `127.0.0.1:7781`  | wa-bridge address, as the relay calls it / as the bridge listens.                 |
| `RELAY_BRIDGE_INBOUND_URL`                         | `http://127.0.0.1:7780/internal/wa/inbound` | Where wa-bridge delivers messages.                                                |
| `RELAY_WA_DB`                                      | `data/whatsapp.db`                          | WhatsApp device session (keys).                                                   |
| `RELAY_FFMPEG_BIN`                                 | `ffmpeg`                                    | ffmpeg path; a missing path falls back to `ffmpeg` on PATH.                       |
| `RELAY_WHISPER_BIN` / `RELAY_WHISPER_MODEL`        | (none)                                      | whisper.cpp CLI and model. Unset: voice notes go without a transcript.            |
| `RELAY_WHISPER_LANG`                               | `auto`                                      | Spoken language (`en`, `pt`, …) or `auto`.                                        |
| `RELAY_TRANSCRIPT_ECHO`                            | `true`                                      | Reply to each voice note with its transcript.                                     |

## Inbound: the webhook

Allowed messages are POSTed to `RELAY_WEBHOOK_URL` with `content-type: application/json` (plus `Authorization: Bearer $RELAY_WEBHOOK_TOKEN` when set). Consecutive messages of a chat are [debounced](#debounce) into one POST; a single message looks like this:

```jsonc
{
  "channel": "whatsapp", // or "telegram"
  "chatId": "15551234567@s.whatsapp.net", // WhatsApp JID, or the Telegram chat id ("42")
  "from": "15551234567", // phone number, or Telegram user id
  "fromName": "Alex", // optional: push name / Telegram name
  "messageId": "3EB0C0FFEE", // use it for replyTo and reactions
  "text": "look at this", // text or caption ("" for a bare voice note)
  "transcript": "…", // optional: voice note / audio transcription
  "replyTo": "3EB0BEEF", // optional: id of the message this one quotes
  "quoted": {
    // optional: what the quoted message was (see below)
    "messageId": "3EB0BEEF", // same as replyTo
    "from": "bot", // "owner", "bot", a display name, or "unknown"
    "text": "Done.", // text or caption ("" when unknown, e.g. a bare file)
    "attachments": [], // optional: its files, when the relay's history has them
  },
  "attachments": [
    // files saved on this PC (absolute paths)
    {
      "path": "C:\\orca-messenger-relay\\data\\inbox\\3EB0C0FFEE.jpg",
      "mime": "image/jpeg",
      "name": "3EB0C0FFEE.jpg",
    },
  ],
  "mediaError": "file is too large", // optional: media that could not be stored, or "not transcribed: <why>" for audio
  "answers": [], // optional (Telegram): the owner answered a question by button or poll, see below
  "ts": "2026-11-23T21:00:00.000Z",
  "messages": [
    // every message of the POST, oldest first, each with the fields above (no "messages")
    { "messageId": "3EB0C0FFEE", "text": "look at this", "…": "…" },
  ],
}
```

`from: "bot"` (in `quoted` and in the history) always means "the bot", whatever `RELAY_BOT_NAME` says; it is part of the contract.

### Debounce

People often send a thought as several messages (or a voice note plus a line of text). The relay buffers them per chat and POSTs them together:

- Each message restarts a quiet timer of `RELAY_DEBOUNCE_MS` (default 8000). The batch goes out once the chat stayed quiet that long **and** no message of it is still downloading (Telegram) or being transcribed, so a voice note never leaves without its transcript or alone.
- `RELAY_DEBOUNCE_MAX_WAIT_MS` (default 30000) after its first message the batch closes even if the owner keeps typing; later messages start the next batch, which is sent after it. A message still pending then gets up to 7 minutes in all (beyond the transcriber's own timeouts); past that it goes without its media and with `mediaError: "not transcribed: timed out"` (`"media not processed: …"` for other files).
- `RELAY_DEBOUNCE_MS=0` sends each message as soon as its media is ready (still one message per POST, unless several land at once).
- Answers to questions (button taps, poll votes) join the same batch with a shorter timing: `RELAY_ANSWER_DEBOUNCE_MS` (default 3000) quiet and `RELAY_ANSWER_DEBOUNCE_MAX_WAIT_MS` (default 10000) cap. An answer's quiet time replaces the batch's after it and its cap can only bring the batch's deadline closer, so typed messages waiting when the owner taps go out in the same POST. See [answers to questions](#answers-to-questions-telegram).

The body is backward compatible: the top level reads like one message and `messages` lists each one. With several messages, `messageId`, `from`, `fromName` and `ts` are the **last** message's (react to or quote that one); `text` and `transcript` join the non-empty ones with `\n`; `attachments` are concatenated in order; `mediaError` joins the distinct ones with `; `; `replyTo` and `quoted` are those of the **first** message that quotes something (each entry of `messages` keeps its own). A single message is the same body with `messages: [itself]`.

```jsonc
{
  "channel": "telegram",
  "chatId": "42",
  "from": "42",
  "fromName": "Alex",
  "messageId": "12", // the last message
  "text": "look at this\nand this one", // texts joined; the voice note had none
  "transcript": "remember to buy coffee", // the voice note's
  "replyTo": "9", // from message 10, the first one quoting
  "quoted": { "messageId": "9", "from": "bot", "text": "Done." },
  "attachments": [
    {
      "path": "C:\\orca-messenger-relay\\data\\inbox\\tg-11.ogg",
      "mime": "audio/ogg",
      "name": "tg-11.ogg",
    },
  ],
  "ts": "2026-11-23T21:00:09.000Z",
  "messages": [
    {
      "messageId": "10",
      "text": "look at this",
      "replyTo": "9",
      "quoted": { "…": "…" },
      "attachments": [],
      "…": "…",
    },
    {
      "messageId": "11",
      "text": "",
      "transcript": "remember to buy coffee",
      "attachments": [{ "…": "…" }],
      "…": "…",
    },
    { "messageId": "12", "text": "and this one", "attachments": [], "…": "…" },
  ],
}
```

**Stop and restart.** On a stop signal (Ctrl+C, closing the terminal, SIGTERM) the relay sends every open batch at once with one short webhook attempt before it exits; a batch whose media is still downloading or transcribing 3 s later is not sent bare but kept for the next start. Nothing waiting is lost when the send fails or the process is killed outright (`taskkill /F`, a crash): Telegram messages stay in `telegram_pending` until their batch is done with, WhatsApp messages in `relay_buffer` (both in `data/relay.db`), and both are replayed on the next start. A Telegram message that fails 3 times is dropped and the owner is asked to send it again. Delivery is at least once: a kill right after a POST can send that batch again.

`quoted` comes from the platform first (Telegram's `reply_to_message`, WhatsApp's quoted message context) and from the relay's [history](#history) for what the platform leaves out: the text of a bare file, a transcript, attachments. It is omitted when neither knows anything about the quoted message; `replyTo` is always there.

### Answers to questions (Telegram)

When the owner taps an inline button or votes in a poll the bot sent ([asking questions](#asking-questions-telegram)), the relay acknowledges and edits the message at once, and POSTs the answer after a short batch window (see [debounce](#debounce)). Orca folds webhook calls that arrive while a run is starting into one run that only sees the first body, so answers close together are sent as **one** POST: `messages` holds one entry per tap or vote (each with its own `replyTo`, `quoted` and `answers`), the top-level `answers` concatenates them in order, and typed messages still waiting in the chat's batch go along in the same POST. A single answer looks like an owner message quoting the question, plus `answers`:

```jsonc
{
  "channel": "telegram",
  "chatId": "42",
  "from": "42",
  "fromName": "Alex",
  "messageId": "120", // the question message (a tap has no message of its own)
  "text": "Yes, merge", // the label; several questions: "1. Merge?: Yes\n2. Deploy?: Later"; poll: "home, beach"
  "replyTo": "120",
  "quoted": { "messageId": "120", "from": "bot", "text": "Merge PR #12?" },
  "attachments": [],
  "answers": [
    {
      "type": "button", // or "poll"
      "question": "Merge PR #12?", // the question (the message text for a single question without its own)
      "questionIndex": 0, // which question of the message (0-based)
      "options": ["Yes, merge"], // chosen label(s); a multiple-choice poll may have several
      "optionIndexes": [0],
      "recommended": true, // buttons: the chosen option was the recommended one
      "all": true, // buttons, optional: answered with the answer-all button
    },
  ],
  "ts": "2026-11-30T21:00:00.000Z",
  "messages": [{ "…": "…" }],
}
```

- **Buttons.** A tap is acknowledged, stored, and the message is edited to show the choice (`✅ Yes, merge`, or `✅ 2 · Later` per question). The answered question's buttons go away and the others stay until each is answered; a second tap on an answered question only shows "Already answered." The answer-all button answers every open question with its recommended option in one POST (one entry per question in `answers`).
- **Polls.** Polls are sent non-anonymous so the vote reaches the bot. The first vote is forwarded and the poll is closed, so it is final (a retracted vote is ignored; a multiple-choice poll sends all chosen options when the owner taps Vote).
- **Force reply.** The owner's typed answer is an ordinary message (debounced as usual) whose `replyTo` / `quoted` is the question. A reply to a poll quotes its question.

Taps and votes are not replayed after a crash: the answer is stored before it is sent, so a relay killed in between (including during its batch window) loses that answer (the question shows as answered). A clean stop sends open batches first.

### Voice notes and delivery

Voice notes are transcribed with ffmpeg + whisper.cpp. When `RELAY_FFMPEG_BIN` or `RELAY_WHISPER_BIN` points to a path that no longer exists (a winget upgrade moves ffmpeg), the relay falls back to `ffmpeg` / `whisper-cli` on PATH and logs a WARN. At startup it logs whether transcription is usable; when it is not, or a transcription fails, the message is still forwarded with the audio attachment and `mediaError: "not transcribed: <why>"`. Unless `RELAY_TRANSCRIPT_ECHO=false`, the relay also replies to the voice note with `🎙️ <transcript>` (or `⚠️ Voice note not transcribed: <why>`) before forwarding it; that echo is kept in the history with `from: "relay"`. The webhook payload is unchanged.

Delivery is retried with backoff (1 s up to 1 min, about 2 min in total) on network errors, 5xx, 408, 425 and 429. If it still fails, the failure is logged and the sender gets a short "<bot name> did not receive this message" notice. A message id seen twice is forwarded once.

## Outbound: sending as the bot

All endpoints are on the relay's loopback address (`http://127.0.0.1:7780` by default) and need `Authorization: Bearer $RELAY_API_TOKEN`. Answers are JSON; errors come as `{ "ok": false, "error": "…" }` with 400 (bad request) or 502 (the channel failed).

| Endpoint                | Body                                                                                           | Answer                          |
| ----------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------- |
| `POST /internal/send`   | `{ channel, chatId, text?, files?: [absolute paths], replyTo?, buttons?, poll?, forceReply? }` | `{ ok, messageId, messageIds }` |
| `POST /internal/react`  | `{ channel, chatId, messageId, emoji }` (`""` removes it)                                      | `{ ok }`                        |
| `POST /internal/typing` | `{ channel, chatId, on }`                                                                      | `{ ok }`                        |
| `GET /internal/history` | query `channel, chatId, limit?, before?` (see [history](#history))                             | `{ ok, messages }`              |

Long text is split into several messages; the first one quotes `replyTo`. Files follow the text, images as photos and everything else as documents (up to 64 MB on WhatsApp). `messageId` is the first message sent.

On Telegram, typing stays on (refreshed every 4.5 s) until `on: false`, until a message, file, poll or reaction is sent to that chat, or for at most 2 minutes. On WhatsApp it is a single "composing" presence that the app clears by itself.

### Asking questions (Telegram)

`/internal/send` takes one of these Telegram-only fields (`400` on WhatsApp). The answers come back through the [webhook](#answers-to-questions-telegram).

- **`buttons`**: inline buttons on the (last chunk of the) text, one block of rows per question.
  - Short form: `"Merge?:Yes, merge*|No;Deploy?:Now|Later*"`. `;` separates questions, `|` options, `*` marks the recommended one (shown with ⭐). The question ends at the last `:` before the first `|`. A single question may be just `"Yes*|No"`, asked by `text`. Use JSON when a label contains `;`, `|` or `:`.
  - JSON (as a string or as the value): `[{ "text": "Merge?", "options": ["Yes*", "No"] }]`, options also as `{ "label": "Yes", "recommended": true }`.
  - Object: `{ "questions": <short form or array>, "allRecommended": true, "allLabel": "All recommended" }`. `allRecommended` adds a button answering every open question with its recommended option (each question needs one); it shows while two or more are open. Without `allLabel` it is labelled `RELAY_TELEGRAM_ALL_LABEL`.
  - Up to 8 questions of up to 10 options (labels up to 60 characters). With several questions, labels are numbered (`1·Yes`, `2·Later ⭐`) and the numbered questions are listed under `text` (or make up the text when there is none).
- **`poll`**: `{ question, options: [2-10 labels], multi? }`, a native poll sent alone (no `text` or `files`).
- **`forceReply`**: `true` or `{ placeholder }` with `text`; the owner's app opens a reply to it.

### relay-send

```powershell
scripts\relay-send.ps1 -Channel whatsapp -ChatId 15551234567@s.whatsapp.net -Text 'Done.'
scripts\relay-send.ps1 -Channel telegram -ChatId 42 -TextFile C:\tmp\reply.md -File C:\tmp\shot.png -ReplyTo 10
scripts\relay-send.ps1 -Channel telegram -ChatId 42 -React '👍' -MessageId 10
scripts\relay-send.ps1 -Channel whatsapp -ChatId 15551234567@s.whatsapp.net -Typing on
corepack pnpm send -Channel telegram -ChatId 42 -Text 'hi'

# Telegram questions
scripts\relay-send.ps1 -Channel telegram -ChatId 42 -Text 'Merge PR #12?' -Buttons 'Yes, merge*|No'
scripts\relay-send.ps1 -Channel telegram -ChatId 42 -Text 'Before the deploy:' -Buttons 'Merge?:Yes*|No;Deploy now?:Yes|Later*' -AllRecommended
scripts\relay-send.ps1 -Channel telegram -ChatId 42 -Buttons '[{"text":"Time: which one?","options":["10:00*","11:00"]}]'
scripts\relay-send.ps1 -Channel telegram -ChatId 42 -Poll 'Where?' -Options home,beach,mountains -Multi
scripts\relay-send.ps1 -Channel telegram -ChatId 42 -Text 'Branch name?' -ForceReply -Placeholder 'feat/...'
scripts\relay-send.ps1 -Help
```

`-Buttons` takes the short form or JSON; `-AllRecommended` (and `-AllLabel`) add the answer-all button. `-Options` also accepts one string `'a,b,c'` or `'a|b|c'` (that is how `powershell -File` passes a list).

It reads `RELAY_API_TOKEN` and `RELAY_PORT` from the environment or `.env` (`RELAY_API_URL` overrides the address), prints the JSON answer and exits 1 on failure. Use `-TextFile` (UTF-8) for multi-line text.

## History

The relay stores every inbound message as forwarded and every message sent through `/internal/send` (one row per text chunk or file) in `data/relay.db`. Nothing is pruned.

`GET /internal/history?channel=telegram&chatId=42&limit=20&before=<messageId|time>` returns the `limit` (default 20, max 500) latest messages of the chat, oldest first. `before` is a message id, an ISO 8601 time or epoch milliseconds (digits from 1e12 up); only older messages are listed, and an unknown message id gives an empty list.

```jsonc
{
  "ok": true,
  "messages": [
    {
      "channel": "telegram",
      "chatId": "42",
      "messageId": "10", // absent when the channel did not return one
      "direction": "in", // "in" from the owner, "out" sent by the bot
      "from": "owner", // "bot" (sent via /internal/send) or "relay" (transcript echo)
      "fromName": "Alex", // optional
      "text": "look at this",
      "transcript": "…", // optional
      "attachments": ["C:\\orca-messenger-relay\\data\\inbox\\tg-10.jpg"], // absolute paths
      "replyTo": "9", // optional
      "ts": "2026-11-23T21:00:00.000Z",
    },
  ],
}
```

### relay-history

```powershell
scripts\relay-history.ps1 -Channel telegram -ChatId 42            # last 20
scripts\relay-history.ps1 -Channel telegram -ChatId 42 -Limit 50 -Before 120
scripts\relay-history.ps1 -Channel telegram -ChatId 42 -Json      # the raw answer
corepack pnpm history -Channel telegram -ChatId 42
```

Prints one line per message, `[2026-11-23 18:05] owner: look at this [file: tg-10.jpg]` (`bot (re 10): …` for a reply). Settings are read like `relay-send`.

## Security

- **Who can talk.** Only `RELAY_ALLOWED_NUMBERS` (WhatsApp, direct chats) and `RELAY_TELEGRAM_ALLOWED_USERS` (Telegram, private chats). The bridge checks the sender and the relay checks it again. Groups, broadcasts and statuses are dropped. Unknown Telegram users only get their own user id back.
- **Network.** The relay and wa-bridge bind to loopback only and refuse any other address. The bridge link uses `RELAY_BRIDGE_TOKEN`; the outbound API uses `RELAY_API_TOKEN` (no token, no access). Inbound media paths are only forwarded when they lie inside `RELAY_INBOX_DIR`.
- **Files out.** `/internal/send` uploads any absolute path it is given, so `RELAY_API_TOKEN` is as sensitive as the PC's files. Keep it out of logs and prompts.
- **Messages are data.** The relay never acts on message content; it only forwards it. Whatever the bot does with it is up to the bot.
- **Child processes.** The relay's tokens are removed from the environment of ffmpeg and whisper.cpp.
- **Secrets on disk.** `.env` and `data/` (database, inbox, audit log, `whatsapp.db` with the linked device keys) are git-ignored. The audit log records events, never message text.
- **WhatsApp ToS.** whatsmeow uses the unofficial multi-device protocol. Use a secondary number you can afford to lose.

## Development

```sh
corepack pnpm dev             # tsc --watch + node --watch
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test            # vitest
corepack pnpm test:bridge     # go vet + go test in wa-bridge
corepack pnpm format:check
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
