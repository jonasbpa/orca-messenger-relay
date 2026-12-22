#!/usr/bin/env node
// Entry point. The relay starts this program and talks to it in JSON-RPC over stdin and stdout.
import { Connector, VERSION } from './connector.js';
import { FakePlatform } from './fake.js';
import { Peer } from './protocol.js';

if (process.argv.includes('--version')) {
  process.stdout.write(`orca-relay-connector-baileys ${VERSION}\n`);
  process.exit(0);
}

// Conformance runs without the network, so without Baileys too.
const { WhatsApp } = process.env.RELAY_CONFORMANCE === '1' ? {} : await import('./whatsapp.js');

const relay = new Peer(process.stdout);
const connector = new Connector(relay, {
  real: (init) => new WhatsApp(init),
  fake: () => new FakePlatform(),
});

await relay.serve(process.stdin, (method, params) => connector.handle(method, params));
// The relay closed stdin: it stopped, or it is gone. Never outlive it.
await connector.platform?.stop();
process.exit(0);
