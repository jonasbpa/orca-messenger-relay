// What is inside a WhatsApp message: its text, its media, its contacts. Pure functions, tested in
// test/mapping.test.js.
import { extname } from 'node:path';

/** Media bigger than this is not stored; the message arrives with an error. */
export const MAX_INBOUND_BYTES = 25 << 20;
/** Files the bot sends are capped here (anything bigger should go as a link). */
export const MAX_FILE_BYTES = 64 << 20;

export const digitsOnly = (s) => String(s ?? '').replace(/\D/g, '');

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

/** A shared contact, as the relay wants it. */
export const contactFrom = (c) => ({ name: c.displayName ?? '', phones: vcardPhones(c.vcard), ...(c.vcard ? { vcard: c.vcard } : {}) });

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
