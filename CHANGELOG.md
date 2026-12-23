# Changelog

All notable changes to this project are documented here. From 0.2.0 on, entries are written by [Release Please](https://github.com/googleapis/release-please) from the [Conventional Commits](https://www.conventionalcommits.org/) on `main`.

## [0.4.1](https://github.com/jonasbpa/orca-messenger-relay/compare/v0.4.0...v0.4.1) (2026-12-23)


### Bug Fixes

* **plugin:** make removing a relay recoverable, also when its bot was deleted ([#29](https://github.com/jonasbpa/orca-messenger-relay/issues/29)) ([5279b37](https://github.com/jonasbpa/orca-messenger-relay/commit/5279b375b806c806050aab8955a852a5eb033395))

## [0.4.0](https://github.com/jonasbpa/orca-messenger-relay/compare/v0.3.0...v0.4.0) (2026-12-22)


### Features

* add connectors of your own from the panel, with Baileys as the example ([#21](https://github.com/jonasbpa/orca-messenger-relay/issues/21)) ([8b51d2c](https://github.com/jonasbpa/orca-messenger-relay/commit/8b51d2c67b837c284a352525fbafa4159d62b90d))


### Documentation

* update the README and guides, lead with the Orca plugin and remove the migration guide ([#24](https://github.com/jonasbpa/orca-messenger-relay/issues/24)) ([834b0be](https://github.com/jonasbpa/orca-messenger-relay/commit/834b0be5c6eaefe60541d57e28760af2242050f1))

## [0.3.0](https://github.com/jonasbpa/orca-messenger-relay/compare/v0.2.1...v0.3.0) (2026-12-22)


### Features

* Orca plugin that sets up, runs and configures each bot's relay ([#16](https://github.com/jonasbpa/orca-messenger-relay/issues/16)) ([c6f6c94](https://github.com/jonasbpa/orca-messenger-relay/commit/c6f6c94ac60e3c673631c8e3203eaccf5f32d85a))
* **plugin:** add the catalog listing's description, icon and pictures ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))
* **plugin:** limit new relays to an outbox folder for the files a bot sends ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))
* **plugin:** show what installing orca-relay changes, and let it be undone ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))


### Bug Fixes

* **plugin:** read relay events with any line ending and a size limit ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))
* **plugin:** say when a release is not ready or does not start on this computer ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))
* **plugin:** warn that the WhatsApp connection is unofficial, and use our own channel badges ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))
* **webhook:** start one automation run per webhook call ([#23](https://github.com/jonasbpa/orca-messenger-relay/issues/23)) ([a85065f](https://github.com/jonasbpa/orca-messenger-relay/commit/a85065ffd70904351b49418ff4c398cf039f2894))
* **whatsapp:** name the author when replying or reacting in a group ([#22](https://github.com/jonasbpa/orca-messenger-relay/issues/22)) ([ec1bb03](https://github.com/jonasbpa/orca-messenger-relay/commit/ec1bb03a56cbce782a9e6516f3fc3654a29babaf))


### Documentation

* **plugin:** explain access, storage, network use and removal to users ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))


### Dependencies

* update baileys to 7.2.1, rustls to 0.23.49, serde to 1.0.230 and tokio to 1.54.2 ([9de7b30](https://github.com/jonasbpa/orca-messenger-relay/commit/9de7b30eb2480e2778c3f883fd21f490c839a113))

## [0.2.1](https://github.com/jonasbpa/orca-messenger-relay/compare/v0.2.0...v0.2.1) (2026-12-09)


### Bug Fixes

* **release:** make the Linux archives start on Ubuntu 22.04 and Debian 12 ([#12](https://github.com/jonasbpa/orca-messenger-relay/issues/12)) ([e4ca101](https://github.com/jonasbpa/orca-messenger-relay/commit/e4ca1019582652cec0e5a11e9f8cc553866ce4e6))


### Documentation

* align the README, community files and repo config with the Rust release ([#10](https://github.com/jonasbpa/orca-messenger-relay/issues/10)) ([82631f2](https://github.com/jonasbpa/orca-messenger-relay/commit/82631f27b2539a7a7eed0d9481be6a536a298aad))

## [0.2.0](https://github.com/jonasbpa/orca-messenger-relay/releases/tag/v0.2.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* the relay is a single Rust binary instead of `node dist/main.js` plus the Go bridge on port 7781. RELAY_BRIDGE_URL, RELAY_BRIDGE_TOKEN, RELAY_BRIDGE_ADDR and RELAY_BRIDGE_INBOUND_URL are no longer used (WhatsApp connectors run as children of the relay), and WhatsApp is enabled by setting RELAY_ALLOWED_NUMBERS.

### Features

* **api:** add POST /v1/shutdown to stop the relay like Ctrl+C ([34893c3](https://github.com/jonasbpa/orca-messenger-relay/commit/34893c3829ea44320263d17d3b142e7bd5080610))
* **cli:** add the orca-relay binary ([e6b0c21](https://github.com/jonasbpa/orca-messenger-relay/commit/e6b0c212f2eab7b7e426b03a0bd8056a0c61fae9))
* **connectors:** add example Baileys connector for WhatsApp ([ab502db](https://github.com/jonasbpa/orca-messenger-relay/commit/ab502db6a17841f23d736aec1e8bc95945f020c3))
* **connectors:** turn wa-bridge into an external whatsmeow connector ([23be5d5](https://github.com/jonasbpa/orca-messenger-relay/commit/23be5d50533fdaaa7f1447e82e99f1247ad9a147))
* **core:** port webhook payloads, debounce, questions and requests to Rust ([2f54f8d](https://github.com/jonasbpa/orca-messenger-relay/commit/2f54f8d78c1b0cc6d02591c2a408923a04d03bba))
* **protocol:** check in the generated JSON Schema of protocol v1 ([4598952](https://github.com/jonasbpa/orca-messenger-relay/commit/4598952f3afc8a1972f6eefe346b21e2a41b63ab))
* **server:** add the relay runtime, bot API and connector host ([a082c3e](https://github.com/jonasbpa/orca-messenger-relay/commit/a082c3e516e9da1a6d16ed84595d275b6c9eccca))
* **server:** sign webhook calls with a Standard Webhooks secret ([e0b9e72](https://github.com/jonasbpa/orca-messenger-relay/commit/e0b9e72a74cd8b7596fd08334b1011d48e45902b))
* **service:** add service start, stop and restart ([e0d3882](https://github.com/jonasbpa/orca-messenger-relay/commit/e0d3882ac1ecf9c143f4144adc42c79c417d8673))
* **store:** add the SQLite store with the TypeScript relay's baseline schema ([2570d41](https://github.com/jonasbpa/orca-messenger-relay/commit/2570d41fcfc96142ab77861f0974598d31842553))
* **telegram:** add the built-in Telegram connector ([5d45d0b](https://github.com/jonasbpa/orca-messenger-relay/commit/5d45d0bbc82102a73e0e912318b9ad710daec8e0))
* **whatsapp:** add the built-in whatsapp-rust connector (experimental) ([5d756be](https://github.com/jonasbpa/orca-messenger-relay/commit/5d756be3470cd389215546f28858c5ead67071b4))


### Bug Fixes

* **api:** keep exactly the uploaded files that went out, whatever the answer ([746682d](https://github.com/jonasbpa/orca-messenger-relay/commit/746682d22c47b87c210bc2f27508f062e3709583))
* **api:** keep sent uploads that the history points at, and stream upload parts ([d6d5201](https://github.com/jonasbpa/orca-messenger-relay/commit/d6d5201e9f0e02c5c2064e2bbbe209d3655ebb56))
* **baileys:** quote the owner's message on sticker and contact replies ([656db71](https://github.com/jonasbpa/orca-messenger-relay/commit/656db7159c873e8db69746aeac73842bb8d86610))
* carry attachment URLs into quotes and upload stickers for remote relays ([9c33f0f](https://github.com/jonasbpa/orca-messenger-relay/commit/9c33f0fda4f86ab9ba7a2dec2375fb1f835871f4))
* **cli:** send the API token only to the relay's file route on fetch ([16c39b4](https://github.com/jonasbpa/orca-messenger-relay/commit/16c39b4f34be08add607a53b8d15977a6455989d))
* **config:** keep the signing key out of parse errors, debug output and tool children ([1f33c5f](https://github.com/jonasbpa/orca-messenger-relay/commit/1f33c5f4cf6c3c2381088d5658288881f947b9cb))
* **config:** never slice a TOML error position inside a character ([c0b4007](https://github.com/jonasbpa/orca-messenger-relay/commit/c0b400748ae8474db4e363a348d91d56a60ebe30))
* **config:** refuse connector ids that differ only in case ([d98118b](https://github.com/jonasbpa/orca-messenger-relay/commit/d98118ba13eafcc777165129e4ae63fafa7589a7))
* **config:** resolve paths against the config's folder, respect enabled = false, unique ids ([67c773a](https://github.com/jonasbpa/orca-messenger-relay/commit/67c773ae315f6adb0855c9463b71b24465e45392))
* **conformance:** a connector that had to be killed did not stop cleanly ([8cf2e1e](https://github.com/jonasbpa/orca-messenger-relay/commit/8cf2e1ec601139f1a54bac6738da2a8779ddfb1b))
* **connectors:** refuse forceReply on WhatsApp instead of ignoring it ([b30b6cb](https://github.com/jonasbpa/orca-messenger-relay/commit/b30b6cbe3530c462bdd8ea2d32b707a2158a1745))
* **import,service:** import older settings and stop the Windows service relay on restart ([e7765c6](https://github.com/jonasbpa/orca-messenger-relay/commit/e7765c639b8c7e4ccc5cb6d9ad9999694727cfbc))
* **import:** never overwrite the source database, and publish only a finished import ([6444690](https://github.com/jonasbpa/orca-messenger-relay/commit/64446909e2bf6d3a7f324d943fa7c542cf5e5ee9))
* **import:** never take over a folder or link at a database sidecar path ([a512c2b](https://github.com/jonasbpa/orca-messenger-relay/commit/a512c2b73a3774ceba2693e0173953f2096dfcf2))
* **import:** read the older webhook and API token variable names ([690ea62](https://github.com/jonasbpa/orca-messenger-relay/commit/690ea620f54cc43199c1dc5e0e221c46a0b5a424))
* **import:** stage under fresh names and roll back a failed publication ([99f28c2](https://github.com/jonasbpa/orca-messenger-relay/commit/99f28c24ed7cbed9bc8efd7c6d14e006b8b6e6df))
* **import:** write a plain absolute state folder on Windows ([a01a176](https://github.com/jonasbpa/orca-messenger-relay/commit/a01a17690d99e3386e52bef756378496e876f425))
* keep secrets out of connector logs and child environments, bound the stdio pipe ([c8fd4ef](https://github.com/jonasbpa/orca-messenger-relay/commit/c8fd4ef8e02e0604d73ca0c69c7a4d3b333310fc))
* **release:** keep locked builds working after Release Please bumps the version ([2756268](https://github.com/jonasbpa/orca-messenger-relay/commit/2756268a821ca24f372d41e6145f3ff4f5d8a9aa))
* **rpc:** close a connector pipe without waiting for a stuck write ([9dd7b33](https://github.com/jonasbpa/orca-messenger-relay/commit/9dd7b33204ab648312df904d81bea41b14bb8bb9))
* **server:** bound refusals to a connector that does not read, and bound waiting writers ([1f3e665](https://github.com/jonasbpa/orca-messenger-relay/commit/1f3e6654b6c4605da1340d0dca8d2245694c034d))
* **server:** bound TLS handshakes in progress and keep health off proxied requests ([8f03219](https://github.com/jonasbpa/orca-messenger-relay/commit/8f0321922fa5411935cf687f3ea0b525dc217ee6))
* **server:** derive the webhook id from the batch's messages ([0cac34a](https://github.com/jonasbpa/orca-messenger-relay/commit/0cac34a019221ee78973db62eebf320995156524))
* **server:** do not echo a replayed voice note twice ([75c3583](https://github.com/jonasbpa/orca-messenger-relay/commit/75c3583617e3922dbe27d61deddcbccf69762751))
* **server:** do not follow redirects from the webhook ([072fb36](https://github.com/jonasbpa/orca-messenger-relay/commit/072fb36dfb1108985c9a8b6cb520b3e4ed7ba98c))
* **server:** do not re-buffer a message the relay already took, and tell edits apart ([16a53fc](https://github.com/jonasbpa/orca-messenger-relay/commit/16a53fcdb8bf57226f336a7973667fd0a4fb7a23))
* **server:** end external connector supervisors on shutdown and bound pipe writes ([aff27da](https://github.com/jonasbpa/orca-messenger-relay/commit/aff27daa7d93727f5c80440337a428bea1d62663))
* **server:** give answers the configured sender labels too ([32d4ae8](https://github.com/jonasbpa/orca-messenger-relay/commit/32d4ae8442b25ecd40f9e2d65c8c21b1f8903fe2))
* **server:** keep remote file access inside the inbox, uploads and allowed folders ([e51591b](https://github.com/jonasbpa/orca-messenger-relay/commit/e51591b28cbbc3bf24faa02f3dbb331e501201e5))
* **server:** refuse multi-choice polls a connector cannot do, and TLS without the feature early ([2a3ba03](https://github.com/jonasbpa/orca-messenger-relay/commit/2a3ba03e3cdf8689c3c76b93b387e372f412ed42))
* **server:** replace an overloaded connector instead of closing it again and again ([ea1eefd](https://github.com/jonasbpa/orca-messenger-relay/commit/ea1eefda80c1ba7f3c2e6111b29bc148e7b349b5))
* **server:** replay left-over messages before handling new ones ([fd509fc](https://github.com/jonasbpa/orca-messenger-relay/commit/fd509fcbf58afb45f09234f8c4a0ccaeb9724c9f))
* **server:** restrict sent files behind a proxy or tunnel, and send the checked path ([e806e94](https://github.com/jonasbpa/orca-messenger-relay/commit/e806e948d1e3ddd2ffc99eb3514a0906f6c4cd4f))
* **server:** run TLS handshakes concurrently and keep /healthz local ([d75d24a](https://github.com/jonasbpa/orca-messenger-relay/commit/d75d24ae1f4034fd9223b5869341c925284face5))
* **server:** scope webhook ids to the installation, and document their limits ([a84c65b](https://github.com/jonasbpa/orca-messenger-relay/commit/a84c65b6eeb7a75722a17ca3954d209d80e16041))
* **server:** supervise external connectors from their first start, with fresh capabilities ([1859a6f](https://github.com/jonasbpa/orca-messenger-relay/commit/1859a6fe689ad3af5fcad272f927acadd7098345))
* **service:** give the installed service the same environment and paths as the foreground ([8ca6130](https://github.com/jonasbpa/orca-messenger-relay/commit/8ca61308829a33ae3a489f72709001ee2f0b3fac))
* **service:** keep .. in the service's config and env file paths ([8fe1154](https://github.com/jonasbpa/orca-messenger-relay/commit/8fe11540fbbd786deba5ec773cc14689437eb63b))
* **service:** pass the foreground's config spelling and env file choice ([e37fe2b](https://github.com/jonasbpa/orca-messenger-relay/commit/e37fe2b2efb8d47678b6b598c6868c42d37e91b3))
* **store:** keep rollback to the previous relay possible after the in-place upgrade ([d7eb4ff](https://github.com/jonasbpa/orca-messenger-relay/commit/d7eb4ffa7bba0858f5ef4ea4a17727a5518b3d23))
* **store:** keep the previous relay's question and poll tables in step ([f4c395f](https://github.com/jonasbpa/orca-messenger-relay/commit/f4c395f16d1072e03de4385298f2f6a21d834068))
* **store:** merge a re-keyed buffer row keeping the higher attempt count ([dd65204](https://github.com/jonasbpa/orca-messenger-relay/commit/dd652047835bee68d0ea17debffacec683c4015b))
* **store:** move buffered rows to the current key before replaying them ([9165d0a](https://github.com/jonasbpa/orca-messenger-relay/commit/9165d0a1da0ca27621e61a50e373ae46141f6deb))
* **store:** restore missing legacy question tables and write both tables together ([d8bd827](https://github.com/jonasbpa/orca-messenger-relay/commit/d8bd827896c50978b73aaa85f750db164abf435b))
* **store:** sync legacy rows and rebuild Telegram poll lookups on upgrade ([30b3377](https://github.com/jonasbpa/orca-messenger-relay/commit/30b33778dc37f556c933bf7c57caa21f7be20987))
* **whatsmeow:** do not panic when stopped before a handshake, and make conformance see it ([7c4d845](https://github.com/jonasbpa/orca-messenger-relay/commit/7c4d84523b73098a18d57d9474a9fac2b585273b))


### Documentation

* add the Orca setup guide for Windows, Linux and macOS ([d3b0668](https://github.com/jonasbpa/orca-messenger-relay/commit/d3b0668f7938bd0004e4f00744bc437af286c467))
* **migration:** disable the previous relay's own autostart before switching ([7b1eb3f](https://github.com/jonasbpa/orca-messenger-relay/commit/7b1eb3f2813cc35cbadc030ebe39b4878eb98894))
* **protocol:** allow buttons-only question edits ([8df29ae](https://github.com/jonasbpa/orca-messenger-relay/commit/8df29ae47c74516b70f5d504d25b7f0c3e0be530))
* **protocol:** say the relay stops a connector that refuses the protocol major ([3861516](https://github.com/jonasbpa/orca-messenger-relay/commit/38615167d77ac5fcdc691a5b9c092af52097f364))
* **reference:** dedupe edits by revision, cloned state folders, and /healthz through a forward ([c54e799](https://github.com/jonasbpa/orca-messenger-relay/commit/c54e79980b0f00eff648965539f670fa405c8925))
* rewrite the README and add the reference, connector, migration and release guides ([9b68c3f](https://github.com/jonasbpa/orca-messenger-relay/commit/9b68c3fb7fa52000afa9bf25cecb49be22c97d72))
* **setup:** say how /healthz behaves behind a proxy or an SSH forward ([f5a4fd8](https://github.com/jonasbpa/orca-messenger-relay/commit/f5a4fd849b0781c679335176dfa1a885f01ac85b))
* specify connector protocol v1 (JSON-RPC 2.0 over stdio) ([95db346](https://github.com/jonasbpa/orca-messenger-relay/commit/95db346434f1d806c34e6da5f654d128774425cb))
* update the agent notes for the Rust workspace ([d6834fb](https://github.com/jonasbpa/orca-messenger-relay/commit/d6834fb721633268141c1bfce009b6d5d5f11779))


### Refactoring

* replace the TypeScript relay with the Rust one ([9da44ff](https://github.com/jonasbpa/orca-messenger-relay/commit/9da44ff006184dfb4cf5ec495ba8a81c149b54e0))

## 0.1.0

### Features

- First release: a TypeScript (NestJS) relay between Telegram / WhatsApp (through the Go `wa-bridge` on whatsmeow) and an Orca bot's webhook, with allowlists, per-chat debounce, quoted messages, Telegram questions (inline buttons, polls, force reply), local voice transcription with ffmpeg + whisper.cpp, durable buffers, the loopback `/internal/*` API and the Windows scripts around it.
