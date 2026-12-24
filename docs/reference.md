# Reference: webhook and API

This is the contract between orca-relay and the Orca bot. The webhook body is **schema 1**: its fields keep their names, types and meaning; newer data only ever appears as optional fields. Every POST carries `X-Relay-Schema: 1`. The API lives under `/v1/*`; `/internal/*` stays a permanent alias.

## Inbound: the webhook

Allowed messages are POSTed to the webhook URL with `content-type: application/json` (plus `Authorization: Bearer <webhook token>` when one is set, and a [signature](#signed-calls) when a signing key is set). Consecutive messages of a chat are [debounced](#debounce) into one POST; a single message looks like this:

```jsonc
{
  "channel": "whatsapp", // the connector's channel: "whatsapp", "telegram", or another one a connector adds
  "chatId": "15551234567@s.whatsapp.net", // WhatsApp JID, or the Telegram chat id ("42")
  "from": "15551234567", // phone number, or Telegram user id
  "fromName": "Alex", // optional: push name / Telegram name
  "messageId": "3EB0C0FFEE", // use it for replyTo and reactions
  "text": "look at this", // text or caption ("" for a bare voice note)
  "replyTo": "3EB0BEEF", // optional: id of the message this one quotes
  "quoted": {
    // optional: what the quoted message was (see below)
    "messageId": "3EB0BEEF", // same as replyTo
    "from": "bot", // "owner", "bot", a display name, or "unknown"
    "text": "Done.", // text or caption ("" when unknown, e.g. a bare file)
    "attachments": [] // optional: its files, when the relay's history has them
  },
  "attachments": [
    // files saved on the relay's machine (absolute paths)
    {
      "path": "/home/user/.local/share/orca-relay/inbox/3EB0C0FFEE.jpg",
      "mime": "image/jpeg",
      "name": "3EB0C0FFEE.jpg",
      "url": "http://100.64.0.10:7780/v1/files/…" // optional: only with public_url (relay on another machine)
    }
  ],
  "mediaError": "file is too large", // optional: media that could not be stored, or "not transcribed: <why>"
  "answers": [], // optional: the owner answered a question by button or poll, see below
  "ts": "2026-11-23T21:00:00.000Z",
  "transcript": "…", // optional: voice note / audio transcription
  "edited": true, // optional (new): the owner edited message `messageId`; `text` is the new text
  "deleted": true, // optional (new): the owner deleted message `messageId`
  "sticker": { "emoji": "👍", "animated": false, "fileId": "…" }, // optional (new): a sticker (the image is in attachments when stored)
  "location": { "latitude": 52.52, "longitude": 13.405, "name": "Cafe", "address": "Main St 1" }, // optional (new)
  "contacts": [{ "name": "Sam", "phones": ["+15550001111"], "vcard": "BEGIN:VCARD…" }], // optional (new)
  "group": { "name": "Team" }, // optional (new): a group message; chatId is the group, from the member
  "mentioned": true, // optional (new): a group message that mentions the bot or replies to it
  "eventId": "msg_…", // optional (new): the id of this webhook call, only at the top level (see below)
  "messages": [
    // every message of the POST, oldest first, each with the fields above (no "messages")
    { "messageId": "3EB0C0FFEE", "text": "look at this", "…": "…" }
  ]
}
```

**Groups.** A connector's `groups` setting lets the bot take part in group chats (Telegram and the three WhatsApp connectors; Baileys from 0.4.0):

| Setting | Values | Meaning |
| --- | --- | --- |
| `groups` | `off` (default), `mentions`, `all` | Group messages never reach the bot; only those that mention the bot (an @mention, a `/command@bot` on Telegram) or reply to it; or all of them. |
| `allowedGroups` | group chat IDs | The groups the bot takes part in (Telegram: negative numbers; WhatsApp: `…@g.us`). Every other group is ignored. |
| `groupSenders` | `allowed` (default), `anyone` | Who may talk to the bot in those groups: the senders in `allowed`, or every member. |

A group message reaches the bot as usual, with `chatId` the group, `from` the member, `group` and, when it applies, `mentioned`; answers sent to that `chatId` go to the group. With `mentions` the batch carries `mentioned: true` when any of its messages does. The relay remembers the groups it got messages from (allowed or not; never their text), which the [connector endpoints](#connector-settings-the-orca-plugin) list so the owner can allow one. Telegram bots see every group message only with privacy mode off (`/setprivacy` in @BotFather); otherwise only mentions, replies and commands. Buttons and polls are answered in private chats only.

`from: "bot"` (in `quoted` and in the history) always means "the bot", whatever the bot is called; it is part of the contract. Only `webhook.bot_label` / `relay_label` change these values.

**`eventId`** identifies the webhook call; `messageId` identifies a message. Every call has its own `eventId`, and a retry of the same call keeps it, whatever the channel or connector (the relay makes it; connectors send nothing for it). Use `subject-from=body.eventId` in the Orca automation, so each call starts its own run: Orca folds calls with the same subject into that subject's unfinished run, and every tap on one question message has the same `messageId`. `messageId` stays the one to reply and react to. `eventId` has the same value as the `webhook-id` of [signed calls](#signed-calls), and is sent with or without a signing key. Relays up to 0.2.1 do not send it.

Bots must tolerate channels they do not know (a new connector) and fields they do not know.

### Signed calls

With `webhook.signing_key` (`RELAY_WEBHOOK_SIGNING_KEY`) set, every call is signed as [Standard Webhooks](https://www.standardwebhooks.com/) specifies, which is what Orca checks when a webhook's card has a Standard Webhooks signing secret (Orca then refuses calls without a valid signature, so a leaked URL alone cannot start the bot):

- `webhook-id`: `msg_` and a hash of this relay's installation ID (random, kept in its database) and the messages the call carries. It is the same on every retry, and when the relay sends the same batch again after a restart (it stopped after the POST and before noting it), so a receiver can drop the repeat; two relays with their own databases never share an ID (a copied state folder is the same installation until its database is created anew). It is best effort, not an exactly-once guarantee: a replayed batch whose messages differ (part of it was already noted as done, or newer messages joined it) gets another ID, and the receiver sees those messages again. To drop repeats message by message, use `channel`, `chatId` and `messageId` of each entry of `messages` for an original message; an edit needs its `ts` and `text` too (one message can be edited several times), and a delete its `deleted` flag.
- `webhook-timestamp`: the attempt's time in Unix seconds (retries are signed again).
- `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<body>` over the exact bytes sent, keyed with the base64-decoded secret (the `whsec_` prefix removed).

The bearer token still goes along when one is set. Redirects are not followed (a signed call never reaches another address): the webhook URL must be the final one. Any other receiver can verify the same headers with a Standard Webhooks library.

### Debounce

People often send a thought as several messages (or a voice note plus a line of text). The relay buffers them per chat and POSTs them together:

- Each message restarts a quiet timer of `RELAY_DEBOUNCE_MS` (default 8000). The batch goes out once the chat stayed quiet that long **and** no message of it is still downloading or being transcribed, so a voice note never leaves without its transcript or alone.
- `RELAY_DEBOUNCE_MAX_WAIT_MS` (default 30000) after its first message the batch closes even if the owner keeps typing; later messages start the next batch, which is sent after it. A message still pending then gets up to 7 minutes in all; past that it goes without its media and with `mediaError: "not transcribed: timed out"` (`"media not processed: …"` for other files).
- `RELAY_DEBOUNCE_MS=0` sends each message as soon as its media is ready.
- Answers to questions (button taps, poll votes) join the same batch with a shorter timing: `RELAY_ANSWER_DEBOUNCE_MS` (default 3000) quiet and `RELAY_ANSWER_DEBOUNCE_MAX_WAIT_MS` (default 10000) cap. An answer's quiet time replaces the batch's after it and its cap can only bring the batch's deadline closer, so typed messages waiting when the owner taps go out in the same POST.

The top level reads like one message and `messages` lists each one. With several messages, `messageId`, `from`, `fromName` and `ts` are the **last** message's (react to or quote that one); `text` and `transcript` join the non-empty ones with `\n`; `attachments`, `answers` and `contacts` are concatenated in order; `mediaError` joins the distinct ones with `; `; `replyTo` and `quoted` are those of the **first** message that quotes something; `sticker` and `location` are the last message's that has one; `edited` and `deleted` appear only on the entries of `messages` they belong to. A single message is the same body with `messages: [itself]`.

**Stop and restart.** On a stop signal (Ctrl+C, closing the terminal, SIGTERM, a service stop) the relay sends every open batch at once with one short webhook attempt before it exits; a batch whose media is still downloading or transcribing 3 s later is not sent bare but kept for the next start. Nothing waiting is lost when the send fails or the process is killed outright: every accepted message stays in the database until its batch is done with and is replayed on the next start. A message that fails 3 times (it crashed the relay each time) is dropped and the owner is asked to send it again. Delivery is at least once: a kill right after a POST can send that batch again.

`quoted` comes from the platform first and from the relay's [history](#history) for what the platform leaves out: the text of a bare file, a transcript, attachments. It is omitted when neither knows anything about the quoted message; `replyTo` is always there.

### Answers to questions

When the owner taps an inline button or votes in a poll the bot sent, the relay acknowledges and edits the message at once and POSTs the answer after a short batch window. Answers close together are sent as **one** POST: `messages` holds one entry per tap or vote, the top-level `answers` concatenates them in order, and typed messages still waiting go along in the same POST. A later tap on the same message is another POST with the same `messageId` and its own `eventId`. A single answer looks like an owner message quoting the question, plus `answers`:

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
      "question": "Merge PR #12?",
      "questionIndex": 0,
      "options": ["Yes, merge"],
      "optionIndexes": [0],
      "recommended": true, // buttons: the chosen option was the recommended one
      "all": true // buttons, optional: answered with the answer-all button
    }
  ],
  "ts": "2026-11-30T21:00:00.000Z",
  "eventId": "msg_…", // this call's own id: another tap on message 120 has another one
  "messages": [{ "…": "…" }]
}
```

- **Buttons.** A tap is acknowledged, stored, and the message is edited to show the choice (`✅ Yes, merge`, or `✅ 2 · Later` per question). Answered questions lose their buttons; a second tap only shows "Already answered." The answer-all button answers every open question with its recommended option.
- **Polls.** Sent non-anonymous so the vote reaches the bot. The first vote is forwarded and the poll is closed; a retracted vote is ignored.
- **Force reply.** The owner's typed answer is an ordinary message whose `replyTo` / `quoted` is the question.

Taps and votes are not replayed after a crash: the answer is stored before it is sent, so a relay killed in between loses that answer.

### Voice notes

Voice notes are transcribed with ffmpeg + whisper.cpp. A configured path that no longer exists falls back to `ffmpeg` / `whisper-cli` on PATH with a WARN. When transcription is unavailable or fails, the message is still forwarded with the audio attachment and `mediaError: "not transcribed: <why>"`. Unless `RELAY_TRANSCRIPT_ECHO=false`, the relay replies to the voice note with `🎙️ <transcript>` (or `⚠️ Voice note not transcribed: <why>`), kept in the history with `from: "relay"`. A voice note replayed after a restart is not echoed again.

With `[transcription] enabled = false` (or `RELAY_TRANSCRIPTION_ENABLED=false`), the relay forwards voice attachments without attempting transcription or sending a transcription warning. An omitted setting preserves legacy behavior. The plugin's **Skip** action persists the off setting for that bot's relay.

Delivery is retried with backoff (1 s up to 1 min, about 2 min in total) on network errors, 5xx, 408, 425 and 429. If it still fails, the sender gets a short "<bot name> did not receive this message" notice. A message ID seen twice is forwarded once.

## Outbound: the API

The API listens on `127.0.0.1:7780` by default and needs `Authorization: Bearer <api token>` (no token configured, no access; compared in constant time). Answers are JSON; errors are `{ "ok": false, "error": "…" }` with 400 (bad request, or something the channel's connector does not support) or 502 (the channel failed). `/internal/<name>` is the same as `/v1/<name>`.

| Endpoint | Body or query | Answer |
| --- | --- | --- |
| `POST /v1/send` | `{ channel, chatId, text?, files?, replyTo?, buttons?, poll?, forceReply?, sticker?, location?, contact? }` | `{ ok, messageId, messageIds }` |
| `POST /v1/react` | `{ channel, chatId, messageId, emoji }` (`""` removes it) | `{ ok }` |
| `POST /v1/typing` | `{ channel, chatId, on }` | `{ ok }` |
| `POST /v1/edit` | `{ channel, chatId, messageId, text }` (a message the bot sent) | `{ ok }` |
| `POST /v1/delete` | `{ channel, chatId, messageId }` (a message the bot sent) | `{ ok }` |
| `GET /v1/history` | `channel, chatId, limit?, before?` | `{ ok, messages }` |
| `GET /v1/files/{id}` | an attachment's `url` (relay on another machine) | the file |
| `GET /v1/status` | admin token (or the API token when no admin token is set) | connectors, webhook, queue, transcription |
| `GET /v1/connectors` | admin token only (`api.admin_token` must be set) | every configured connector with its state, no secrets; see [Connector settings](#connector-settings-the-orca-plugin) |
| `PUT /v1/connectors/{id}` | admin token only; `{ preset?, enabled?, allowed?, token?, groups?, allowedGroups?, groupSenders?, autoLeave?, autoLeaveMinutes?, channel?, command? }` (`channel` and `command`: session token only) | `{ ok, restarting }`, then the relay restarts with the edited `relay.toml` |
| `DELETE /v1/connectors/{id}` | admin token only | `{ ok, restarting }`: the connector leaves `relay.toml` (its saved state, such as a WhatsApp session, stays in the state folder), then the relay restarts |
| `PUT /v1/settings` | admin token only; `{ echo?, quietMs?, orcaBotId?, botName?, webhookUrl?, webhookToken?, webhookSigningKey?, clearOrcaHook?, transcription? }` | `{ ok, restarting }`, likewise |
| `POST /v1/connectors/{id}/invites` | admin token only; `{ hours? }` (1 to 720, default 24) | `{ ok, code, invite, link?, qr? }`: a one-time code, a Telegram or WhatsApp link when the account is known, and the link's QR code (see [Requests and invites](#requests-and-invites)) |
| `DELETE /v1/connectors/{id}/invites/{invite}` | admin token only | `{ ok }`: revokes an open invite by the `id` `GET /v1/connectors` lists |
| `PUT /v1/connectors/{id}/requests` | admin token only; `{ kind, id, ignored?, forget? }` | `{ ok }`: ignores a request (`ignored: false` takes it back) or forgets it |
| `PUT /v1/bots/{id}` | admin token only; a relay with [several bots](#several-bots) | `{ ok, restarting: false }`: one bot's settings, with the fields of `PUT /v1/settings`; only that bot starts again |
| `POST /v1/bots` | admin token only; a relay with several bots; `{ id, name?, sendDirs? }` | `{ ok, restarting: false }`: adds a bot. The relay makes its data folder, and nothing else starts again |
| `DELETE /v1/bots/{id}` | admin token only; a relay with several bots | `{ ok, restarting: false, folder? }`: takes a bot out with its data and waiting messages. The connections stay, with nobody who answers there. `folder` is its data folder when the relay did not make it and so left it |
| `POST /v1/moves` | session token only; a relay with several bots; `{ config, bot?: { id, name?, sendDirs? }, check? }` | [moves a relay of one bot](#moving-a-relay-into-the-shared-one) here |
| `DELETE /v1/moves/{id}` | session token only | `{ ok, config, notes }`: takes that move back |
| `DELETE /v1/moves/{id}/old-address` | session token only | `{ ok }`: stops answering at the address of the old relay |
| `DELETE /v1/held/{bots or connectors}/{id}` | admin token only; a relay with several bots | `{ ok }`: turns on a part that waits [after repeated crashes](#when-a-part-fails) |
| `GET /v1/outbox` | admin token only | `{ ok, items: [{ id, channel, chatId, at, payload }] }`: batches waiting for a webhook (see [The outbox](#the-outbox)) |
| `POST /v1/outbox/{id}/done` | admin token only | `{ ok }`; `404` when no batch has that ID |
| `POST /v1/test` | admin token only | `{ ok, via }`: a test message through the path messages take now (`webhook` or `outbox`); `502` when the webhook refuses it |
| `GET /v1/events` | admin token only | server-sent events: `connector`, `webhook`, `group`, `contact`, `stopping` |
| `GET /v1/connectors/{id}/pairing` | admin token | `{ ok, state, pairing: { kind, value }, qr? }`; for a QR code `qr` is `{ size, path }`: SVG path data of its dark modules on a `size` × `size` grid (no quiet zone) |
| `POST /v1/shutdown` | admin token (or the API token when no admin token is set) | `{ ok }`, then the relay stops as on Ctrl+C (open batches sent first); `orca-relay service stop` uses it on Windows |
| `GET /healthz` | no token; answers loopback clients, but not requests carrying `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host` or `X-Real-IP` (a reverse proxy must send one or not route `/healthz`; an SSH forward sends none and is answered like a local client) | `{ ok: true, bootId }`; compare `bootId` with the local discovery record before using its session token |

**Send.** Long text is split into several messages (at the connector's limit); the first one quotes `replyTo`. `files` are absolute paths on the relay's machine (up to 10), sent after the text, images as photos and everything else as documents. `POST /v1/send` also takes `multipart/form-data`: the JSON body in a `request` field, the files as file fields, and a sticker as a field named `sticker` (`orca-relay send` does this by itself when the relay is not local). Each upload gets its own folder under `<state dir>/uploads`. When the send is done, whatever its answer, the files that went out stay like received files in the inbox (the history points at them; nothing is pruned, so clean up `uploads` yourself if needed) and the others are removed. A `400` or `502` can come after part of the request went out: the history lists what did. When bots may be on another machine (the API listens off loopback, or `api.public_url` is set for a reverse proxy or tunnel, or `api.restrict_files = true`), `files` and sticker paths must be uploads, received files (the inbox) or lie in `api.send_dirs` (`RELAY_SEND_DIRS`); a path is resolved (links included) before the check, the connector gets the resolved path, and one that does not resolve is refused. The refusal names the `send_dirs` folders. Relays the Orca plugin sets up start this way, with the `outbox` folder of the bot's home folder as their one send folder (`orca-relay init --send-dir <folder>` writes the same). Otherwise (a local relay for a local bot) any path on the relay's machine works; `restrict_files = false` keeps that explicitly. The limit is on what the relay takes, not on the bot: a bot that runs commands can still read other files, or upload one with `orca-relay send --upload`. `messageId` is the first message sent. Polls, stickers, locations and contacts are sent alone:

- `sticker`: an absolute `.webp` path, a platform sticker ID (Telegram `file_id`, for example one the owner sent), or `{ path }` / `{ fileId }`.
- `location`: `{ latitude, longitude, name?, address? }` (with both name and address Telegram sends a venue).
- `contact`: `{ name, phone, vcard? }`.

What each channel supports depends on its connector (`GET /v1/status` lists the capabilities). A request for something the connector does not advertise fails with `400 unsupported: <capability> on <channel> (<connector>)`, never silently.

| Feature | Telegram | WhatsApp (whatsmeow, whatsapp-rust, Baileys) |
| --- | --- | --- |
| Text, files, replies, reactions, typing | yes | yes |
| Voice notes in (transcribed) | yes | yes |
| Buttons, force reply | yes | no |
| Polls | yes | no |
| Edit / delete own messages | yes / yes | yes / yes |
| Owner's edits / deletes reach the bot | edits | edits and deletes |
| Stickers, locations, contacts (both ways) | yes | yes |
| Groups: mentions or every message, allowed groups and senders, leaving | yes | yes |
| Video in | no | no |

In a WhatsApp group, a reply or a reaction needs the author of the message it is about. The connectors keep those of the last 2000 group messages, in `group-authors.jsonl` in their state folder (`connectors/<id>/`): chat, message and author IDs (an author can be a phone number), never the text. A new login starts empty. Before 0.4.0 the list is only in memory and a restart empties it too. A reply to an older one goes out without the quote, and a reaction to it fails with `400`.

Typing on Telegram stays on (refreshed every 4.5 s) until `on: false`, until something is sent to that chat, or for at most 2 minutes. On WhatsApp it is a single "composing" presence.

### Asking questions

- **`buttons`**: inline buttons on the (last chunk of the) text, one block of rows per question.
  - Short form: `"Merge?:Yes, merge*|No;Deploy?:Now|Later*"`. `;` separates questions, `|` options, `*` marks the recommended one (shown with ⭐). The question ends at the last `:` before the first `|`. A single question may be just `"Yes*|No"`, asked by `text`. Use JSON when a label contains `;`, `|` or `:`.
  - JSON (as a string or as the value): `[{ "text": "Merge?", "options": ["Yes*", "No"] }]`, options also as `{ "label": "Yes", "recommended": true }`.
  - Object: `{ "questions": <short form or array>, "allRecommended": true, "allLabel": "All recommended" }`. `allRecommended` adds a button answering every open question with its recommended option (each question needs one); it shows while two or more are open. Without `allLabel` it is labelled `RELAY_TELEGRAM_ALL_LABEL`.
  - Up to 8 questions of up to 10 options (labels up to 60 characters).
- **`poll`**: `{ question, options: [2-10 labels], multi? }`, sent alone.
- **`forceReply`**: `true` or `{ placeholder }` with `text`.

## Connector settings (the Orca plugin)

The [Orca plugin](../orca-plugin/README.md) reads and changes the relay's channels through these endpoints. They take only the admin token, and only when `api.admin_token` (`RELAY_ADMIN_TOKEN`) is set: the bot's API token can never change who may talk to it.

`GET /v1/connectors` lists every connector in the configuration, disabled ones included:

```jsonc
{
  "ok": true,
  "version": "0.3.0",
  "botName": "Nova",
  "editable": true, // false when the relay runs without a relay.toml
  "readOnly": null, // why it is not editable
  "connectors": [
    {
      "id": "telegram",
      "kind": "telegram",
      "channel": "telegram",
      "preset": "telegram", // "telegram", "whatsmeow", "whatsapp-rust", or null for a custom connector
      "enabled": true,
      "allowed": ["100001"],
      "secrets": { "token": true }, // whether each secret is set; never its value
      "envManaged": false, // set by RELAY_* variables: shown, not editable
      "groups": { "mode": "off", "allowed": [], "senders": "allowed" },
      "started": true, // the rest only for enabled connectors
      "state": "connected", // starting, pairing, connected, disconnected, loggedOut, error
      "detail": null,
      "pairing": false,
      "lastInbound": null,
      "groupsSupported": true, // the connector can take part in groups
      "seenGroups": [{ "id": "-1001234567890", "name": "Team", "lastSeen": 1765190400000 }],
      "contacts": { "100001": { "name": "Ana", "username": "ana" } } // names the relay saw, by sender ID
    }
  ],
  "settings": { "echo": true, "quietMs": 8000, "envManaged": [] }, // relay-wide; envManaged: RELAY_* variables that decide
  "webhook": { "configured": true, "lastAttempt": null, "lastDelivered": null },
  "pending": { "buffered": 0 }
}
```

`contacts` maps an allowed sender ID to the `name` and `username` (Telegram handle, without `@`) the relay learned from a message, an approved request, or an invite. The relay stores these details in its database and updates them as it receives messages. An older allowlist entry can lack a name until the sender writes again. The relay also retains titles for allowed groups in `seenGroups`.

The built-in Telegram connector also tries to look up an existing allowed private chat when its name is missing. An unavailable profile leaves the numeric ID authorized. `webhook.orcaHookId` shows the ID of a bound Orca Cloud hook when the URL has Orca's recognized format. `clearOrcaHook` clears the URL and signing configuration only when that ID still matches the current configuration. The relay never returns the URL or signing secret.

`PUT /v1/connectors/{id}` changes a connector, or adds one when no connector has that ID. Every field is optional and what is left out stays:

- `preset` (needed to add one, unless `channel` and `command` are given): `telegram` (built in), `whatsmeow` (the external connector, command `whatsmeow-connector`) or `whatsapp-rust` (built in, experimental). A connector's kind and command cannot change.
- `review` and `channel` (instead of `preset`): add [a connector of your own](#connectors-of-your-own) after its review; `review` alone approves one again after it changed. Session token only.
- `settings`: that connector's own settings by key, as its manifest declares them; `null` or `""` clears one. Session token only.
- `channel` and `command` (instead of `preset`): add an external connector without a review, with that channel (lowercase letters, digits, `-`, `_`) run by that command line (program, then arguments). Only with the session token of the [discovery file](#the-discovery-file), which only programs of the relay's own user on its machine can read: the admin token gets `400` for them, so a relay reached over a network never runs a program it was sent.
- `enabled`: `true` or `false`.
- `allowed`: the whole list, Telegram user IDs (digits) or WhatsApp numbers (digits with the country code; spaces, `+`, `-` and brackets are dropped).
- `addAllowed`, `removeAllowed`, `addGroups`, `removeGroups`: people or groups to add or take out, applied to the list as it is when the edit is written, so an invite used meanwhile is kept. With the whole list in the same edit, they apply to that list.
- `token`: the Telegram bot token, which replaces the saved one.
- `groups`, `allowedGroups` (the whole list) and `groupSenders`: see [Groups](#inbound-the-webhook).

`PUT /v1/settings` changes relay-wide settings the same way: `echo` (`[transcription] echo`, reply to each voice note with its transcript), `quietMs` (`[debounce] quiet_ms`, up to 120000), `orcaBotId` (`orca_bot_id`, the Orca bot the relay serves; `""` removes it), `botName` (`bot_name`), and `webhookUrl` / `webhookSigningKey` (`[webhook] url` / `signing_key`, write-only: `settings` only says whether they are set; `webhookSigningKey: ""` removes the secret, and a new one replaces a `signing_key_file`). A setting decided by a `RELAY_*` variable is refused with `409`. Supply the new URL and the signing secret (or an empty signing secret for unsigned delivery) in the same edit when replacing a signed webhook. To change the origin of a webhook with a bearer token, explicitly set `webhookToken` in the same request. An empty value removes the token and any `token_file` reference. For an environment-managed bearer, change the origin and credentials in the environment. A webhook response of `401` or `403` keeps the messages pending and sets `webhook.credentialsRejected` in relay status. The relay tries them again after a minute, then at growing intervals of up to 10 minutes, and as soon as the webhook accepts another call or the settings change.

`GET /v1/connectors` also reports `build`: `official` (true only for the programs and images the release workflows build, which set `ORCA_RELAY_RELEASE`), `release` (that tag, or `null` for a local or development build) and, for the relay's own session, `executable` (the running program's path). `orca-relay paths` reports the same `build` without the path.

`GET /v1/connectors` can report transcription readiness, effective enablement (`null` for legacy configs), language, and which components are available. The local session also receives resolved FFmpeg, Whisper and model paths (`ffmpeg`, `whisper`, `model`), the configured ones (`ffmpegConfigured`, `whisperConfigured`), why transcription cannot run (`problem`, such as `whisper.cpp not found at <path> nor on PATH`) and fallback notes (`notes`). `PUT /v1/settings` accepts `transcription: { enabled?, language?, ffmpeg?, whisper?, model? }`. Remote admins can change enablement or language for components configured on their relay host. File paths require that relay's local session token and must be absolute; one pair of surrounding quotes (Windows' Copy as path) is dropped.

`GET /v1/events` streams changes as [server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html), one JSON object per `data:` line. Events include connector state (`{"type":"connector","id","state","detail","pairing","started"}`), webhook delivery (`{"type":"webhook","delivered","at"}`), group details (`{"type":"group","connector","id"}`), allowlisted contact details (`{"type":"contact","connector"}`), missed events (`{"type":"lagged","missed"}`), and shutdown (`{"type":"stopping","restart"}`). After a restart, a local relay has a new session token. A comment line every 15 s keeps the connection open.

### Connectors of your own

From 0.4.0. A connector folder describes itself in [`orca-connector.json`](connectors.md#the-manifest). These endpoints take only the session token of the [discovery file](#the-discovery-file), so only a program of the relay's own user on its machine can use them: not the bot's token, not the admin token, and not the bot's tools.

| Endpoint | What it does |
| --- | --- |
| `POST /v1/custom/review` `{ path, args? }` | Looks at a folder or a program and starts nothing. `{ ok: true, review: { digest, watched: { files, entry }, manifest, folder, dir, command, needs, install }, suggest: { id, channel }, returning }`, or `{ ok: false, problem }`. `args` are for a program |
| `POST /v1/custom/jobs` `{ kind, review }` | `kind` `install` runs the manifest's install command (up to 10 minutes); `check` starts the connector in conformance mode and runs the suite (up to 3 minutes). One at a time. `{ job }` |
| `GET /v1/custom/jobs/{id}` | The job: `state` (`running`, `done`, `failed`, `cancelled`), `problem`, the last lines of `output` (untrusted), and for a check how many `checks` ran and which `failed` |
| `DELETE /v1/custom/jobs/{id}` | Stops it and the programs it started |
| `PUT /v1/connectors/{id}` `{ review, channel }` | Adds the connector the owner approved |

`review.digest` covers the manifest, the folder, the resolved command and the files in `watched.files`: the connector's own files the command starts with ([which ones](connectors.md#what-asks-for-a-new-review)). It does not cover other code in the folder, installed packages or the runtime, so a Node.js update does not ask again. `watched.entry` is `false` when none of the watched files is code, as with `npm start`. The digest is checked again before every install, check and start. When something changed the connector does not run and its `problem` is `needsReview`, until a new `review` is approved. The program is resolved to a full path when it is approved, that file is what runs, and arguments are never put through a shell.

`problem` is `{ code, message, detail? }`: `message` is the relay's own, `detail` what the connector wrote (untrusted). Codes: `manifest`, `missingProgram`, `missingRuntime`, `oldRuntime`, `missingFolder`, `dependencies`, `install`, `timeout`, `cancelled`, `protocol`, `crashed`, `conformance`, `settings` (a required one is missing), `needsReview`, `sameAccount` (another connector is linked to the same account, so this one stopped: both would answer). `GET /v1/connectors` reports it per connector, together with `custom`: what the manifest says, `value` or (for a secret) `set` of each setting, and, only for the local session, the folder and command. A connector of your own follows the same file rules as the others ([Send](#outbound-the-api)).

### Requests and invites

A connector that advertises `strangers` (protocol 1.2) tells the relay about people it does not forward (senders not in `allowed`) and groups it drops; the relay also notes the groups of group messages it does not allow. None of it reaches the bot: each becomes a request in `GET /v1/connectors` (`requests`: `kind` `person` or `group`, `id`, `name`, `username`, `preview` (the start of the latest message, at most 120 characters, untrusted), `firstSeen`, `lastSeen`, `count`, `ignored`, `left`). The owner allows one by adding it to `allowed` or `allowedGroups`, or ignores it. Requests are capped (100 per connector, 30 new an hour), so nobody can fill the disk.

An invite (`POST /v1/connectors/{id}/invites`) is a one-time code that lets its holder in. On Telegram, open `t.me/<bot>?start=<code>` and press Start. On WhatsApp, open the `wa.me/<number>` link and send its prefilled `Invite code: <code>` message. If the paired number is unavailable, send the bare code to the bot's WhatsApp number. The relay adds the sender to `allowed` in `relay.toml` and answers with a welcome. Codes expire after 24 hours by default, and at most 20 can be open. The relay stores only the SHA-256 hash of each code.

**Auto-leave.** With `autoLeave = true`, connectors that advertise `leaveGroups` leave unallowed groups 10 minutes after the relay first sees the group. Configurations without `autoLeave` leave group membership alone. The panel enables it for new Telegram and WhatsApp connectors it creates. Use the connector settings or `PUT /v1/connectors/{id}` to change `autoLeave` or the grace period (`autoLeaveMinutes`). If the grace period expires while the connector is offline, the relay waits for it to reconnect.

### The outbox

A relay that serves an Orca bot (`orca_bot_id`) but has no webhook URL yet does not drop what it receives: it keeps each closed batch (its schema-1 body, as it would be POSTed) in the outbox, and its messages stay in the buffer. Once the webhook URL is set the relay restarts and delivers them through the webhook. The Orca plugin only shows how many wait. A client with the admin or session token may take a batch itself (`GET /v1/outbox`) and say it is done (`POST /v1/outbox/{id}/done`). A stop keeps the messages buffered for the next start. `GET /v1/connectors` says which way messages go in `delivery: { mode, outbox }` (`mode`: `webhook`, `outbox`, or `none` without a webhook and an Orca bot, when messages are dropped as before), and `GET /v1/events` sends `{"type":"outbox","pending"}` when the outbox changes.

Delivery is at least once, not exactly once: a relay that stops after the webhook took a batch and before it recorded that sends the messages again. A replay may also group waiting messages into other batches, and a batch's `id` and `webhook-id` follow from the messages in it, so they change with the grouping. [Signed calls](#signed-calls) says how a receiver drops the repeats.

### The discovery file

While it runs, `orca-relay run` writes `relay-<port>.json` into `instances` of the user data folder (`orca-relay paths` prints it; `ORCA_RELAY_DISCOVERY_DIR` moves it; `--no-discovery` writes none) with `version`, `pid`, `url`, `token`, `botName`, `orcaBotId`, `configFile`, `stateDir` and `startedAt`. `token` is made at each start and opens every endpoint; the file is private to the user (as `relay.toml` is) and removed when the relay stops. The Orca plugin and `orca-relay mcp` find relays there, so nothing is typed.

A relay with [several bots](#several-bots) writes `shared.json` instead, with `bots` (`id`, `name` and `token`, the key of that bot) in place of `botName` and `orcaBotId`. Programs up to 0.4.0 do not read it. It is written again when the bots change; keys stay the same until the relay stops. For a bot that [moved here](#moving-a-relay-into-the-shared-one) there is also a `relay-<old port>.json` with that bot's key and `movedTo: "shared.json"`, for programs that were started before the move.

The relay writes the change into `relay.toml` in place (comments and layout stay), checks the file as it does at start, and answers `{ ok: true, restarting }`. A connector edit is applied while the relay runs (`restarting: false`): only the connector it touches starts again, commands for it wait meanwhile, and the others keep their connection. For a relay-wide setting (`restarting: true`) it stops as on Ctrl+C (open batches are sent first) and starts again in the same process with the file, so the service manager sees no exit. Should the file not load at that point (because of a `RELAY_*` variable), the relay keeps running with the settings it had and logs why. A bad value, or a change the relay would refuse at start (two enabled connectors for one channel, a Telegram connector without a token), is a `400`; a connector set by `RELAY_*` variables, a relay without a `relay.toml` or a restart already under way is a `409`. Error messages never repeat a submitted value.

## Several bots

One relay can serve every bot of a computer. Its connections belong to the relay, and each says which bot answers its private chats and which one each group. A bot has its own webhook, waiting messages, history, received files and settings.

```toml
version = 2
state_dir = "data"

[api]
listen = "127.0.0.1:7780"

[transcription]              # the programs and the model, one set for the computer
whisper = "/path/to/whisper-cli"
model = "/path/to/ggml-large-v3-turbo.bin"

[[bot]]
id = "nova"                  # the Orca bot ID
name = "Nova"
[bot.webhook]                # as [webhook] in a file for one bot
url = "<copy it from the Orca automation card>"
[bot.transcription]
enabled = true               # with language and echo, for this bot

[[bot]]
id = "atlas"
name = "Atlas"
[bot.webhook]
url = "<Atlas's webhook URL>"

[[connection]]
id = "whatsapp"
kind = "external"            # id, kind, channel, command, enabled and settings as in [[connector]]
channel = "whatsapp"
command = ["whatsmeow-connector"]
bot = "nova"                 # the private chats; leave it out for nobody
people = ["15550100100"]     # who may talk

[[connection.group]]
id = "120300000000000001@g.us"
bot = "atlas"
read = "all"                 # mentions (default) or all
senders = "allowed"          # allowed (default: the people above) or anyone
```

A `relay.toml` without `version = 2` describes one bot and works as before.

A `[[bot]]` also takes `token` or `token_file` (for a bot on another computer), `state_dir` (default `bots/<id>` in the relay's), `inbox_dir`, `database`, `send_dirs` (default `outbox` in its `state_dir`), `[bot.debounce]`, `[bot.questions]` and `[bot.channels]`. Two bots cannot share a folder or a token. `RELAY_*` variables name no bot, so they set nothing here and the relay warns about them. A group entry with a mistake (a wrong value, an unknown field, a bot the file does not have, or a group listed twice) is closed: no bot answers or writes there, and the relay never leaves it. When the relay cannot tell which group was meant, no bot writes to a group that is not listed, and `autoLeave` does nothing, until the file is corrected. That goes for the connection of an entry whose ID cannot be read; for the connections an ID may belong to when it does not fit the platform of its own; and for every connection when the file has a section with an unknown name, such as `[[group]]` or `[[conection.group]]`. `problems` names the section or entry. A group below the wrong connection of the same platform, or below one of a platform the relay does not know, cannot be noticed.

**Who gets a message.** A group's messages go to its bot, by that group's own `read` and `senders`. A private chat goes to the connection's `bot`. Where nobody answers, nothing is kept. When a chat moves to another bot, what the first one received stays with it: the new one starts with an empty history, and a button of an earlier question no longer answers.

**Channel names.** A bot's webhook bodies and calls name a connection by its `channel`. A second connection of the same kind needs another name (`whatsapp-2`), which the relay picks when the connection is added through the API. `[bot.channels]` (`<connection id> = "<name>"`) gives a connection another name for one bot, for a bot that would otherwise have two of the same name.

**Keys.** The relay makes a key for each bot at each start and writes it to [`shared.json`](#the-discovery-file). A bot's key (or its `token`) opens `send`, `react`, `typing`, `edit`, `delete`, `history` and `files`, for that bot only:

- It writes only where it answers. The bot of a connection's private chats may also write first to anyone there, but not to another bot's group. When other bots have groups on that connection, it must give a chat's ID as the webhook body writes it: a number on Telegram, not `@name`.
- It sends only files it received, uploaded or has in its `send_dirs`, and never one from another bot's folders or the relay's own, whatever `send_dirs` says. That covers all of `bots` in the relay's `state_dir` but its own folder, the folders of a bot whose section has a mistake, everything else the relay keeps in its `state_dir` (logins, databases and their copies, records of moves, logs), its `relay.toml`, the settings of every relay that moved here (also `relay.toml.moved`), and the files that settings name for tokens and keys (`token_file`, `signing_key_file`, `tls_key`).
- A refusal is the same whether the chat or channel belongs to another bot or to nobody.

The admin and session tokens open no bot by themselves: with one, those calls, `/v1/outbox` and `/v1/test` need the header `x-relay-bot: <bot id>`. A bot's key with that header naming another bot is refused with `403`.

This keeps bots from acting as each other by mistake. It does not protect them from a bot that runs commands as your user, which can read `shared.json`, `relay.toml` and every database.

**The API.** `GET /v1/connectors` has `bots` (each with `id`, `name`, `running`, `problem`, `held`, `channels` and its own `settings`, `transcription`, `delivery`, `webhook` and `pending`) and `problems` in place of those fields at the top. Each connector adds `bot`, `routes` (`{ id, bot, read, senders }` for each group, with `closed: true` for one with a mistake) and `held`. `GET /v1/status` has `bots` too, and events about a bot carry `bot`.

| Edit | Fields |
| --- | --- |
| `PUT /v1/connectors/{id}` | `bot` (`""`: nobody) and `routes`: a list of `{ id, bot?, read?, senders?, remove? }`. Groups not named stay, and a new one goes to the bot of the private chats. `allowed` writes `people`. `groups`, `allowedGroups` and `groupSenders` are refused |
| `PUT /v1/bots/{id}` | the fields of `PUT /v1/settings`, except `orcaBotId` and the transcription paths |
| `PUT /v1/settings` | only `transcription`: the programs, and the defaults for bots that say nothing |

None of them restarts the relay, and a connection starts again only when what its connector is told changed. An edit that would switch off a part of the file is a `400`.

### Moving a relay into the shared one

The Orca plugin does this in its Relay tab, and `orca-relay import --shared` does it for a relay whose settings come from `RELAY_*` variables or an `.env` file. Both use `POST /v1/moves` with the session token of `shared.json`. `config` is the `relay.toml` of the relay that moves, which has to be stopped and to have ended: while a program still has its database open the call waits up to 10 seconds and then fails. `bot` names its bot when the file does not (`sendDirs` counts when the file has none). With `check: true` nothing changes and the relay may still run: the answer has `bot`, `connections` (their new IDs) and `notes` (what will be different), or says why it cannot move.

- The bot's data folder stays where it is and is opened from there. The settings are copied. The login of a connection moves with its folder and is never copied, because two programs with one login break it.
- The relay then waits up to a minute for each connection to come back with the same account. When one does not, everything goes back and the call fails. A move that was interrupted goes back at the next start. One that could not go back completely stays in `moves` with `unfinished`; `DELETE /v1/moves/{id}` tries again, also when the old `relay.toml` is gone by then.
- The old `relay.toml` is kept as `relay.toml.moved` for the way back. It holds the tokens of the old relay.
- The relay also answers at the old address, for that bot only, with its old API token. It does so until the move is taken back, the bot leaves the relay, or `DELETE /v1/moves/{id}/old-address` closes it.
- Each move is written down in `moves/<id>.json` in the data folder, with a copy in `<id>.json.copy` that counts when the first file is damaged. A move of which neither can be read is not listed in `moves`, and the relay leaves its files as they are. The Orca plugin refuses to remove, move or update relays then, until its owner presses **Set aside** in the panel, which moves those files to `moves-set-aside` next to the folder `bots`.
- For a bot that is here already, only the connections of the second relay move. Messages must not wait in it.
- A relay that other computers reach (another address than loopback, `public_url`, TLS), one with a newer database, or one whose account is here already does not move.

`GET /v1/connectors` lists the moves for the session token as `moves`: `{ id, bot, config, connections, unfinished, oldPort, undoBlocked }`. `DELETE /v1/moves/{id}` takes one back: people, groups and other settings changed since then go into the old `relay.toml`, and the old relay can be started again, with this version or a newer one. `undoBlocked` says why that is not possible now, for example because another bot answers on one of the connections.

### When a part fails

- A mistake in one `[[bot]]` or `[[connection]]` switches off that part and is listed in `problems`. Only a file that cannot be read, or a wrong `[api]`, stops the start. A group of a bot that is off stays that bot's.
- A bot whose database cannot be opened is off, and its `problem` says why. Messages for it are refused, and the chat is told, at most every 10 minutes. On a Telegram connection without another running bot nothing is said: Telegram delivers them again once the bot is back.
- After three starts within 10 minutes that ended without a stop, the relay opens only the API and its bots and connections are `held`. `orca-relay turn-on` lists them, and `orca-relay turn-on bot <id>` or `orca-relay turn-on connection <id>` turns one on (as `DELETE /v1/held/{bots or connectors}/{id}` does). Turn them on one by one to find the one that breaks the relay. A requested stop never counts, however long it takes and even when the program is ended by force meanwhile.
- The messages of a bot turned on this way start with new attempts, and their files are worked on one after the other. Only the message being worked on when the relay ends loses an attempt. After three it is dropped, and the chat is told once its connection is up.
- A damaged `connections.db` (requests, invites, names, how far Telegram was read) is renamed to `connections.db.damaged-<time>` and a new one is made.

## History

The relay stores every inbound message as forwarded and every message it sends (one row per text chunk or file). Nothing is pruned.

`GET /v1/history?channel=telegram&chatId=42&limit=20&before=<messageId|time>` returns the `limit` (default 20, max 500) latest messages of the chat, oldest first. `before` is a message ID, an ISO 8601 time or epoch milliseconds (12+ digits); only older messages are listed, and an unknown message ID gives an empty list.

```jsonc
{
  "ok": true,
  "messages": [
    {
      "channel": "telegram",
      "chatId": "42",
      "messageId": "10", // absent when the channel did not return one
      "direction": "in", // "in" from the owner, "out" sent by the bot or the relay
      "from": "owner", // "bot" or "relay" (transcript echo)
      "fromName": "Alex", // optional
      "text": "look at this",
      "transcript": "…", // optional
      "attachments": ["/home/user/.local/share/orca-relay/inbox/tg-10.jpg"],
      "replyTo": "9", // optional
      "ts": "2026-11-23T21:00:00.000Z"
    }
  ]
}
```

## The command line

`orca-relay` is the relay and its client. Every command takes `--config <relay.toml>` and `--env-file <file>` (or `--no-env-file` to read none, not even `./.env`); client commands take `--api-url`, `--token` and `--bot` (default: `RELAY_API_URL` / `RELAY_API_TOKEN`, or the local relay's own settings). The token is picked most specific first: `--token`; `--bot <name or id>` (the address and token from that bot's running relay's discovery file); the discovery file of the relay at `--api-url`; an explicit `--config`; the relay of the bot whose `bot.json` is in the current folder; then `./relay.toml` or the user's relay.toml, whose token only goes to the address it listens on. A refused request (401/403) says on stderr which token was sent and how to give the right one. In a relay with [several bots](#several-bots) each of these finds the bot's own key, and a call that could be for more than one bot is refused until `--bot` names it (a name two bots have does not count). `status`, `pair`, `turn-on` and `service stop` use the owner's key there.

```sh
orca-relay run                                   # the relay (the default command)
orca-relay send --channel telegram --chat 42 --text "Done." --reply-to 10
orca-relay send --channel telegram --chat 42 --text-file reply.md --file shot.png
orca-relay send --channel telegram --chat 42 --text "Merge PR #12?" --buttons "Yes, merge*|No"
orca-relay send --channel telegram --chat 42 --text "Before the deploy:" --buttons "Merge?:Yes*|No;Deploy now?:Yes|Later*" --all-recommended
orca-relay send --channel telegram --chat 42 --poll "Where?" --option home --option beach --multi
orca-relay send --channel telegram --chat 42 --text "Branch name?" --force-reply --placeholder "feat/..."
orca-relay send --channel whatsapp --chat 15551234567@s.whatsapp.net --latitude 52.52 --longitude 13.405 --location-name Cafe
orca-relay send --channel whatsapp --chat 15551234567@s.whatsapp.net --contact-name Sam --contact-phone +15550001111
orca-relay send --channel telegram --chat 42 --sticker sticker.webp
orca-relay react --channel telegram --chat 42 --message-id 10 --emoji "👍"
orca-relay typing --channel whatsapp --chat 15551234567@s.whatsapp.net on
orca-relay edit --channel telegram --chat 42 --message-id 11 --text "Done, fixed."
orca-relay delete --channel telegram --chat 42 --message-id 11
orca-relay history --channel telegram --chat 42 --limit 50 --before 120 --text
orca-relay fetch <attachment url> --out downloads
orca-relay status | doctor | config check | pair <connector> | health
orca-relay turn-on [bot|connection <id>]         # what is held after repeated crashes (several bots)
orca-relay init [--listen 127.0.0.1:7781] [--orca-bot-id <id>] [--send-dir <folder>] | token | paths
orca-relay init --shared --path <relay.toml> --state-dir <folder>    # settings for several bots, still without any
orca-relay import --shared [--env <.env>] [--bot <orca bot id>] [--bot-name <name>]   # a stopped relay into the running shared one
orca-relay service [--instance <name>] install|uninstall|start|stop|restart|status   # named: one service per relay
orca-relay run --exit-with-stdin              # stops when standard input closes (a parent such as the Orca plugin)
orca-relay mcp [--bot <id or name>]          # MCP server on stdio: relay_send, relay_react, relay_history (for that bot's relay)
orca-relay transcription [--bot <orca bot id>] [status]        # the transcription object of GET /v1/connectors
orca-relay transcription [--bot <id>] set --ffmpeg <path> --whisper <path> --model <path> --language auto --enable
orca-relay conformance --builtin telegram | -- <connector command>
```

They print the relay's JSON answer and exit 1 on failure. `orca-relay transcription` reaches a relay on this computer through its discovery file (the relay linked to the bot of `--bot`, and only that one; else the bot of the `bot.json` in the current folder, else the only relay running) and needs no token; `set` sends `PUT /v1/settings` with `transcription`, waits for the relay to restart and prints the new status, and exits 1 when `--enable` was asked and transcription is still not ready. In a relay with several bots the paths are set for the relay, the rest for the bot, and nothing restarts but the bots. `orca-relay paths` reports `features.transcriptionCli` when the command is there, and `databaseVersion`: an older program does not open a database of a newer version. On Windows, `scripts\relay-send.ps1` and `scripts\relay-history.ps1` call the same API from PowerShell.

## Configuration

`relay.toml` (see [relay.example.toml](../relay.example.toml)) and `RELAY_*` variables (see [.env.example](../.env.example)); a variable overrides the file. Secrets can also come from files (`token_file`, `RELAY_*_FILE`). The relay refuses to start on an invalid value and names it; `orca-relay config check` prints the effective settings with secrets masked. A file with `version = 2` serves [several bots](#several-bots) and takes no variables.

| Variable | Default | Meaning |
| --- | --- | --- |
| `RELAY_WEBHOOK_URL` / `RELAY_WEBHOOK_TOKEN` | (none) | Where inbound messages are POSTed, and its bearer token. Unset URL: logged and dropped. |
| `RELAY_WEBHOOK_SIGNING_KEY` | (none) | [Standard Webhooks](#signed-calls) secret (`whsec_…`, from the Orca card) that signs every call. |
| `RELAY_API_TOKEN` / `RELAY_ADMIN_TOKEN` | (none) | Bearer tokens (32+ chars) for the API and for status/pairing. Unset API token: the API refuses every call. |
| `RELAY_BOT_NAME` | `The bot` | Name used in the relay's own notices. |
| `RELAY_HOST` / `RELAY_PORT` | `127.0.0.1` / `7780` | Where the API listens. Loopback unless `RELAY_ALLOW_NON_LOOPBACK=true`. |
| `RELAY_STATE_DIR` / `RELAY_INBOX_DIR` / `RELAY_DATABASE` | `data` / `<state>/inbox` / `relay.db` | Database, received files, logs, connector sessions. |
| `RELAY_DEBOUNCE_MS` / `..._MAX_WAIT_MS` | `8000` / `30000` | Debounce quiet time and cap. |
| `RELAY_ANSWER_DEBOUNCE_MS` / `..._MAX_WAIT_MS` | `3000` / `10000` | The same for answers. |
| `RELAY_TELEGRAM_BOT_TOKEN` / `RELAY_TELEGRAM_ALLOWED_USERS` | (none) | The Telegram connector and its allowed user IDs. |
| `RELAY_TELEGRAM_ALL_LABEL` / `RELAY_TELEGRAM_API_URL` | `All recommended` / `https://api.telegram.org` | Answer-all label; a self-hosted Bot API server. |
| `RELAY_ALLOWED_NUMBERS` / `RELAY_WHATSAPP_ENABLED` | (none) / on | WhatsApp numbers allowed to talk (setting them enables WhatsApp); `false` turns it off. |
| `RELAY_WHATSAPP_CONNECTOR` / `RELAY_WA_DB` | `whatsmeow` | `whatsmeow`, `whatsapp-rust` or a command; the whatsmeow session file. |
| `RELAY_FFMPEG_BIN` / `RELAY_WHISPER_BIN` / `RELAY_WHISPER_MODEL` / `RELAY_WHISPER_LANG` | `ffmpeg` / (none) / (none) / `auto` | Transcription. |
| `RELAY_TRANSCRIPTION_ENABLED` | unset (legacy) | Set `false` to skip local transcription or `true` to enable it explicitly. |
| `RELAY_TRANSCRIPT_ECHO` | `true` | Reply to each voice note with its transcript. |
| `RELAY_PUBLIC_URL` / `RELAY_TLS_CERT` / `RELAY_TLS_KEY` | (none) | Relay on another machine: attachment URLs and built-in HTTPS. |
| `RELAY_RESTRICT_FILES` / `RELAY_SEND_DIRS` | off loopback or with `RELAY_PUBLIC_URL`: `true` / (none) | Bots send only uploads, received files and these folders. |
| `RELAY_WEBHOOK_BOT_LABEL` / `RELAY_WEBHOOK_RELAY_LABEL` | `bot` / `relay` | Sender labels written to the bot. |
| `RELAY_LOG` | `info` | Log filter. |
