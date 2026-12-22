// From WhatsApp to the relay. Each message ends in one of three calls:
//   inbound   the bot gets it (the relay checks the owner's settings once more)
//   stranger  someone who may not talk to the bot, or a group while groups are off: the owner
//             sees a request
//   nothing   the bot's own messages, reactions, broadcasts
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { extensionFor, extractText, MAX_INBOUND_BYTES, safeName, unwrap } from './content.js';
import { mapMessage } from './mapping.js';
import { log } from './protocol.js';

/** How often the relay hears about the same group again. */
const GROUP_EVERY_MS = 10 * 60_000;

export class Inbound {
  /** @param {import('./connector.js').Connector} connector */
  constructor(connector) {
    this.c = connector;
    this.toldAt = new Map();
  }

  /** Delivers one message. Resolves with whether the relay took it. */
  async forward(wa) {
    const { platform, allowed, groups } = this.c;
    const phone = await platform.phoneOf(wa);
    const { msg, drop, download } = mapMessage(wa, { phone, allowed, ownUsers: platform.ownUsers(), groups: groups.on });
    if (drop === 'not-allowed') await this.person(wa, phone);
    if (drop === 'group') await this.group(wa.key.remoteJid);
    if (drop) return false;

    if (msg.group) {
      // An admin may delete what someone else wrote, so a delete does not tell the author.
      if (!msg.deleted) this.c.authors.remember(msg.chat, msg.id, { jid: wa.key.participant, own: false });
      const name = await platform.groupName(msg.chat);
      if (name) msg.group.name = name;
    }
    if (download && groups.wants(msg, allowed)) await this.store(wa, msg);
    return this.deliver(wa, msg);
  }

  async deliver(wa, msg) {
    try {
      const { accepted } = (await this.c.relay.call('inbound', msg)) ?? {};
      if (accepted) {
        await this.c.platform.markRead(wa.key);
        return true;
      }
      // Group chatter the owner's settings leave out is no failure.
      if (msg.group) return false;
      throw new Error('relay did not accept the message');
    } catch (err) {
      log('error', `deliver to the relay failed: ${err.message}`);
      // Tell the person, never a group.
      if (!msg.group) {
        const text = `⚠️ ${this.c.init.botName} is offline right now. Try again in a moment.`;
        await this.c.platform.send(msg.chat, { text }).catch(() => undefined);
      }
      throw err;
    }
  }

  /** Someone who may not talk to the bot. The answer says whether an invite let them in. */
  async person(wa, phone) {
    log('warn', 'ignored a message from a number that is not allowed');
    this.c.relay.notify('audit', { event: 'whatsapp-not-allowed' });
    if (!phone) return;
    const chat = wa.key.remoteJid;
    const { text } = extractText(unwrap(wa.message));
    const preview = [...text].slice(0, 200).join('');
    const answer = await this.c.relay.call('stranger', { chat, sender: phone, senderName: wa.pushName, preview });
    if (answer?.allowed && answer.reply) await this.c.platform.send(chat, { text: answer.reply });
  }

  /** A group while groups are off: only its name, now and then. */
  async group(chat) {
    const now = Date.now();
    for (const [id, at] of this.toldAt) if (now - at >= GROUP_EVERY_MS) this.toldAt.delete(id);
    if (this.toldAt.has(chat)) return;
    this.toldAt.set(chat, now);
    const name = await this.c.platform.groupName(chat);
    await this.c.relay.call('stranger', { chat, sender: '', group: name ? { name } : {} });
  }

  /** The bot left: if it is added again, the owner hears about it at once. */
  forgetGroup(chat) {
    this.toldAt.delete(chat);
  }

  /** Saves a message's media in the relay's inbox. A failure is told, the message still goes. */
  async store(wa, msg) {
    const { media } = msg;
    const { inboxDir } = this.c.init;
    try {
      const data = await this.c.platform.download(wa);
      if (data.length > MAX_INBOUND_BYTES) {
        media.error = 'file is too large';
        return;
      }
      await mkdir(inboxDir, { recursive: true, mode: 0o700 });
      const path = resolve(join(inboxDir, safeName(msg.id) + extensionFor(media.mime, media.fileName)));
      await writeFile(path, data, { mode: 0o600 });
      media.path = path;
      media.size ??= data.length;
    } catch (err) {
      log('error', `media download failed: ${err.message}`);
      media.error = 'download failed';
    }
  }
}
