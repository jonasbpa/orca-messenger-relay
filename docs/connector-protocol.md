# Connector protocol v1

A connector links the relay to one messaging platform. Built-in connectors (Telegram, the experimental `whatsapp-rust`) run inside the relay; external connectors are separate programs in any language that the relay starts as child processes. Both speak the same message set: the built-ins as Rust values through the `Connector` trait in `crates/relay-connector`, the external ones as JSON over stdio. This page is the contract for external connectors. The JSON Schema in [`schema/v1/`](../schema/v1/) is generated from the Rust types and is the reference when this page and the code disagree.

## Transport

- [JSON-RPC 2.0](https://www.jsonrpc.org/specification), one JSON object per line (UTF-8, `\n`), no batches.
- The relay writes to the connector's **stdin** and reads its **stdout**. stdout carries protocol messages only: any other line is a protocol error. Logs go to **stderr**; the relay copies each line into its own log, tagged with the connector ID.
- Both sides send requests and notifications. Request IDs are unique per sender (numbers or strings).
- Unknown fields are ignored on both sides. Optional fields may be left out or set to `null`.
- Binary data never crosses the pipe. Files travel as absolute paths: received media goes into the `inboxDir` the relay gives at `initialize`, files to send are paths the relay checked.
- EOF on stdin means the relay is gone: the connector exits.

## Lifecycle

1. The relay starts the command configured for the connector (`[[connector]] command = [...]`), with the environment of the relay minus its secrets (`RELAY_API_TOKEN`, `RELAY_WEBHOOK_TOKEN`, `RELAY_BRIDGE_TOKEN`, `RELAY_TELEGRAM_BOT_TOKEN`). Settings, secrets included, arrive in `initialize`.
2. Relay → `initialize` (request). The connector answers with its identity and capabilities.
3. Relay → `initialized` (notification). The connector now connects to the platform and reports `status`.
4. Messages flow (below).
5. Relay → `shutdown` (request). The connector disconnects, answers `{}` and exits within 5 seconds, or on EOF.

A connector that exits unexpectedly is restarted with backoff (1 s doubling to 60 s, reset after 5 minutes up). Sends while it is down fail with `notConnected`.

### `initialize`

```jsonc
// relay → connector
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
  "protocol":"1.3",
  "relay":{"version":"2.0.0"},
  "instance":"whatsapp",                         // connector id from the config
  "stateDir":"/abs/data/connectors/whatsapp",    // the connector's own files (session keys)
  "inboxDir":"/abs/data/inbox",                  // where received media must be written
  "botName":"The bot",                           // for the few notices a connector sends itself
  "settings":{"allowed":["15551234567"]},        // the [connector.settings] table, verbatim
  "conformance":false}}                          // true under the conformance suite (see below)

// connector → relay
{"jsonrpc":"2.0","id":1,"result":{
  "protocol":"1.3",
  "connector":{"kind":"whatsmeow","platform":"whatsapp","version":"0.1.0"},
  "capabilities":{ /* see Capabilities */ }}}
```

`protocol` is `major.minor`. The connector answers with the highest version it speaks that has the relay's major; a connector that does not speak the major answers error `-32600` with `data.kind = "invalid"` (the relay then stops it). The relay speaks major 1.

## Capabilities

Every field is optional; a missing capability means unsupported. The relay refuses requests that need an unsupported capability with `400 unsupported: <capability> on <connector>` before calling the connector, and a connector that receives one anyway answers `unsupported` (never a silent success).

```jsonc
{
  "text": {"maxChunk": 3500, "formatting": "whatsapp"},   // formatting: "whatsapp" | "plain"
  "files": {"maxBytes": 67108864, "photo": true, "document": true},
  "voiceIn": true,            // receives voice notes / audio (the relay transcribes them)
  "reply": true,              // quotes a message on send (replyTo)
  "reactions": true,
  "typing": {"mode": "oneshot"},            // "oneshot" (on/off) or "refresh" (the connector repeats it)
  "edit": {"out": true, "in": true},        // edit own messages / receive the owner's edits
  "delete": {"out": true, "in": true},      // delete own messages / receive the owner's deletes
  "stickers": {"out": true, "in": true},
  "location": {"out": true, "in": true},
  "contacts": {"out": true, "in": true},
  "questions": {"buttons": false, "polls": {"maxOptions": 10, "multi": true}, "forceReply": false},
  "pairing": ["qr", "code"],
  "readReceipts": true,
  "groups": true,             // 1.1: forwards group messages when settings.groups is on
  "strangers": true,          // 1.2: sends `stranger` instead of only dropping strangers
  "leaveGroups": true         // 1.2: implements `group.leave`
}
```

`formatting: "whatsapp"` means the platform renders `*bold* _italic_ ~strike~ \`code\``. The bot always writes that style; a connector whose platform needs something else converts it (the Telegram connector turns it into HTML).

## Connector → relay

### `inbound` (request)

An allowed message from the owner. The connector answers nothing to the platform (no read receipt, no ack, no offset advance) until the relay answers `{"accepted":true}`: the relay answers only once the message is stored durably, so a crash on either side loses nothing. Sending the same `id` twice is harmless. A relay with many requests still waiting answers `rateLimited` (with `retryAfterMs`) instead of queueing more: treat it like any refusal (do not acknowledge; send it again later, or tell the owner). A connector that stops reading its input while those answers pile up is stopped and started again.

```jsonc
{"jsonrpc":"2.0","id":7,"method":"inbound","params":{
  "id":"3EB0A1B2C3",              // platform message id, as the bot will see it
  "chat":"15551234567@s.whatsapp.net",   // platform chat id, passed back unchanged on sends
  "sender":"15551234567",         // the id the allowlist checks (phone digits, user id)
  "senderName":"Alex",
  "senderUsername":"alex",        // 1.2, optional: the sender's handle (Telegram username, no @)
  "ts":1765190400,                // epoch seconds
  "text":"see this",              // text or caption, "" when none
  "kind":"image",                 // text | image | audio | document | sticker | location | contact | unknown
  "quoted":{"id":"3EB0FFEE","text":"the earlier message","from":"bot"},   // from: owner | bot | <name>
  "media":{"path":"/abs/data/inbox/3EB0A1B2C3.jpg","mime":"image/jpeg","fileName":"x.jpg",
           "size":12345,"seconds":4,"voice":true,"error":"download failed","ref":"opaque"},
  "sticker":{"emoji":"👍","animated":false},
  "location":{"latitude":52.52,"longitude":13.405,"name":"Cafe","address":"Main St 1"},
  "contacts":[{"name":"Sam","phones":["+15550001111"],"vcard":"BEGIN:VCARD..."}],
  "edited":false,                 // true: the owner edited message `id`; text is the new text
  "deleted":false,                // true: the owner deleted message `id`
  "group":{"name":"Team"},        // 1.1, groups only: `chat` is the group, `sender` the member
  "mentioned":true}}              // 1.1, groups only: the bot was mentioned or replied to
```

Media: either `path` (already written inside `inboxDir`), or `ref` (the relay calls `media.download` while the message waits in its batch), or `error` (why it could not be stored, e.g. `file is too large`, `video is not supported`). The relay forwards only paths inside the inbox.

Only private chats with allowed senders are sent. Broadcasts, statuses, the connector's own echoes and other bots are dropped by the connector; the relay checks the allowlist again.

**Groups (1.1).** A connector that advertises `groups` and has `settings.groups` set to `mentions` or `all` sends the messages of every group it is in, whoever wrote them, with `group` and `mentioned`: the relay applies `allowedGroups` and `groupSenders`, keeps a list of the groups it saw for the owner, and answers `{"accepted":false}` for what it does not forward (not an error: tell the group nothing). `mentioned` is true when the message names the bot (an @mention, or a reply to one of the bot's messages). Media of group messages the relay cannot forward need not be downloaded: a connector may skip it for groups outside `allowedGroups`, and, with `mentions`, for messages that do not mention the bot. A connector without `groups`, or with `settings.groups` off or missing, drops group messages as before.

### `stranger` (request, 1.2)

A connector that advertises `strangers` sends it when someone writes to the bot whom it does not forward: a sender not in `settings.allowed` (in a private chat), or a group message it drops (groups off, or the bot added to a group). The relay never forwards it to the bot; it keeps the sender or the group as a request the owner allows or ignores, and an invite code can let the sender in.

```jsonc
{"jsonrpc":"2.0","id":8,"method":"stranger","params":{
  "chat":"7","sender":"7","senderName":"Ana","username":"ana",
  "preview":"hello, can I use this?",   // at most 200 characters, untrusted
  "start":"Kx2...",                     // Telegram: the payload of /start <payload>
  "group":{"name":"Team"}}}             // a group: `chat` is the group
→ {"jsonrpc":"2.0","id":8,"result":{"allowed":true,"reply":"Welcome! You can now write to Nova."}}
```

With `allowed`, the connector sends `reply` (if any) to `chat` and forwards the sender's next messages (the relay restarts the connector with the sender in `settings.allowed`). Otherwise it stays quiet, or says what it always said (Telegram: the sender's user ID). A connector account name for the owner goes in `initialize`'s `connector.account` (1.2: a Telegram `@username`, a WhatsApp number), which the relay uses to build invite links.

### `answer` (request)

The owner tapped a button or voted in a poll the bot sent (connectors with `questions`). The relay owns the question state and answers what the connector should show.

```jsonc
{"jsonrpc":"2.0","id":8,"method":"answer","params":{
  "chat":"42", "sender":"42", "senderName":"Alex",
  "messageId":"118",            // the question message
  "data":"a:0:1",               // button: the data of the tapped button
  "pollId":"5012", "optionIds":[1]}}   // poll: the vote (empty optionIds = retracted)

→ {"result":{"toast":"✅ Yes", "edit":{"text":"Deploy now?\n\n✅ Yes","buttons":[]}, "closePoll":false}}
```

The connector shows `toast` as the tap acknowledgement (Telegram `answerCallbackQuery`), applies `edit` to the question message (new text, or the same text when `text` is missing, and the remaining buttons; `[]` removes them) and stops the poll when `closePoll` is true. The relay answers `{}` for a tap or vote that changes nothing (an answer that is no longer open is answered with only a toast and an edit that removes the buttons).

### Notifications

- `status` `{state, detail?, account?}`: `starting | pairing | connected | disconnected | loggedOut | error`. With protocol 1.3, include the optional `account` on `connected` if the identity becomes available after the handshake. For WhatsApp, use international phone digits from the paired account. Omit it if WhatsApp only supplies a linked identifier (LID) and its phone number is unavailable.
- `pairing` `{kind: "qr" | "code", value, expiresAt?}`: shown by `orca-relay pair` and `GET /v1/connectors/{id}/pairing`.
- `log` `{level: "error" | "warn" | "info" | "debug", message}`.
- `audit` `{event, fields?}`: written to the relay's `audit.jsonl` (no message text ever).

## Relay → connector

All requests; the result is `{}` unless shown. `chat` is the platform chat ID from `inbound`.

| Method | Params | Result |
| --- | --- | --- |
| `send.text` | `chat, text, replyTo?, buttons? [[{text, data}]], forceReply? {placeholder?}` | `{messageId?}` |
| `send.file` | `chat, path, mime, name, caption?, replyTo?, asPhoto` | `{messageId?}` |
| `send.poll` | `chat, question, options[], multi, replyTo?` | `{messageId, pollId}` |
| `send.sticker` | `chat, path? \| fileId?, replyTo?` | `{messageId?}` |
| `send.location` | `chat, latitude, longitude, name?, address?, replyTo?` | `{messageId?}` |
| `send.contact` | `chat, name, phone, vcard?, replyTo?` | `{messageId?}` |
| `edit` | `chat, messageId, text, buttons?` | `{}` |
| `delete` | `chat, messageId` | `{}` |
| `react` | `chat, messageId, emoji` (`""` removes) | `{}` |
| `typing` | `chat, on` | `{}` |
| `media.download` | `chat, messageId, ref, mime, fileName?` | `{path}` |
| `group.leave` (1.2, capability `leaveGroups`) | `chat` | `{}`: the bot leaves the group |
| `health` | | `{connected, loggedIn, detail?}` |
| `shutdown` | | `{}` |

Text arrives already split to `maxChunk`. `buttons` and `forceReply` come only with `questions.buttons` / `questions.forceReply`.

## Errors

JSON-RPC errors; `data.kind` says what happened:

| code | `data.kind` | Relay API answer |
| --- | --- | --- |
| `-32601` | (method not found) | `400 unsupported: ...` |
| `-32602` | `invalid` | `400` |
| `-32001` | `unsupported` | `400 unsupported: ...` |
| `-32002` | `notFound` (missing file, unknown message) | `400` |
| `-32003` | `rateLimited` (`data.retryAfterMs`) | `502` |
| `-32004` | `tooLarge` | `400` |
| `-32005` | `notConnected` | `502` |
| `-32000` | `failed` (anything else) | `502` |

## Conformance mode

With `"conformance": true` in `initialize` (and `RELAY_CONFORMANCE=1` in the environment), the connector never touches the network:

- sends succeed with made-up message IDs, except a `path` that does not exist (`notFound`);
- `status` goes to `connected` right after `initialized`;
- it answers `test.simulateInbound {fixture}` by running a platform-native fixture through its own mapping code and sending the resulting `inbound`/`answer` requests (or nothing, for a fixture that must be dropped), then answers `{"emitted": n}` after the relay answered them.

Fixtures every connector implements: `text`, `quote`, `voice`, `photo`, `document`, `unsupported` (a video), `notAllowed` (sender not in `settings.allowed`; with `strangers` advertised, told to the relay as one `stranger` and not forwarded), `group` (dropped; with `groups` advertised, the suite also starts the connector with `settings.groups = "all"` and expects it forwarded with `group`), and, for each advertised capability, `sticker`, `location`, `contact`, `edit`, `delete`, `buttonTap`, `pollVote`. `groupMention` is optional: a message in the same group that mentions the bot, which the suite expects forwarded with `mentioned` when `settings.groups = "mentions"`. A connector answers `unsupported` for a fixture its platform cannot produce. Fixture media is a few placeholder bytes written into `inboxDir`.

`orca-relay conformance --allowed <sender id> -- <command> [args...]` (or `--folder <connector folder>`, which takes the command and the sender from its [manifest](connectors.md#the-manifest), or `--builtin <kind>`) runs the suite: handshake and version negotiation, capability honesty (every advertised command succeeds, every other one answers `unsupported`), schema validation of every message, the fixtures above, file rules (inbox paths, `notFound`), idempotent `inbound`, `inbound` acknowledged only after the relay's answer, `shutdown` within 5 s, exit on EOF, and no non-JSON line on stdout.

## Versioning

Minor versions add optional fields, methods and capabilities; both sides ignore what they do not know. A major version removes or changes something; the relay supports the current and the previous major.
