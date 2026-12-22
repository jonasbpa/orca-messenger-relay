// From the bot to WhatsApp: one function per command of the protocol. Each gets the platform's
// `send(chat, content)`, where `content` is what Baileys' sendMessage takes.
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { buildVcard, MAX_FILE_BYTES } from './content.js';
import { isGroup } from './mapping.js';
import { invalid, log, notFound, tooLarge, unsupported } from './protocol.js';

/** Commands that send something new; they answer with its message ID. */
const sends = {
  'send.text': ({ text, buttons, forceReply }) => {
    if (buttons) throw unsupported('buttons on baileys');
    if (forceReply) throw unsupported('forceReply on baileys');
    if (!text?.trim()) throw invalid('text is required');
    return { text };
  },
  'send.file': async ({ path, mime, name, asPhoto, caption }) => {
    const data = await readSendable(path);
    const about = caption?.trim() ? { caption } : {};
    if (asPhoto) return { image: data, mimetype: mime, ...about };
    return { document: data, mimetype: mime || 'application/octet-stream', fileName: name || basename(path), ...about };
  },
  'send.sticker': async ({ path }) => {
    if (!path) throw invalid('a sticker needs a .webp path on WhatsApp (fileId is Telegram only)');
    return { sticker: await readSendable(path) };
  },
  'send.location': ({ latitude, longitude, name, address }) => {
    if (typeof latitude !== 'number' || typeof longitude !== 'number') throw invalid('latitude and longitude are required');
    return {
      location: { degreesLatitude: latitude, degreesLongitude: longitude, ...(name && { name }), ...(address && { address }) },
    };
  },
  'send.contact': ({ name, phone, vcard }) => {
    if (!name || !phone) throw invalid('name and phone are required');
    return { contacts: { displayName: name, contacts: [{ displayName: name, vcard: vcard || buildVcard(name, phone) }] } };
  },
};

/** Commands about an earlier message, or about the chat. They answer nothing. */
const others = {
  edit: ({ platform }, { chat, messageId, text, buttons }) => {
    if (Array.isArray(buttons) ? buttons.length : buttons) throw unsupported('buttons on baileys');
    if (!messageId || !text?.trim()) throw invalid('messageId and text are required');
    return platform.send(chat, { text, edit: ownKey(chat, messageId) });
  },
  delete: ({ platform }, { chat, messageId }) => {
    if (!messageId) throw invalid('messageId is required');
    return platform.send(chat, { delete: ownKey(chat, messageId) });
  },
  react: (c, { chat, messageId, emoji }) => {
    if (!messageId || typeof emoji !== 'string') throw invalid('messageId and emoji are required');
    const key = { remoteJid: chat, id: messageId, fromMe: false };
    if (isGroup(chat)) {
      const author = c.authors.of(chat, messageId);
      if (!author) throw notFound('the message to react to is not a recent one of this group');
      if (author.own) key.fromMe = true;
      else key.participant = author.jid;
    }
    return c.platform.send(chat, { react: { text: emoji, key } });
  },
  // Only a hint for the other side: nothing to report when it does not get through.
  typing: ({ platform }, { chat, on }) => platform.presence(chat, Boolean(on)).catch(() => undefined),
  'group.leave': async (c, { chat }) => {
    if (!isGroup(chat)) throw invalid('invalid group chat');
    await c.platform.leaveGroup(chat);
    c.inbound.forgetGroup(chat);
  },
};

export const isCommand = (method) => Object.hasOwn(sends, method) || Object.hasOwn(others, method);

/** @param {import('./connector.js').Connector} c */
export async function run(c, method, params) {
  if (Object.hasOwn(others, method)) {
    await others[method](c, params);
    return {};
  }
  const { chat, replyTo } = params;
  const content = await sends[method](params);
  const contextInfo = replyTo && quoting(c.authors, chat, replyTo);
  const messageId = await c.platform.send(chat, { ...content, ...(contextInfo && { contextInfo }) });
  if (isGroup(chat)) c.authors.remember(chat, messageId, { jid: c.platform.ownJid(), own: true });
  return { messageId };
}

/**
 * Makes a message a reply. In a direct chat the author is the chat itself. A group message whose
 * author is no longer known goes out without the quote, rather than under someone else's name.
 */
function quoting(authors, chat, replyTo) {
  const participant = isGroup(chat) ? authors.of(chat, replyTo)?.jid : chat;
  if (!participant) {
    log('warn', 'a reply in a group went out without its quote: the quoted message is too old');
    return undefined;
  }
  return { stanzaId: replyTo, participant, quotedMessage: { conversation: '' } };
}

/** The bot can edit and delete only what it sent itself. */
const ownKey = (chat, id) => ({ remoteJid: chat, id, fromMe: true });

/** Loads a file the bot sends: absolute, a regular file, up to 64 MB. */
async function readSendable(path) {
  if (!path || !isAbsolute(path)) throw invalid('path must be absolute');
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw notFound(`file not found: ${path}`);
  if (info.size > MAX_FILE_BYTES) throw tooLarge('file must be up to 64 MB');
  return readFile(path);
}
