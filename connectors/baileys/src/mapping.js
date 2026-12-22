// Turns a Baileys message into the protocol's neutral `inbound` message. Pure, so it is easy to
// test (test/mapping.test.js); what the relay gets to hear of it is inbound.js.
import { contactFrom, extractText, mediaPlan, unwrap } from './content.js';

// proto.Message.ProtocolMessage.Type values.
const REVOKE = 0;
const MESSAGE_EDIT = 14;

/** The user part of a JID (`15551234567:3@s.whatsapp.net` is `15551234567`). */
export const userOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];

const server = (jid) => String(jid ?? '').split('@')[1] ?? '';

export const isGroup = (jid) => server(jid) === 'g.us';

/**
 * The phone number of a JID, or ''. WhatsApp names people in two ways: by phone number
 * (`…@s.whatsapp.net`) and, more and more, by a LID (`…@lid`), which is not a phone number.
 */
export function phoneFromJid(jid) {
  const user = userOf(jid);
  return server(jid) === 's.whatsapp.net' && /^\d+$/.test(user) ? user : '';
}

/** Where WhatsApp puts a message's context: what it quotes and whom it mentions. */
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
const contexts = (m) => CONTEXT_KEYS.map((key) => m?.[key]?.contextInfo).filter(Boolean);

/** Whether a group message is meant for the bot: it mentions it (by phone or LID) or replies to it. */
export function mentionsBot(m, ownUsers) {
  const own = (jid) => ownUsers.includes(userOf(jid));
  return contexts(m).some((ci) => (ci.mentionedJid ?? []).some(own) || Boolean(ci.stanzaId && own(ci.participant)));
}

/** Who wrote a quoted message. In a group it need not be the one who quotes it. */
function quotedFrom(ci, ownUsers, inGroup) {
  if (ownUsers.includes(userOf(ci.participant))) return 'bot';
  return inGroup ? 'unknown' : 'owner';
}

/**
 * Turns a Baileys message into an inbound message, or `{ drop }` with the reason.
 * `phone` is the sender's phone number, '' when WhatsApp only tells their LID. With `groups` on,
 * group messages come through whoever wrote them, with `group` and `mentioned`: the relay applies
 * the owner's group settings.
 */
export function mapMessage(wa, { phone, allowed, ownUsers, groups = false }) {
  const key = wa.key ?? {};
  const chat = key.remoteJid ?? '';
  const inGroup = isGroup(chat);
  if (key.fromMe) return { drop: 'own' };
  if (inGroup && !groups) return { drop: 'group' };
  if (server(chat) === 'broadcast' || server(chat) === 'newsletter') return { drop: 'broadcast' };
  if (!inGroup && (!phone || !allowed.has(phone))) return { drop: 'not-allowed' };

  const m = unwrap(wa.message);
  const pm = m?.protocolMessage;
  const edited = pm?.type === MESSAGE_EDIT ? unwrap(pm.editedMessage) : undefined;
  const msg = {
    id: key.id,
    chat,
    // `lid:` keeps a LID from ever matching a phone number in the allowlist.
    sender: phone || `lid:${userOf(key.participant)}`,
    ...(wa.pushName ? { senderName: wa.pushName } : {}),
    ts: Number(wa.messageTimestamp ?? 0),
    ...(inGroup ? { group: {}, mentioned: mentionsBot(edited ?? m, ownUsers) } : {}),
  };

  // Edits and deletes are about an earlier message: they carry its ID, not their own.
  if (pm) {
    msg.id = pm.key?.id ?? msg.id;
    if (edited) return { msg: { ...msg, ...extractText(edited), edited: true }, download: false };
    if (pm.type === REVOKE) return { msg: { ...msg, text: '', kind: 'text', deleted: true }, download: false };
    return { drop: 'empty' };
  }
  if (!m || m.reactionMessage || m.pollUpdateMessage) return { drop: 'empty' };

  Object.assign(msg, extractText(m));
  if (wa.message?.editedMessage) msg.edited = true;
  const quote = contexts(m).find((ci) => ci.stanzaId);
  if (quote) {
    const { text } = extractText(unwrap(quote.quotedMessage));
    msg.quoted = { id: quote.stanzaId, ...(text ? { text } : {}), from: quotedFrom(quote, ownUsers, inGroup) };
  }
  const place = m.locationMessage ?? m.liveLocationMessage;
  if (place) {
    msg.location = {
      latitude: Number(place.degreesLatitude ?? 0),
      longitude: Number(place.degreesLongitude ?? 0),
      ...(place.name ? { name: place.name } : {}),
      ...(place.address ? { address: place.address } : {}),
    };
  }
  if (m.contactMessage) msg.contacts = [contactFrom(m.contactMessage)];
  if (m.contactsArrayMessage) msg.contacts = (m.contactsArrayMessage.contacts ?? []).map(contactFrom);
  if (m.stickerMessage) msg.sticker = m.stickerMessage.isAnimated ? { animated: true } : {};
  const { media, download } = mediaPlan(m);
  if (media) msg.media = media;
  return { msg, download };
}
