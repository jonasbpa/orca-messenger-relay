# Baileys connector (example)

An example external WhatsApp connector for orca-relay in Node, on [Baileys](https://github.com/WhiskeySockets/Baileys). It speaks the same [protocol](../../docs/connector-protocol.md) and passes the same conformance suite as the Go connector; use it if you prefer Node, or as a template for a connector of your own.

After pairing, Baileys reports its phone number when available for one-tap WhatsApp invites. It reports new people and group activity to the relay for access requests. Group messages stay in WhatsApp, and the relay can leave groups the owner has yet to allow. Set `autoLeave = false` under `[connector.settings]` to opt out.

## Install

Node 24 with Corepack:

```sh
corepack pnpm install --frozen-lockfile
```

## Settings

```toml
[[connector]]
id = "whatsapp"
kind = "external"
channel = "whatsapp"
command = ["node", "connectors/baileys/src/main.js"]
[connector.settings]
allowed = ["15551234567"]       # who may talk to the bot (digits with country code)
# pairPhone = "15557654321"     # pair with a code instead of a QR code
# authDir = "baileys-auth"      # session files (default: <state dir>/connectors/<id>/baileys-auth)
```

Pair with `orca-relay pair whatsapp`.

## Capabilities

Text, replies, photos and documents (up to 64 MB), voice notes in, reactions, typing, edits and deletes both ways, stickers (`.webp` out), locations and contacts both ways, read receipts. No buttons, polls or force reply.

## Development

```sh
corepack pnpm test
orca-relay conformance --allowed 15551234567 -- node src/main.js
```

## License and terms

This connector is MIT like the rest of the repository. It depends on the `baileys` npm package, licensed MIT according to its package metadata (the upstream repository has no root LICENSE file). WhatsApp does not allow unofficial clients: use a secondary number you can afford to lose.
