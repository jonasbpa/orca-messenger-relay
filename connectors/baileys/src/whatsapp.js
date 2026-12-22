// The WhatsApp side: a Baileys socket linked as a secondary device. This is the file to replace
// for another messenger; fake.js shows the methods the rest of the connector needs.
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import makeWASocket, { DisconnectReason, downloadMediaMessage, useMultiFileAuthState } from 'baileys';
import { digitsOnly } from './content.js';
import { isGroup, phoneFromJid, userOf } from './mapping.js';
import { log } from './protocol.js';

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

/** The names useMultiFileAuthState gives its files: the login itself, then one file per key. */
const LOGIN_FILE = new RegExp(
  `^(creds|${[
    'pre-key-\\d+',
    '(session|identity-key)-\\d+(_\\d+)?\\.\\d+',
    'sender-key-(memory-)?.+@.+',
    'app-state-sync-key-.+',
    'app-state-sync-version-[a-z_]+',
    '(lid-mapping|device-list)-\\d+(_reverse)?',
    'tctoken-(.+@.+|__index)',
    'message-secret-.+',
  ].join('|')})\\.json(\\.bak|\\.tmp)?$`,
);

export class WhatsApp {
  constructor(init) {
    // `stateDir` is this connector's own folder; the login lives there and nowhere else.
    this.authDir = init.settings.authDir || join(init.stateDir, 'baileys-auth');
    this.pairPhone = digitsOnly(init.settings.pairPhone);
    this.sock = undefined;
    this.open = false;
    this.stopped = false;
    this.groupNames = new Map();
    this.logger = stderrLogger();
  }

  /** @param {import('./connector.js').Connector} connector */
  async start(connector) {
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    if (this.stopped) return;
    const sock = makeWASocket({ auth: state, logger: this.logger, markOnlineOnConnect: false });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      // `append` is history; only `notify` is new.
      if (type === 'notify') for (const wa of messages) void connector.enqueue(wa);
    });
    sock.ev.on('groups.update', (groups) => {
      for (const { id, subject } of groups) if (id && subject) this.groupNames.set(id, subject);
    });
    sock.ev.on('connection.update', ({ qr, connection, lastDisconnect }) => {
      if (this.sock !== sock) return;
      if (qr && !this.pairPhone) {
        connector.pairing('qr', qr);
        log('info', 'scan the QR code from `orca-relay pair` in WhatsApp > Linked devices');
      }
      if (connection === 'open') void this.opened(connector, sock);
      if (connection === 'close') void this.closed(connector, lastDisconnect?.error?.output?.statusCode);
    });
    if (this.pairPhone && !state.creds.account) setTimeout(() => void this.askForCode(connector, sock), 2_000);
  }

  async askForCode(connector, sock) {
    if (this.stopped || this.sock !== sock) return;
    try {
      connector.pairing('code', await sock.requestPairingCode(this.pairPhone));
      log('info', 'pairing code ready: run `orca-relay pair <connector>` to see it');
    } catch (err) {
      connector.status('error', `pair code: ${err.message}`);
    }
  }

  async opened(connector, sock) {
    this.open = true;
    const { id, lid, phoneNumber } = sock.user ?? {};
    const account = phoneFromJid(id) || phoneFromJid(phoneNumber) || (await this.phoneOfLid(lid || id));
    if (this.sock === sock && this.open) connector.status('connected', undefined, account);
  }

  async closed(connector, code) {
    this.open = false;
    if (this.stopped) return;
    if (code === DisconnectReason.loggedOut) {
      // The saved login is worth nothing now, and keeping it would block the next one.
      await this.forgetLogin();
      connector.authors.forget();
      connector.status('loggedOut', 'logged out by WhatsApp; turn the channel off and on to link it again');
      return;
    }
    connector.status('disconnected');
    setTimeout(() => void this.start(connector).catch((err) => log('error', err.message)), 3_000);
  }

  /** Removes the files of the login. `authDir` may be a folder the owner shares with other things. */
  async forgetLogin() {
    const files = await readdir(this.authDir).catch(() => []);
    for (const name of files.filter((f) => LOGIN_FILE.test(f))) {
      await rm(join(this.authDir, name), { force: true }).catch(() => undefined);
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
    return Boolean(this.sock?.authState?.creds?.account);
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

  /** A group's name, asked once per group; WhatsApp tells when it changes. */
  async groupName(chat) {
    if (!this.groupNames.has(chat)) {
      const group = await this.sock.groupMetadata(chat).catch(() => undefined);
      if (group?.subject) this.groupNames.set(chat, group.subject);
    }
    return this.groupNames.get(chat);
  }

  async leaveGroup(chat) {
    await this.sock.groupLeave(chat);
    this.groupNames.delete(chat);
  }

  /** The sender's phone number: told next to the LID, or looked up, or ''. */
  async phoneOf({ key }) {
    const [jid, alt] = isGroup(key.remoteJid) ? [key.participant, key.participantAlt] : [key.remoteJid, key.remoteJidAlt];
    return phoneFromJid(jid) || phoneFromJid(alt) || this.phoneOfLid(jid);
  }

  async phoneOfLid(jid) {
    if (!jid?.endsWith('@lid')) return '';
    return phoneFromJid(await this.sock.signalRepository?.lidMapping?.getPNForLID(jid).catch(() => ''));
  }

  /** The bot's own number and LID: a mention may use either. */
  ownUsers() {
    const { id, lid, phoneNumber } = this.sock?.user ?? {};
    return [id, lid, phoneNumber].map(userOf).filter(Boolean);
  }

  /** The bot's JID as others see it. */
  ownJid() {
    const { id, lid } = this.sock?.user ?? {};
    const [, server] = String(lid || id).split('@');
    return `${userOf(lid || id)}@${server}`;
  }
}
