import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Connector } from '../src/connector.js';
import { FakeHangar } from '../src/fake.js';
import { Hangar } from '../src/hangar.js';

/** Plays the relay: records what it is told and answers what it is asked. */
class FakeRelay {
  notified = [];
  asked = [];
  accept = true;
  notify(method, params) {
    this.notified.push({ method, ...params });
  }
  async call(method, params) {
    this.asked.push({ method, ...params });
    return method === 'inbound' ? { accepted: this.accept } : { allowed: false };
  }
}

const start = (relay, over = {}) => {
  const c = new Connector(relay, { real: (init) => new Hangar(init), fake: () => new FakeHangar() });
  c.initialize({ protocol: '1.3', conformance: true, settings: { allowed: ['amelia'] }, ...over });
  return c;
};

const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail('it did not happen in time');
};

test('forwards an allowed pilot and tells the relay about a stranger', async () => {
  const relay = new FakeRelay();
  const c = start(relay);
  assert.deepEqual(await c.handle('test.simulateInbound', { fixture: 'text' }), { emitted: 1 });
  assert.equal(relay.asked[0].sender, 'amelia');
  assert.deepEqual(await c.handle('test.simulateInbound', { fixture: 'notAllowed' }), { emitted: 0 });
  assert.equal(relay.asked[1].method, 'stranger');
});

test('refuses what the platform cannot do instead of pretending', async () => {
  const c = start(new FakeRelay());
  await assert.rejects(c.handle('send.file', {}), { kind: 'unsupported' });
  await assert.rejects(c.handle('nonsense', {}), { code: -32601 });
  assert.throws(() => start(new FakeRelay(), { protocol: '9.0' }), { kind: 'invalid' });
});

test('a plane stays in the folder until the relay has it, and answers land in from-bot', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'planes-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const relay = new FakeRelay();
  relay.accept = false;
  const c = start(relay, { conformance: false, stateDir: folder, settings: { allowed: ['amelia'], folder, passphrase: 'open sesame', paper: 'signed' } });
  await c.connect();
  t.after(() => c.stop());
  assert.equal(relay.notified.at(-1).state, 'connected');
  await writeFile(join(folder, 'to-bot', 'amelia--1.txt'), 'hello');
  await until(() => relay.asked.length > 0);
  assert.equal((await readdir(join(folder, 'to-bot'))).length, 1);
  relay.accept = true;
  await until(async () => (await readdir(join(folder, 'to-bot'))).length === 0);
  const { messageId } = await c.handle('send.text', { chat: 'amelia', text: 'hi' });
  assert.match(await readFile(join(folder, 'from-bot', messageId), 'utf8'), /^hi\n\n\(signed/);
  await assert.rejects(c.handle('send.text', { chat: '../out', text: 'hi' }));
});

test('a login that fails says why', async () => {
  const relay = new FakeRelay();
  const c = start(relay, { conformance: false, stateDir: '.', settings: { passphrase: 'no' } });
  await c.connect();
  assert.equal(relay.notified.at(-1).state, 'error');
  assert.match(relay.notified.at(-1).detail, /passphrase/);
});
