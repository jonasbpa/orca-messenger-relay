import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  buildVcard,
  digitsOnly,
  extensionFor,
  extractText,
  mapMessage,
  MAX_FILE_BYTES,
  MAX_INBOUND_BYTES,
  messageKey,
  quoting,
  safeName,
  unwrap,
} from './mapping.js';
import { codes, invalid, log, notConnected, notFound, RpcError, tooLarge, unsupported } from './rpc.js';

export const VERSION = '0.3.0'; // x-release-please-version
const PROTOCOL = '1.3';

export const capabilities = () => ({
  text: { maxChunk: 3500, formatting: 'whatsapp' },
  files: { maxBytes: MAX_FILE_BYTES, photo: true, document: true },
  voiceIn: true,
  reply: true,
  reactions: true,
  typing: { mode: 'oneshot' },
  edit: { out: true, in: true },
  delete: { out: true, in: true },
  stickers: { out: true, in: true },
  location: { out: true, in: true },
  contacts: { out: true, in: true },
  pairing: ['qr', 'code'],
  readReceipts: true,
  strangers: true,
  leaveGroups: true,
});

/** settings.allowed: a list or a comma-separated string of phone numbers. */
export function allowedFrom(settings) {
  const raw = settings?.allowed;
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  return new Set(list.map(digitsOnly).filter(Boolean));
}

/**
 * The connector: serves the relay's requests and forwards WhatsApp messages to it. The platform
 * (real Baileys socket or the conformance fake) is created at initialize.
 */
export class Connector {
  /**
   * @param {import('./rpc.js').Peer} relay
   * @param {{ real: (init: any) => any, fake: () => any }} platforms
   */
  constructor(relay, platforms) {
    this.relay = relay;
    this.platforms = platforms;
    this.platform = undefined;
    this.init = undefined;
    this.allowed = new Set();
    this.groupsTold = new Map();
    /** Messages are forwarded one at a time, in arrival order. */
    this.queue = Promise.resolve();
  }

  async handle(method, params) {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'initialized':
        void this.start();
        return {};
      case 'health':
        return { connected: Boolean(this.platform?.connected()), loggedIn: Boolean(this.platform?.loggedIn()) };
      case 'shutdown':
        await this.platform?.stop();
        return {};
    }
    if (!this.platform) throw invalid('initialize first');
    if (method === 'test.simulateInbound') return this.simulate(params.fixture);
    const commands = ['send.text', 'send.file', 'send.sticker', 'send.location', 'send.contact', 'edit', 'delete', 'react', 'typing'];
    if (method === 'send.poll') throw unsupported('polls on baileys');
    if (method === 'media.download') throw unsupported('media.download (media arrives with its path)');
    if (method === 'group.leave') {
      const chat = String(params.chat ?? '');
      if (!/^[^@\s]+@g\.us$/.test(chat)) throw invalid('invalid group chat');
      if (!this.platform.connected()) throw notConnected();
      await this.platform.leaveGroup(chat);
      this.groupsTold.delete(chat);
      return {};
    }
    if (!commands.includes(method)) throw new RpcError(codes.methodNotFound, undefined, `method not found: ${method}`);
    const chat = String(params.chat ?? '');
    if (!/^[^@\s]+@[^@\s]+$/.test(chat)) throw invalid('invalid chat');
    if (!this.platform.connected()) throw notConnected();
    return this.command(method, chat, params);
  }

  initialize(params) {
    const major = String(params.protocol ?? '').split('.')[0];
    if (major !== '1') {
      throw new RpcError(codes.invalidRequest, 'invalid', `unsupported protocol ${params.protocol} (this connector speaks 1.x)`);
    }
    if (!params.stateDir || !params.inboxDir) throw invalid('stateDir and inboxDir are required');
    this.init = { ...params, botName: params.botName || 'The bot', settings: params.settings ?? {} };
    this.allowed = allowedFrom(this.init.settings);
    const conformance = params.conformance === true || process.env.RELAY_CONFORMANCE === '1';
    this.init.conformance = conformance;
    this.platform = conformance ? this.platforms.fake() : this.platforms.real(this.init);
    return {
      protocol: PROTOCOL,
      connector: { kind: 'baileys', platform: 'whatsapp', version: VERSION },
      capabilities: capabilities(),
    };
  }

  async start() {
    if (!this.platform) return;
    if (!this.allowed.size) log('warn', 'settings.allowed is empty: every message is dropped');
    this.status('starting');
    try {
      await this.platform.start(this);
    } catch (err) {
      this.status('error', err.message);
      log('error', `start: ${err.message}`);
    }
  }

  status(state, detail, account) {
    this.relay.notify('status', { state, ...(detail ? { detail } : {}), ...(account ? { account } : {}) });
  }

  /** Called by the platform for each received message. */
  enqueue(wa) {
    this.queue = this.queue.then(() => this.forward(wa)).catch((err) => log('error', `forward: ${err.message}`));
    return this.queue;
  }

  /** Maps, downloads and delivers one message. Resolves with whether the relay was called. */
  async forward(wa) {
    const phone = await this.platform.phoneOf(wa);
    const mapped = mapMessage(wa, { phone, allowed: this.allowed, ownUsers: this.platform.ownUsers() });
    if (mapped.drop) {
      if (mapped.drop === 'not-allowed') {
        log('warn', 'ignored a message from a number that is not allowed');
        this.relay.notify('audit', { event: 'whatsapp-not-allowed' });
        if (phone) {
          const { text } = extractText(unwrap(wa.message));
          const chat = wa.key.remoteJid;
          const res = await this.relay.call('stranger', {
            chat, sender: phone, senderName: wa.pushName, preview: [...text].slice(0, 200).join(''),
          });
          if (res?.allowed && res.reply) await this.platform.send(chat, { text: res.reply });
        }
      } else if (mapped.drop === 'group') {
        const chat = wa.key.remoteJid;
        const now = Date.now();
        if (now >= (this.groupsTold.get(chat) ?? 0)) {
          for (const [id, until] of this.groupsTold) {
            if (until <= now) this.groupsTold.delete(id);
          }
          this.groupsTold.set(chat, now + 600_000);
          const name = await this.platform.groupName(chat);
          await this.relay.call('stranger', { chat, sender: '', group: name ? { name } : {} });
        }
      }
      return false;
    }
    const { msg } = mapped;
    if (mapped.download) await this.store(wa, msg);
    try {
      const res = await this.relay.call('inbound', msg);
      if (!res?.accepted) throw new Error('relay did not accept the message');
      await this.platform.markRead(wa.key);
    } catch (err) {
      log('error', `deliver to the relay failed: ${err.message}`);
      await this.platform
        .send(msg.chat, { text: `⚠️ ${this.init.botName} is offline right now. Try again in a moment.` })
        .catch(() => undefined);
      throw err;
    }
    return true;
  }

  async store(wa, msg) {
    const media = msg.media;
    try {
      const data = await this.platform.download(wa);
      if (data.length > MAX_INBOUND_BYTES) {
        media.error = 'file is too large';
        return;
      }
      await mkdir(this.init.inboxDir, { recursive: true, mode: 0o700 });
      const path = resolve(join(this.init.inboxDir, safeName(msg.id) + extensionFor(media.mime, media.fileName)));
      await writeFile(path, data, { mode: 0o600 });
      media.path = path;
      media.size ??= data.length;
    } catch (err) {
      log('error', `media download failed: ${err.message}`);
      media.error = 'download failed';
    }
  }

  async command(method, chat, p) {
    const sent = async (content) => ({ messageId: await this.platform.send(chat, content) });
    const context = quoting(chat, p.replyTo);
    switch (method) {
      case 'send.text':
        if (p.buttons) throw unsupported('buttons on baileys');
        if (p.forceReply) throw unsupported('forceReply on baileys');
        if (!String(p.text ?? '').trim()) throw invalid('text is required');
        return sent({ text: p.text, ...(context ? { contextInfo: context } : {}) });
      case 'send.file': {
        const data = await readSendable(p.path);
        const caption = p.caption?.trim() ? { caption: p.caption } : {};
        const ctx = context ? { contextInfo: context } : {};
        return sent(
          p.asPhoto
            ? { image: data, mimetype: p.mime, ...caption, ...ctx }
            : { document: data, mimetype: p.mime || 'application/octet-stream', fileName: p.name || basename(p.path), ...caption, ...ctx },
        );
      }
      case 'send.sticker':
        if (!p.path) throw invalid('a sticker needs a .webp path on WhatsApp (fileId is Telegram only)');
        return sent({ sticker: await readSendable(p.path), ...(context ? { contextInfo: context } : {}) });
      case 'send.location':
        if (typeof p.latitude !== 'number' || typeof p.longitude !== 'number') throw invalid('latitude and longitude are required');
        return sent({
          location: {
            degreesLatitude: p.latitude,
            degreesLongitude: p.longitude,
            ...(p.name ? { name: p.name } : {}),
            ...(p.address ? { address: p.address } : {}),
            ...(context ? { contextInfo: context } : {}),
          },
        });
      case 'send.contact':
        if (!p.name || !p.phone) throw invalid('name and phone are required');
        return sent({ contacts: { displayName: p.name, contacts: [{ displayName: p.name, vcard: p.vcard || buildVcard(p.name, p.phone) }] }, ...(context ? { contextInfo: context } : {}) });
      case 'edit':
        if (Array.isArray(p.buttons) ? p.buttons.length : p.buttons) throw unsupported('buttons on baileys');
        if (!p.messageId || !String(p.text ?? '').trim()) throw invalid('messageId and text are required');
        await this.platform.send(chat, { text: p.text, edit: messageKey(chat, p.messageId, true) });
        return {};
      case 'delete':
        if (!p.messageId) throw invalid('messageId is required');
        await this.platform.send(chat, { delete: messageKey(chat, p.messageId, true) });
        return {};
      case 'react':
        if (!p.messageId || typeof p.emoji !== 'string') throw invalid('messageId and emoji are required');
        await this.platform.send(chat, { react: { text: p.emoji, key: messageKey(chat, p.messageId, false) } });
        return {};
      case 'typing':
        await this.platform.presence(chat, Boolean(p.on)).catch(() => undefined);
        return {};
    }
    throw new RpcError(codes.methodNotFound, undefined, `method not found: ${method}`);
  }

  async simulate(name) {
    if (!this.init.conformance) throw unsupported('test.simulateInbound outside conformance mode');
    const { fixture } = await import('./fake.js');
    const wa = fixture(name, [...this.allowed][0] ?? '15550000001');
    return { emitted: (await this.forward(wa)) ? 1 : 0 };
  }
}

/** Loads a file the bot sends: absolute, a regular file, up to 64 MB. */
async function readSendable(path) {
  if (!path || !isAbsolute(path)) throw invalid('path must be absolute');
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw notFound(`file not found: ${path}`);
  if (info.size > MAX_FILE_BYTES) throw tooLarge('file must be up to 64 MB');
  return readFile(path);
}
