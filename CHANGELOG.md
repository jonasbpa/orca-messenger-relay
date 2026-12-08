# Changelog

All notable changes to this project are documented here. From the next release on, entries are written by [Release Please](https://github.com/googleapis/release-please) from the [Conventional Commits](https://www.conventionalcommits.org/) on `main`.

## 0.1.0

### Features

- First release: a TypeScript (NestJS) relay between Telegram / WhatsApp (through the Go `wa-bridge` on whatsmeow) and an Orca bot's webhook, with allowlists, per-chat debounce, quoted messages, Telegram questions (inline buttons, polls, force reply), local voice transcription with ffmpeg + whisper.cpp, durable buffers, the loopback `/internal/*` API and the Windows scripts around it.
