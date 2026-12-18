// The real platform: a Baileys socket linked as a secondary device.
import { join } from 'node:path';
import makeWASocket, { DisconnectReason, downloadMediaMessage, useMultiFileAuthState } from 'baileys';
import { digitsOnly, phoneFromJid, userOf } from './mapping.js';
import { log } from './rpc.js';

/** Baileys wants a pino-like logger; route everything worth reading to stderr. */
function stderrLogger(level = 'warn') {
  const order = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5 };
  const logger = { level };
  for (const name of Object.keys(order)) {
    logger[name] = (obj, msg) => {
      if (order[name] < order[level]) return;
      const text = typeof obj === 'string' ? obj : (msg ?? '');
      process.stderr.write(`${name.toUpperCase()} [baileys] ${text}\n`);
    };
  }
  logger.child = () => logger;
  return logger;
}

export class WhatsApp {
  constructor(init) {
    this.authDir = init.settings.authDir || join(init.stateDir, 'baileys-auth');
    this.pairPhone = digitsOnly(init.settings.pairPhone);
    this.sock = undefined;
    this.open = false;
    this.stopped = false;
    this.logger = stderrLogger();
  }

  async start(connector) {
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const sock = makeWASocket({ auth: state, logger: this.logger, markOnlineOnConnect: false });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async (update) => {
      if (update.qr && !this.pairPhone) {
        connector.status('pairing');
        connector.relay.notify('pairing', { kind: 'qr', value: update.qr });
        log('info', 'scan the QR code from `orca-relay pair` in WhatsApp > Linked devices');
      }
      if (update.connection === 'open') {
        this.open = true;
        const user = sock.user;
        let account = phoneFromJid(user?.id) || phoneFromJid(user?.phoneNumber);
        const lid = user?.lid || (user?.id?.endsWith('@lid') ? user.id : null);
        if (!account && lid) {
          const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lid).catch(() => null);
          account = phoneFromJid(pn);
        }
        if (this.sock === sock && this.open) connector.status('connected', undefined, account);
      }
      if (update.connection === 'close') {
        this.open = false;
        const code = update.lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          connector.status('loggedOut', 'logged out by WhatsApp; delete the auth folder and pair again');
        } else if (!this.stopped) {
          connector.status('disconnected');
          setTimeout(() => void this.start(connector).catch((err) => log('error', err.message)), 3_000);
        }
      }
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const wa of messages) void connector.enqueue(wa);
    });
    if (this.pairPhone && !state.creds.registered) {
      connector.status('pairing');
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(this.pairPhone);
          connector.relay.notify('pairing', { kind: 'code', value: code });
          log('info', 'pairing code ready: run `orca-relay pair <connector>` to see it');
        } catch (err) {
          connector.status('error', `pair code: ${err.message}`);
        }
      }, 2_000);
    }
  }

  async stop() {
    this.stopped = true;
    this.sock?.end(undefined);
  }

  connected() {
    return this.open;
  }

  loggedIn() {
    return Boolean(this.sock?.authState?.creds?.registered);
  }

  async send(chat, content) {
    const sent = await this.sock.sendMessage(chat, content);
    return sent?.key?.id;
  }

  async download(wa) {
    return downloadMediaMessage(wa, 'buffer', {}, { logger: this.logger, reuploadRequest: this.sock.updateMediaMessage });
  }

  async markRead(key) {
    await this.sock.readMessages([key]).catch(() => undefined);
  }

  async presence(chat, on) {
    await this.sock.sendPresenceUpdate(on ? 'composing' : 'paused', chat);
  }

  async groupName(chat) {
    const group = await this.sock.groupMetadata(chat).catch(() => null);
    return group?.subject;
  }

  async leaveGroup(chat) {
    await this.sock.groupLeave(chat);
  }

  /** The sender's phone number, following LID addressing. */
  async phoneOf(wa) {
    const key = wa.key ?? {};
    for (const jid of [key.remoteJidAlt, key.remoteJid]) {
      if (jid?.endsWith('@s.whatsapp.net')) return userOf(jid);
    }
    if (key.remoteJid?.endsWith('@lid')) {
      const pn = await this.sock.signalRepository?.lidMapping?.getPNForLID(key.remoteJid).catch(() => null);
      if (pn) return userOf(pn);
    }
    return '';
  }

  ownUsers() {
    const user = this.sock?.user;
    return [userOf(user?.id), userOf(user?.lid)].filter(Boolean);
  }
}
