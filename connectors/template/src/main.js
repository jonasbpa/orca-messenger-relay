// Entry point: the relay starts this program and talks to it over stdin and stdout.
import { Connector } from './connector.js';
import { FakeHangar } from './fake.js';
import { Hangar } from './hangar.js';
import { Peer } from './protocol.js';

const relay = new Peer(process.stdout);
const connector = new Connector(relay, {
  real: (init) => new Hangar(init),
  fake: () => new FakeHangar(),
});

await relay.serve(process.stdin, (method, params) => connector.handle(method, params));
// The relay closed stdin: it stopped, or it is gone. Never outlive it.
await connector.stop();
process.exit(0);
