#!/usr/bin/env node
// Example external connector for orca-relay: links a secondary WhatsApp number through Baileys.
// The relay starts it and talks JSON-RPC 2.0 over stdio (docs/connector-protocol.md).
import { Connector, VERSION } from './connector.js';
import { FakePlatform } from './fake.js';
import { Peer } from './rpc.js';

if (process.argv.includes('--version')) {
  process.stdout.write(`orca-relay-connector-baileys ${VERSION}\n`);
  process.exit(0);
}

const relay = new Peer(process.stdout);
const connector = new Connector(relay, {
  // Loaded lazily so conformance runs never touch the network stack.
  real: (init) => new (lazy.WhatsApp ?? missing())(init),
  fake: () => new FakePlatform(),
});
const lazy = {};
function missing() {
  throw new Error('internal: WhatsApp platform not loaded');
}
if (process.env.RELAY_CONFORMANCE !== '1') {
  ({ WhatsApp: lazy.WhatsApp } = await import('./whatsapp.js'));
}

await relay.serve(process.stdin, (method, params) => connector.handle(method, params));
// EOF on stdin: the relay is gone (or asked us to shut down).
await connector.platform?.stop();
process.exit(0);
