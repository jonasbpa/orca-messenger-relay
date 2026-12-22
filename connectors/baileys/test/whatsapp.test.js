// What the WhatsApp side does with files, without a network.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { useMultiFileAuthState } from 'baileys';
import { WhatsApp } from '../src/whatsapp.js';

test('a logout removes the login, and nothing else in a shared folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'baileys-auth-'));
  try {
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    // Twice, so Baileys leaves its backups too.
    for (let i = 0; i < 2; i++) {
      await saveCreds();
      await state.keys.set({
        'pre-key': { 12: { a: 1 } },
        session: { '15551234567.0': { a: 1 }, '99887755_1.3': { a: 1 } },
        'identity-key': { '15551234567.0': { a: 1 } },
        'sender-key': { '15551234567-1600000000@g.us::99887755_1.3': { a: 1 } },
        'sender-key-memory': { '120363000000000000@g.us': { a: true } },
        'app-state-sync-key': { 'AAAA/+8=': { keyData: 'AAAA' } },
        'app-state-sync-version': { regular_high: { version: 1 } },
        'lid-mapping': { 15551234567: '99887755', '99887755_reverse': '15551234567' },
        'device-list': { 15551234567: ['0'] },
        tctoken: { '99887755@lid': { a: 1 }, __index: { a: 1 } },
        'message-secret': { '15551234567%40s.whatsapp.net_15551234567%40s.whatsapp.net_ABC': { a: 1 } },
      });
    }
    const others = [
      'package.json', 'my-notes.json', 'session-notes.json', 'device-list-office.json', 'creds-backup.json', 'settings.json.bak', 'pre-key-notes.txt',
    ];
    for (const name of others) await writeFile(join(dir, name), '{}');
    assert.ok((await readdir(dir)).length > 2 * others.length);
    await new WhatsApp({ settings: { authDir: dir }, stateDir: dir }).forgetLogin();
    assert.deepEqual((await readdir(dir)).sort(), others.sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
