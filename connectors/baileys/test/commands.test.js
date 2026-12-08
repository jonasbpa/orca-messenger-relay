// Commands against the fake platform, in process, checking what would reach WhatsApp.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Connector } from '../src/connector.js';
import { FakePlatform } from '../src/fake.js';

test('replies quote the owner on stickers and contacts too', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'baileys-cmd-'));
  const fake = new FakePlatform();
  const relay = { notify() {}, call: async () => ({ accepted: true }) };
  const c = new Connector(relay, { real: () => fake, fake: () => fake });
  await c.handle('initialize', { protocol: '1.0', stateDir: dir, inboxDir: join(dir, 'inbox'), conformance: true });
  const chat = '15551234567@s.whatsapp.net';
  const sticker = join(dir, 's.webp');
  await writeFile(sticker, 'RIFF');
  await c.handle('send.sticker', { chat, path: sticker, replyTo: 'Q1' });
  await c.handle('send.contact', { chat, name: 'Sam', phone: '+15550001111', replyTo: 'Q2' });
  const [s, k] = fake.sent.map((x) => x.content);
  assert.equal(s.contextInfo.stanzaId, 'Q1');
  assert.equal(k.contextInfo.stanzaId, 'Q2');
  assert.equal(k.contacts.contacts[0].displayName, 'Sam');
});
