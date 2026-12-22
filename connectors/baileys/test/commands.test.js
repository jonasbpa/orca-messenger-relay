// The connector against the fake platform, in process: what would reach WhatsApp and the relay.
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Connector } from '../src/connector.js';
import { FakePlatform } from '../src/fake.js';
import { Authors } from '../src/groups.js';

const owner = '15551234567@s.whatsapp.net';
const group = '120363000000000000@g.us';
let dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'baileys-cmd-'));
});
after(() => rm(dir, { recursive: true, force: true }));

/** A connector with `settings`, whose relay answers `inbound` with `accepted`. */
async function connect(settings = {}, accepted = true) {
  const fake = new FakePlatform();
  const calls = [];
  const relay = {
    notify() {},
    call: async (method, params) => {
      calls.push({ method, params });
      if (accepted === 'offline') throw new Error('relay is gone');
      return { accepted };
    },
  };
  const c = new Connector(relay, { fake: () => fake });
  await c.handle('initialize', {
    protocol: '1.0', stateDir: dir, inboxDir: join(dir, 'inbox'), conformance: true, settings: { allowed: ['15551234567'], ...settings },
  });
  return { c, fake, calls };
}

const inGroup = (message, participant = owner) => ({ key: { remoteJid: group, id: 'THEIRS', participant }, message });

test('replies quote the owner on stickers and contacts too', async () => {
  const { c, fake } = await connect();
  const chat = owner;
  const sticker = join(dir, 's.webp');
  await writeFile(sticker, 'RIFF');
  await c.handle('send.sticker', { chat, path: sticker, replyTo: 'Q1' });
  await c.handle('send.contact', { chat, name: 'Sam', phone: '+15550001111', replyTo: 'Q2' });
  const [s, k] = fake.sent.map((x) => x.content);
  assert.equal(s.contextInfo.stanzaId, 'Q1');
  assert.equal(k.contextInfo.stanzaId, 'Q2');
  assert.equal(k.contacts.contacts[0].displayName, 'Sam');
});

test('group replies and reactions name who wrote the message', async () => {
  const { c, fake } = await connect({ groups: 'all', allowedGroups: [group] });
  await c.enqueue(inGroup({ conversation: 'hi all' }, '99887755:3@lid'));
  const reply = async (replyTo) => {
    const { messageId } = await c.handle('send.text', { chat: group, text: 'yes', replyTo });
    return { messageId, quoted: fake.sent.at(-1).content.contextInfo };
  };
  const first = await reply('THEIRS');
  assert.equal(first.quoted.participant, '99887755:3@lid');
  assert.equal((await reply(first.messageId)).quoted.participant, '15550000002@s.whatsapp.net');
  assert.equal((await reply('LONGGONE')).quoted, undefined);

  const react = async (messageId) => {
    await c.handle('react', { chat: group, messageId, emoji: '👍' });
    return fake.sent.at(-1).content.react.key;
  };
  assert.deepEqual(await react('THEIRS'), { remoteJid: group, id: 'THEIRS', fromMe: false, participant: '99887755:3@lid' });
  assert.deepEqual(await react(first.messageId), { remoteJid: group, id: first.messageId, fromMe: true });
  await assert.rejects(react('LONGGONE'), { kind: 'notFound' });
});

test('group media is downloaded only when the relay can forward it', async () => {
  const photo = (contextInfo) => ({ imageMessage: { mimetype: 'image/jpeg', contextInfo } });
  const mention = { mentionedJid: ['15550000002@s.whatsapp.net'] };
  const stored = async (settings, message, participant) => {
    const { c, calls } = await connect(settings);
    await c.enqueue(inGroup(message, participant));
    return Boolean(calls[0].params.media.path);
  };
  const on = { groups: 'mentions', allowedGroups: [group] };
  assert.equal(await stored(on, photo(mention)), true);
  assert.equal(await stored(on, photo()), false, 'not mentioned');
  assert.equal(await stored({ ...on, allowedGroups: [] }, photo(mention)), false, 'another group');
  assert.equal(await stored(on, photo(mention), '15550000077@s.whatsapp.net'), false, 'someone not allowed');
  assert.equal(await stored({ ...on, groupSenders: 'anyone' }, photo(mention), '15550000077@s.whatsapp.net'), true);
  assert.equal(await stored({ ...on, groups: 'all' }, photo()), true);
});

test('with groups off a group is a request, once in a while, and again after leaving', async () => {
  const { c, calls } = await connect();
  await c.enqueue(inGroup({ conversation: 'a' }));
  await c.enqueue(inGroup({ conversation: 'b' }));
  assert.deepEqual(calls, [{ method: 'stranger', params: { chat: group, sender: '', group: { name: 'Fixture group' } } }]);
  await c.handle('group.leave', { chat: group });
  await c.enqueue(inGroup({ conversation: 'c' }));
  assert.equal(calls.length, 2);
});

test('an offline relay is told to a person, never to a group', async () => {
  const { c, fake } = await connect({ groups: 'all', allowedGroups: [group] }, 'offline');
  await c.enqueue(inGroup({ conversation: 'hi' }));
  assert.equal(fake.sent.length, 0);
  await c.enqueue({ key: { remoteJid: owner, id: 'M' }, message: { conversation: 'hi' } });
  assert.match(fake.sent[0].content.text, /offline right now/);
});

test('only the recent authors are remembered', () => {
  const authors = new Authors(2);
  for (const id of ['1', '2', '3']) authors.remember(group, id, { jid: 'x@lid', own: false });
  assert.equal(authors.of(group, '1'), undefined);
  assert.ok(authors.of(group, '3'));
});

test('a restart does not forget who wrote what, and a new login does', async () => {
  const stateDir = await mkdtemp(join(dir, 'state-'));
  const file = join(stateDir, 'group-authors.jsonl');
  const restarted = async () => {
    const c = new Connector({ notify() {} }, { fake: () => new FakePlatform() });
    await c.handle('initialize', { protocol: '1.0', stateDir, inboxDir: dir, conformance: true });
    return c;
  };
  let c = await restarted();
  c.authors.remember(group, 'THEIRS', { jid: '99887755@lid', own: false });
  c.authors.remember(group, 'OURS', { jid: '15550000002@s.whatsapp.net', own: true });
  await appendFile(file, '{"chat":"1203'); // a crash in the middle of a line
  c = await restarted();
  assert.deepEqual(c.authors.of(group, 'THEIRS'), { jid: '99887755@lid', own: false });
  assert.deepEqual(c.authors.of(group, 'OURS'), { jid: '15550000002@s.whatsapp.net', own: true });

  for (let i = 0; i < 4050; i++) c.authors.remember(group, `N${i}`, { jid: '99887755@lid', own: false });
  assert.ok((await readFile(file, 'utf8')).split('\n').length <= 4001, 'the file stays small');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  c = await restarted();
  assert.equal(c.authors.known.size, 2000);
  assert.ok(c.authors.of(group, 'N4049'));

  c.pairing('qr', 'code');
  assert.equal((await restarted()).authors.known.size, 0);
});
