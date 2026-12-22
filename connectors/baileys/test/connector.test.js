// Drives the connector process over stdio, as the relay does, in conformance mode.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
let child;
let dir;
let nextId = 0;
const waiting = new Map();
const inbound = [];
const strangers = [];
let account;

function send(msg) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

function request(method, params) {
  const id = ++nextId;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    send({ id, method, params });
  });
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'baileys-conn-'));
  child = spawn(process.execPath, [main], { env: { ...process.env, RELAY_CONFORMANCE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line); // a non-JSON line fails the test
    if (msg.method === 'inbound') {
      inbound.push(msg.params);
      send({ id: msg.id, result: { accepted: true } });
    } else if (msg.method === 'stranger') {
      strangers.push(msg.params);
      send({ id: msg.id, result: { allowed: false } });
    } else if (msg.method === 'status' && msg.params.state === 'connected') {
      account = msg.params.account;
    } else if (msg.id !== undefined && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    }
  });
  const init = await request('initialize', {
    protocol: '1.0',
    instance: 'wa',
    stateDir: dir,
    inboxDir: join(dir, 'inbox'),
    settings: { allowed: ['15551234567'] },
    conformance: true,
  });
  assert.equal(init.result.connector.platform, 'whatsapp');
  send({ method: 'initialized' });
});

after(async () => {
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
});

test('fixtures map to inbound messages or are dropped', async () => {
  for (const fixture of ['text', 'quote', 'voice', 'photo', 'document', 'unsupported', 'sticker', 'location', 'contact', 'edit', 'delete']) {
    const before = inbound.length;
    const res = await request('test.simulateInbound', { fixture });
    assert.equal(res.error, undefined, fixture);
    assert.equal(inbound.length, before + 1, fixture);
  }
  for (const fixture of ['notAllowed', 'group']) {
    const res = await request('test.simulateInbound', { fixture });
    assert.equal(res.result.emitted, 0, fixture);
  }
  assert.equal(account, '15550000002');
  assert.equal(strangers[0].preview, 'let me in');
  assert.equal(strangers[1].group.name, 'Fixture group');
  const voice = inbound.find((m) => m.kind === 'audio');
  assert.equal(voice.media.voice, true);
  assert.ok(voice.media.path.startsWith(join(dir, 'inbox')));
  assert.equal((await request('test.simulateInbound', { fixture: 'pollVote' })).error.data.kind, 'unsupported');
});

test('commands succeed or fail with the right kind', async () => {
  const chat = '15551234567@s.whatsapp.net';
  const file = join(dir, 'a.pdf');
  await writeFile(file, '%PDF');
  for (const [method, params] of [
    ['send.text', { chat, text: 'hi', replyTo: 'X1' }],
    ['send.file', { chat, path: file, mime: 'application/pdf', name: 'a.pdf' }],
    ['send.location', { chat, latitude: 1, longitude: 2 }],
    ['send.contact', { chat, name: 'Sam', phone: '+15550001111' }],
    ['edit', { chat, messageId: 'M1', text: 'fixed' }],
    ['delete', { chat, messageId: 'M1' }],
    ['react', { chat, messageId: 'M1', emoji: '' }],
    ['typing', { chat, on: true }],
    ['group.leave', { chat: '120363000000000000@g.us' }],
  ]) {
    const res = await request(method, params);
    assert.equal(res.error, undefined, method);
  }
  assert.equal((await request('send.file', { chat, path: join(dir, 'missing.pdf') })).error.data.kind, 'notFound');
  assert.equal((await request('send.poll', { chat, question: 'q', options: ['a', 'b'] })).error.data.kind, 'unsupported');
  assert.equal((await request('group.leave', { chat })).error.data.kind, 'invalid');
  assert.equal((await request('no.such', {})).error.code, -32601);
  assert.equal((await request('health')).result.connected, true);
});

test('the manifest names the versions this folder really uses', async () => {
  const read = async (name) => JSON.parse(await readFile(new URL(`../${name}`, import.meta.url), 'utf8'));
  const [manifest, pkg] = [await read('orca-connector.json'), await read('package.json')];
  assert.equal(manifest.version, pkg.version);
  assert.ok(manifest.install.command.includes(pkg.packageManager.split('+')[0]), 'the pinned pnpm');
});
