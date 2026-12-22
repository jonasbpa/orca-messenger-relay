# Baileys connector (example)

Links a WhatsApp number to the relay with [Baileys](https://github.com/WhiskeySockets/Baileys), in Node. It is the example to read before you write a connector of your own: a real messenger, group chats included, in small files. To start from less, copy [`connectors/template`](../template). The guide is [docs/connectors.md](../../docs/connectors.md).

## Use it

In the relay's Orca panel, open **Custom**, choose this folder and follow the steps: the panel installs the dependencies, checks the connector and shows the QR code. It needs Node 24 or newer. These steps and group chats are available from 0.4.0.

By hand:

```sh
npx --yes pnpm@12.16.1 install --frozen-lockfile --prod
```

```toml
[[connector]]
id = "baileys"
kind = "external"
channel = "whatsapp"
command = ["node", "connectors/baileys/src/main.js"]
[connector.settings]
allowed = ["15551234567"]       # who may talk to the bot (digits with country code)
# groups = "mentions"           # off (default), mentions or all
# allowedGroups = ["120363000000000000@g.us"]
# pairPhone = "15557654321"     # the bot's number: link with a code instead of a QR code
# authDir = "baileys-auth"      # the login (default: <state dir>/connectors/<id>/baileys-auth)
```

`orca-relay pair baileys` shows the QR code or the code.

## What it can do

| | |
| --- | --- |
| Both ways | Text, replies, photos, documents, stickers (`.webp` out), locations, contacts, edits, deletes |
| In | Voice notes |
| Out | Reactions, typing, read receipts |
| Groups | Every message or only mentions and replies, allowed groups and senders, new groups as requests, leaving groups |
| Not supported | Buttons, polls, force reply, incoming video |

In a group, WhatsApp wants the author of the message a reply or reaction is about. The connector keeps those of the last 2000 group messages in its state folder (`group-authors.jsonl`: IDs only, never the text): a reply to an older one goes out without the quote, and a reaction to it fails with `notFound`.

## How it is built

| File | What is in it |
| --- | --- |
| [`orca-connector.json`](orca-connector.json) | What the panel shows and runs: name, icon, command, install, login steps, settings |
| [`src/main.js`](src/main.js) | Entry point |
| [`src/protocol.js`](src/protocol.js) | JSON-RPC over stdin and stdout; nothing about WhatsApp |
| [`src/connector.js`](src/connector.js) | The relay's requests: handshake, capabilities, status, login. **Start here** |
| [`src/inbound.js`](src/inbound.js) | From WhatsApp to the bot |
| [`src/commands.js`](src/commands.js) | From the bot to WhatsApp |
| [`src/groups.js`](src/groups.js) | Group settings, and who wrote which group message |
| [`src/mapping.js`](src/mapping.js), [`src/content.js`](src/content.js) | A WhatsApp message as the relay's neutral one |
| [`src/whatsapp.js`](src/whatsapp.js) | The Baileys socket: the only file that touches the network |
| [`src/fake.js`](src/fake.js) | The same methods without a network, for tests and the conformance suite |

```sh
node --test test/*.test.js
orca-relay conformance --folder connectors/baileys
```

## License and terms

This connector is MIT like the rest of the repository. It depends on the `baileys` npm package, licensed MIT according to its package metadata (the upstream repository has no root LICENSE file). WhatsApp does not allow unofficial clients: use a secondary number you can afford to lose.
