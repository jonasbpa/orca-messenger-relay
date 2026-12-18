// Pure mapping between Baileys messages and the protocol's neutral types (test/mapping.test.js).
import { extname } from 'node:path';

/** Media bigger than this is not stored; the message arrives with an error. */
export const MAX_INBOUND_BYTES = 25 << 20;
/** Files the bot sends are capped here (anything bigger should go as a link). */
export const MAX_FILE_BYTES = 64 << 20;

// proto.Message.ProtocolMessage.Type values.
const REVOKE = 0;
const MESSAGE_EDIT = 14;

export const digitsOnly = (s) => String(s ?? '').replace(/\D/g, '');

/** The user part of a JID (`15551234567@s.whatsapp.net` → `15551234567`). */
export const userOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];

const server = (jid) => String(jid ?? '').split('@')[1] ?? '';

/** A phone JID can include a device suffix. A LID is not a phone number. */
export function phoneFromJid(jid) {
  const user = userOf(jid);
  return server(jid) === 's.whatsapp.net' && /^\d+$/.test(user) ? user : '';
}

/** Unwraps ephemeral, view-once, edited and document-with-caption wrappers. */
export function unwrap(message) {
  let m = message;
  for (let i = 0; i < 6 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ??
      m.viewOnceMessage?.message ??
      m.viewOnceMessageV2?.message ??
      m.viewOnceMessageV2Extension?.message ??
      m.documentWithCaptionMessage?.message ??
      m.editedMessage?.message ??
      m.deviceSentMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

/** Text or caption of a message, and its kind. */
export function extractText(m) {
  if (!m) return { text: '', kind: 'unknown' };
  if (m.conversation) return { text: m.conversation, kind: 'text' };
  if (m.extendedTextMessage) return { text: m.extendedTextMessage.text ?? '', kind: 'text' };
  if (m.imageMessage) return { text: m.imageMessage.caption ?? '', kind: 'image' };
  if (m.audioMessage) return { text: '', kind: 'audio' };
  if (m.documentMessage) return { text: m.documentMessage.caption ?? '', kind: 'document' };
  if (m.stickerMessage) return { text: '', kind: 'sticker' };
  if (m.locationMessage) return { text: m.locationMessage.comment ?? '', kind: 'location' };
  if (m.liveLocationMessage) return { text: m.liveLocationMessage.caption ?? '', kind: 'location' };
  if (m.contactMessage || m.contactsArrayMessage) return { text: '', kind: 'contact' };
  if (m.videoMessage) return { text: m.videoMessage.caption ?? '', kind: 'unknown' };
  return { text: '', kind: 'unknown' };
}

const CONTEXT_KEYS = [
  'extendedTextMessage',
  'imageMessage',
  'audioMessage',
  'documentMessage',
  'videoMessage',
  'stickerMessage',
  'locationMessage',
  'contactMessage',
];

export function quotedContext(m) {
  for (const key of CONTEXT_KEYS) {
    const ci = m?.[key]?.contextInfo;
    if (ci?.stanzaId) return ci;
  }
  return undefined;
}

/** "bot" when the quoted participant is this linked number (phone or LID), else "owner". */
export function quotedFrom(ci, ownUsers) {
  const user = userOf(ci?.participant);
  return user && ownUsers.includes(user) ? 'bot' : 'owner';
}

/** Media of a message: what to store and whether there is something to download. */
export function mediaPlan(m) {
  const size = (n) => (n === undefined || n === null ? undefined : Number(n));
  let media;
  if (m.audioMessage) {
    const a = m.audioMessage;
    media = { mime: a.mimetype, seconds: a.seconds ?? undefined, voice: Boolean(a.ptt), size: size(a.fileLength) };
  } else if (m.imageMessage) {
    media = { mime: m.imageMessage.mimetype, size: size(m.imageMessage.fileLength) };
  } else if (m.documentMessage) {
    const d = m.documentMessage;
    media = { mime: d.mimetype, fileName: d.fileName ?? undefined, size: size(d.fileLength) };
  } else if (m.stickerMessage) {
    media = { mime: m.stickerMessage.mimetype ?? 'image/webp', size: size(m.stickerMessage.fileLength) };
  } else if (m.videoMessage) {
    return { media: { mime: m.videoMessage.mimetype ?? 'video/mp4', error: 'video is not supported' }, download: false };
  } else {
    return { media: undefined, download: false };
  }
  media.mime ||= 'application/octet-stream';
  for (const k of Object.keys(media)) if (media[k] === undefined || media[k] === false) delete media[k];
  if (media.size > MAX_INBOUND_BYTES) return { media: { ...media, error: 'file is too large' }, download: false };
  return { media, download: true };
}

export function vcardPhones(vcard) {
  return String(vcard ?? '')
    .split(/\r?\n/)
    .map((line) => {
      const colon = line.indexOf(':');
      if (colon < 0) return '';
      const name = line.slice(0, colon).split(';')[0].toUpperCase();
      return name.endsWith('TEL') ? line.slice(colon + 1).trim() : '';
    })
    .filter(Boolean);
}

export function buildVcard(name, phone) {
  return `BEGIN:VCARD\nVERSION:3.0\nFN:${name}\nTEL;type=CELL;waid=${digitsOnly(phone)}:${phone}\nEND:VCARD`;
}

const contactFrom = (c) => ({ name: c.displayName ?? '', phones: vcardPhones(c.vcard), ...(c.vcard ? { vcard: c.vcard } : {}) });

/**
 * Turns a Baileys message into an inbound message, or `{ drop }` with the reason.
 * `phone` is the sender's resolved phone number.
 */
export function mapMessage(wa, { phone, allowed, ownUsers }) {
  const key = wa.key ?? {};
  const chat = key.remoteJid ?? '';
  if (key.fromMe) return { drop: 'own' };
  if (server(chat) === 'g.us') return { drop: 'group' };
  if (server(chat) === 'broadcast' || server(chat) === 'newsletter') return { drop: 'broadcast' };
  if (!phone || !allowed.has(phone)) return { drop: 'not-allowed' };

  const msg = {
    id: key.id,
    chat,
    sender: phone,
    ...(wa.pushName ? { senderName: wa.pushName } : {}),
    ts: Number(wa.messageTimestamp ?? 0),
  };
  const m = unwrap(wa.message);
  const pm = m?.protocolMessage;
  if (pm) {
    if (pm.type === MESSAGE_EDIT) {
      const { text, kind } = extractText(unwrap(pm.editedMessage));
      return { msg: { ...msg, id: pm.key?.id ?? msg.id, text, kind, edited: true }, download: false };
    }
    if (pm.type === REVOKE) {
      return { msg: { ...msg, id: pm.key?.id ?? msg.id, text: '', kind: 'text', deleted: true }, download: false };
    }
    return { drop: 'empty' };
  }
  if (!m || m.reactionMessage || m.pollUpdateMessage) return { drop: 'empty' };

  const { text, kind } = extractText(m);
  Object.assign(msg, { text, kind });
  if (wa.message?.editedMessage) msg.edited = true;
  const ci = quotedContext(m);
  if (ci) {
    const quoted = extractText(unwrap(ci.quotedMessage)).text;
    msg.quoted = { id: ci.stanzaId, ...(quoted ? { text: quoted } : {}), from: quotedFrom(ci, ownUsers) };
  }
  if (m.locationMessage || m.liveLocationMessage) {
    const l = m.locationMessage ?? m.liveLocationMessage;
    msg.location = {
      latitude: Number(l.degreesLatitude ?? 0),
      longitude: Number(l.degreesLongitude ?? 0),
      ...(l.name ? { name: l.name } : {}),
      ...(l.address ? { address: l.address } : {}),
    };
  }
  if (m.contactMessage) msg.contacts = [contactFrom(m.contactMessage)];
  if (m.contactsArrayMessage) msg.contacts = (m.contactsArrayMessage.contacts ?? []).map(contactFrom);
  if (m.stickerMessage) msg.sticker = { ...(m.stickerMessage.isAnimated ? { animated: true } : {}) };
  const { media, download } = mediaPlan(m);
  if (media) msg.media = media;
  return { msg, download };
}

const EXT_BY_MIME = {
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};

export function extensionFor(mime, fileName) {
  const ext = extname(fileName ?? '');
  if (ext && ext.length <= 8) return ext.toLowerCase();
  return EXT_BY_MIME[String(mime ?? '').split(';')[0].trim()] ?? '.bin';
}

export function safeName(id) {
  const name = String(id ?? '').replace(/[^A-Za-z0-9]/g, '');
  return name || `media-${Date.now()}`;
}

/** Reply context quoting the owner's message `replyTo` (in a direct chat the chat is the sender). */
export function quoting(chat, replyTo) {
  if (!replyTo) return undefined;
  return { stanzaId: replyTo, participant: chat, quotedMessage: { conversation: '' } };
}

/** Key of a message in a direct chat: fromMe for the bot's own messages, else the owner's. */
export const messageKey = (chat, id, fromMe) => ({ remoteJid: chat, id, fromMe });
