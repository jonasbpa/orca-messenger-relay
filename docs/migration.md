# Moving from the first (TypeScript) relay

The Rust relay keeps the Orca-facing contract: the same webhook body (schema 1), the same `/internal/*` API and token, the same `RELAY_*` variables, and the same button data, so questions sent before the move can still be answered after it. A setup can be moved in a few seconds of downtime; Telegram keeps updates on its side meanwhile, so nothing is lost.

## What changed

| Before | Now |
| --- | --- |
| `node dist/main.js` plus the Go `wa-bridge` on port 7781 | One `orca-relay` binary; WhatsApp connectors run as its children over stdio |
| `RELAY_BRIDGE_URL`, `RELAY_BRIDGE_TOKEN`, `RELAY_BRIDGE_ADDR`, `RELAY_BRIDGE_INBOUND_URL` | Not used (logged and ignored) |
| WhatsApp on unless `RELAY_WHATSAPP_ENABLED=false` | WhatsApp on when `RELAY_ALLOWED_NUMBERS` is set (and `RELAY_WHATSAPP_ENABLED` is not `false`) |
| Inbox default `data/inbox` | `<state dir>/inbox` (the same unless `RELAY_STATE_DIR` was changed; set `RELAY_INBOX_DIR` to keep the old place) |
| `scripts/relay-send.ps1`, `relay-history.ps1` | Still work; `orca-relay send` / `history` do the same on every OS |
| `scripts/start-relay.ps1` with the Node relay | Starts `orca-relay`; `orca-relay service install` is the simpler autostart |
| The relay had no health endpoint | `GET /healthz` and `GET /v1/status` |

The database is migrated in place on first start (to the current schema version), so the previous relay's `data/relay.db` opens directly when the new relay uses the same state folder. Before migrating, the relay keeps a copy of the old database next to it (`relay.db.v1.bak`), and the tables the previous relay reads for buttons and polls are kept.

## The same machine, same folder

1. Stop the old relay cleanly (Ctrl+C in its terminal): it flushes open batches; messages still waiting stay in its database. If something starts it at logon (a Task Scheduler task, a systemd unit, a script in the startup folder), disable that too: `orca-relay service install` registers its own task ("Orca Messenger Relay") and does not replace one with another name, and two relays polling the same Telegram token steal each other's updates.
2. Put `orca-relay` (and `whatsmeow-connector` for WhatsApp) in the repository folder or on `PATH`.
3. Start `orca-relay run` in that folder: it reads the same `.env` and `data/`. Messages left waiting are replayed.

For WhatsApp, keep `RELAY_WA_DB=data/whatsapp.db` in `.env` (the previous `.env.example` set it): the whatsmeow connector then reuses the linked session instead of asking to pair again.

## A setup with its own folder or variable prefix

`orca-relay import` copies another relay's state into a new folder and writes a `relay.toml` from its `.env`. It reads the old database read-only, refuses to run while something answers on the old relay's port, and never prints secrets.

```sh
orca-relay import --from-dir <old data folder> --env <old .env> --to <new state folder>
orca-relay --config <new state folder>/relay.toml doctor
orca-relay --config <new state folder>/relay.toml run
```

- The database file is found by itself (`relay.db`, or the only other `*.db` there; `--db` names it).
- A `.env` whose variables use another prefix than `RELAY_` (for example `<PREFIX>_API_TOKEN`) is detected; `--env-prefix` names it.
- Older names are read too: `<PREFIX>_ORCA_WEBHOOK_URL`, `<PREFIX>_ORCA_WEBHOOK_TOKEN` and `<PREFIX>_RELAY_TOKEN` become the webhook URL, webhook token and API token (the current names win when both are set).
- History rows whose sender labels differ from `bot` / `relay` are mapped to them; `--keep-labels` keeps writing the old labels to the bot (`webhook.bot_label`, `relay_label`) until its instructions are updated.
- Copied: history, questions and polls, the Telegram offset, and messages still waiting.

Cut over with the same port and API token, so the bot's existing scripts keep working.

## Rolling back

Stop the new relay, then pick one:

- **Start the old relay on the same database.** It ignores the new tables. The new relay keeps the old relay's Telegram question and poll tables in step (answers given, polls closed, buttons and polls sent since the upgrade), so the old relay answers taps and votes with the current state. Write the new relay's Telegram offset back first, so already forwarded messages are not sent again:

  ```sh
  orca-relay export-offset --to <data folder>/relay.db
  ```

- **Go back to the exact state before the upgrade**: replace `relay.db` with `relay.db.v1.bak` (messages received since the upgrade are then only in the new relay's history), and run `export-offset` against it.

After an `import`, the old folder was only read: start the old relay there, after `orca-relay export-offset --to <old data folder>/<old database>.db`.

Keep the old folder and the backup until you are satisfied.
