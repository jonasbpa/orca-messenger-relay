// The platform side: the part to replace with your own. Paper Planes is a folder:
//   to-bot/<pilot>--<anything>.txt    a message for the bot
//   from-bot/<pilot>--<number>.txt    what the bot answered
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from './protocol.js';

const EVERY_MS = 500;

export class Hangar {
  constructor({ settings, stateDir }) {
    this.passphrase = settings.passphrase ?? '';
    this.signed = settings.paper === 'signed';
    // `stateDir` is this connector's own folder: keep sessions and caches there.
    const root = settings.folder || join(stateDir, 'hangar');
    this.incoming = join(root, 'to-bot');
    this.outgoing = join(root, 'from-bot');
    this.open = false;
  }

  /** Connects, hands every message to `landed`, and returns the account's name. */
  async start(landed) {
    if (this.passphrase.length < 4) throw new Error('The passphrase needs 4 characters or more.');
    await mkdir(this.incoming, { recursive: true });
    await mkdir(this.outgoing, { recursive: true });
    this.open = true;
    this.watching = this.watch(landed);
    return 'hangar';
  }

  async watch(landed) {
    while (this.open) {
      for (const name of (await readdir(this.incoming).catch(() => [])).sort()) {
        const [, sender] = /^([^-].*?)--.*\.txt$/.exec(name) ?? [];
        if (!sender || !this.open) continue;
        const path = join(this.incoming, name);
        try {
          const { mtimeMs } = await stat(path);
          await landed({ id: name, sender, text: await readFile(path, 'utf8'), ts: Math.floor(mtimeMs / 1000) });
          // The relay has it: acknowledge it, here by removing the file.
          await rm(path);
        } catch (err) {
          // Still there, so it is tried again.
          log('warn', `a plane has to wait: ${err.message}`);
          break;
        }
      }
      await new Promise((done) => { this.wake = done; this.timer = setTimeout(done, EVERY_MS); });
    }
  }

  connected() {
    return this.open;
  }

  async send(pilot, text) {
    if (!/^[\w .@+-]{1,64}$/.test(pilot)) throw new Error('that pilot has no landing strip');
    const id = `${pilot}--${Date.now()}-${this.count = (this.count ?? 0) + 1}.txt`;
    const path = join(this.outgoing, id);
    await writeFile(`${path}.part`, this.signed ? `${text}\n\n(signed by the bot)` : text);
    await rename(`${path}.part`, path);
    return id;
  }

  async stop() {
    this.open = false;
    clearTimeout(this.timer);
    this.wake?.();
    await this.watching;
  }
}
