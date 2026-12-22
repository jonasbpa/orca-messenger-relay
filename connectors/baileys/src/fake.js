// Conformance mode: a platform with no network, and platform-native fixtures for
// test.simulateInbound (docs/connector-protocol.md).
import { buildVcard } from './content.js';
import { phoneFromJid } from './mapping.js';
import { unsupported, invalid } from './protocol.js';

const BOT = '15550000002';
const STRANGER = '15559999999';
const GROUP = '120363000000000000@g.us';

export class FakePlatform {
  constructor() {
    this.next = 0;
    this.sent = [];
    this.read = [];
  }
  async start(connector) {
    connector.status('connected', 'conformance mode', BOT);
  }
  async stop() {}
  connected() {
    return true;
  }
  loggedIn() {
    return true;
  }
  async send(chat, content) {
    this.sent.push({ chat, content });
    return `FAKE${String(++this.next).padStart(4, '0')}`;
  }
  async download() {
    return Buffer.from('conformance placeholder');
  }
  async markRead(key) {
    this.read.push(key.id);
  }
  async presence() {}
  async groupName() { return 'Fixture group'; }
  async leaveGroup() {}
  async phoneOf({ key }) {
    return phoneFromJid(key.participant ?? key.remoteJid);
  }
  ownJid() {
    return `${BOT}@s.whatsapp.net`;
  }
  ownUsers() {
    return [BOT];
  }
}

/** A Baileys-shaped message for a fixture name. */
export function fixture(name, owner) {
  const chat = `${owner}@s.whatsapp.net`;
  const base = (message, over = {}) => ({
    key: { remoteJid: chat, fromMe: false, id: `FIX${name}`, ...over },
    pushName: 'Fixture Owner',
    messageTimestamp: 1765190400,
    message,
  });
  const contextInfo = {
    stanzaId: 'FIXQUOTED',
    participant: `${BOT}@s.whatsapp.net`,
    quotedMessage: { conversation: "the bot's earlier message" },
  };
  const target = { remoteJid: chat, id: 'FIXtext', fromMe: false };
  switch (name) {
    case 'text':
      return base({ conversation: 'hello from the fixture' });
    case 'quote':
      return base({ extendedTextMessage: { text: 'replying', contextInfo } });
    case 'voice':
      return base({ audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 3, ptt: true, fileLength: 23 } });
    case 'photo':
      return base({ imageMessage: { mimetype: 'image/jpeg', caption: 'a photo', fileLength: 23 } });
    case 'document':
      return base({ documentMessage: { mimetype: 'application/pdf', fileName: 'report.pdf', fileLength: 23 } });
    case 'unsupported':
      return base({ videoMessage: { mimetype: 'video/mp4' } });
    case 'notAllowed':
      return base({ conversation: 'let me in' }, { remoteJid: `${STRANGER}@s.whatsapp.net` });
    case 'group':
      return base({ conversation: 'group chatter' }, { remoteJid: GROUP, participant: chat });
    case 'groupMention':
      return base(
        { extendedTextMessage: { text: '@bot, a question', contextInfo: { mentionedJid: [`${BOT}@s.whatsapp.net`] } } },
        { remoteJid: GROUP, participant: chat },
      );
    case 'sticker':
      return base({ stickerMessage: { mimetype: 'image/webp', fileLength: 23 } });
    case 'location':
      return base({ locationMessage: { degreesLatitude: 52.52, degreesLongitude: 13.405, name: 'Fixture Cafe', address: 'Main St 1' } });
    case 'contact':
      return base({ contactMessage: { displayName: 'Sam Example', vcard: buildVcard('Sam Example', '+15550001111') } });
    case 'edit':
      return base({ editedMessage: { message: { protocolMessage: { type: 14, key: target, editedMessage: { conversation: 'edited text' } } } } });
    case 'delete':
      return base({ protocolMessage: { type: 0, key: target } });
    case 'buttonTap':
    case 'pollVote':
      throw unsupported(`${name} on baileys`);
    default:
      throw invalid(`unknown fixture ${name}`);
  }
}
