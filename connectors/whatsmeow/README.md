# whatsmeow connector

The recommended WhatsApp connector for orca-relay: a secondary number linked as a device through [whatsmeow](https://github.com/tulir/whatsmeow). The relay starts it as a child process and talks JSON-RPC over stdio ([protocol](../../docs/connector-protocol.md)); it opens no port.

## Build

```sh
CGO_ENABLED=0 go build -o whatsmeow-connector .
```

Release archives include it next to `orca-relay`. Put it there or on `PATH`.

## Settings

```toml
[[connector]]
id = "whatsapp"
kind = "external"
channel = "whatsapp"
command = ["whatsmeow-connector"]
[connector.settings]
allowed = ["15551234567"]       # who may talk to the bot (digits with country code)
# pairPhone = "15557654321"     # pair with a code instead of a QR code
# db = "whatsapp.db"            # session file (default: <state dir>/connectors/<id>/whatsapp.db)
# groups = "mentions"           # off (default), mentions or all: see docs/reference.md (Groups)
# allowedGroups = ["120363000000000000@g.us"]
```

The old `RELAY_ALLOWED_NUMBERS` and `RELAY_WA_DB` variables configure it too. Pair with `orca-relay pair whatsapp` (QR code, or the code when `pairPhone` is set).

## Capabilities

Text (WhatsApp formatting), replies, photos and documents (up to 64 MB), voice notes in, reactions, typing, edits and deletes both ways, stickers (`.webp` out), locations and contacts both ways, read receipts. No buttons, polls or force reply: the relay refuses those for WhatsApp with `unsupported`.

## Development

```sh
go vet ./... && go test ./...
orca-relay conformance --allowed 15551234567 -- ./whatsmeow-connector
```

## License and terms

This connector is MIT like the rest of the repository; whatsmeow is [MPL-2.0](https://github.com/tulir/whatsmeow/blob/main/LICENSE) (unmodified, used as a library). WhatsApp does not allow unofficial clients: use a secondary number you can afford to lose.
