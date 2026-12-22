import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildVcard, extensionFor, MAX_INBOUND_BYTES, vcardPhones } from '../src/content.js';
import { mapMessage, phoneFromJid } from '../src/mapping.js';

const chat = '15551234567@s.whatsapp.net';
const opts = { phone: '15551234567', allowed: new Set(['15551234567']), ownUsers: ['15559876543'] };
const wa = (message, key = {}) => ({
  key: { remoteJid: chat, fromMe: false, id: 'ABC123', ...key },
  pushName: 'Alex',
  messageTimestamp: 1700000000,
  message,
});

test('maps a text message', () => {
  const { msg } = mapMessage(wa({ conversation: 'hi' }), opts);
  assert.deepEqual(msg, { id: 'ABC123', chat, sender: '15551234567', senderName: 'Alex', ts: 1700000000, text: 'hi', kind: 'text' });
});

test('only phone JIDs can become the paired account number', () => {
  assert.equal(phoneFromJid('15550000002:14@s.whatsapp.net'), '15550000002');
  assert.equal(phoneFromJid('15550000002@lid'), '');
  assert.equal(phoneFromJid(undefined), '');
});

test('drops own, group, broadcast and strangers', () => {
  assert.equal(mapMessage(wa({ conversation: 'x' }, { fromMe: true }), opts).drop, 'own');
  assert.equal(mapMessage(wa({ conversation: 'x' }, { remoteJid: '1203@g.us' }), opts).drop, 'group');
  assert.equal(mapMessage(wa({ conversation: 'x' }, { remoteJid: 'status@broadcast' }), opts).drop, 'broadcast');
  assert.equal(mapMessage(wa({ conversation: 'x' }), { ...opts, phone: '1' }).drop, 'not-allowed');
  assert.equal(mapMessage(wa({ reactionMessage: { text: '👍' } }), opts).drop, 'empty');
});

test('maps quotes from the bot and the owner', () => {
  const ci = { stanzaId: 'Q1', participant: '15559876543@s.whatsapp.net', quotedMessage: { conversation: 'ready' } };
  assert.deepEqual(mapMessage(wa({ extendedTextMessage: { text: 'ok', contextInfo: ci } }), opts).msg.quoted, {
    id: 'Q1',
    text: 'ready',
    from: 'bot',
  });
  const owner = { ...ci, participant: chat };
  assert.equal(mapMessage(wa({ audioMessage: { contextInfo: owner } }), opts).msg.quoted.from, 'owner');
});

test('maps media, refusing videos and oversized files', () => {
  const voice = mapMessage(wa({ audioMessage: { mimetype: 'audio/ogg', seconds: 4, ptt: true, fileLength: 10 } }), opts);
  assert.equal(voice.download, true);
  assert.deepEqual(voice.msg.media, { mime: 'audio/ogg', seconds: 4, voice: true, size: 10 });
  const video = mapMessage(wa({ videoMessage: { mimetype: 'video/mp4' } }), opts);
  assert.equal(video.download, false);
  assert.equal(video.msg.media.error, 'video is not supported');
  const big = mapMessage(wa({ documentMessage: { mimetype: 'application/pdf', fileLength: MAX_INBOUND_BYTES + 1 } }), opts);
  assert.equal(big.msg.media.error, 'file is too large');
});

test('maps stickers, locations and contacts', () => {
  const sticker = mapMessage(wa({ stickerMessage: { mimetype: 'image/webp', isAnimated: true } }), opts).msg;
  assert.equal(sticker.kind, 'sticker');
  assert.deepEqual(sticker.sticker, { animated: true });
  const loc = mapMessage(wa({ locationMessage: { degreesLatitude: 1.5, degreesLongitude: -2.5, name: 'Cafe' } }), opts).msg;
  assert.deepEqual(loc.location, { latitude: 1.5, longitude: -2.5, name: 'Cafe' });
  const contact = mapMessage(wa({ contactMessage: { displayName: 'Sam', vcard: buildVcard('Sam', '+1 555 000') } }), opts).msg;
  assert.equal(contact.kind, 'contact');
  assert.deepEqual(contact.contacts[0].phones, ['+1 555 000']);
});

test('maps edits and deletes to the original id', () => {
  const key = { id: 'ORIG' };
  const edit = mapMessage(wa({ editedMessage: { message: { protocolMessage: { type: 14, key, editedMessage: { conversation: 'new' } } } } }), opts).msg;
  assert.equal(edit.id, 'ORIG');
  assert.equal(edit.edited, true);
  assert.equal(edit.text, 'new');
  const del = mapMessage(wa({ protocolMessage: { type: 0, key } }), opts).msg;
  assert.equal(del.deleted, true);
  assert.equal(del.id, 'ORIG');
});

test('helpers', () => {
  assert.equal(extensionFor('audio/ogg; codecs=opus'), '.ogg');
  assert.equal(extensionFor('x/y', 'a.PDF'), '.pdf');
  assert.equal(extensionFor('x/y'), '.bin');
  assert.deepEqual(vcardPhones('BEGIN:VCARD\r\nTEL;type=CELL:+1 2\r\nitem1.TEL:+3\r\nEND:VCARD'), ['+1 2', '+3']);
});

const group = '120363000000000000@g.us';
const inGroup = { ...opts, groups: true, ownUsers: ['15559876543', '99887766'] };
const said = (text, contextInfo) => ({ extendedTextMessage: { text, contextInfo } });

test('group messages come through whoever wrote them, for the relay to decide', () => {
  const plain = wa({ conversation: 'hello all' }, { remoteJid: group, participant: '15550000077@s.whatsapp.net' });
  const { msg } = mapMessage(plain, { ...inGroup, phone: '15550000077' });
  assert.deepEqual([msg.chat, msg.sender, msg.group, msg.mentioned], [group, '15550000077', {}, false]);
  // Only a LID is known: it can never pass for a phone number.
  const lid = wa({ conversation: 'hi' }, { remoteJid: group, participant: '15551234567:4@lid' });
  assert.equal(mapMessage(lid, { ...inGroup, phone: '' }).msg.sender, 'lid:15551234567');
});

test('a mention by phone or LID and a reply to the bot are for the bot', () => {
  const at = (message) => mapMessage(wa(message, { remoteJid: group, participant: chat }), inGroup).msg;
  assert.equal(at(said('@bot look', { mentionedJid: ['99887766@lid'] })).mentioned, true);
  assert.equal(at(said('@bot look', { mentionedJid: ['15559876543@s.whatsapp.net'] })).mentioned, true);
  assert.equal(at({ imageMessage: { caption: '@bot', contextInfo: { mentionedJid: ['99887766@lid'] } } }).mentioned, true);
  const reply = at(said('yes', { stanzaId: 'Q', participant: '99887766:2@lid' }));
  assert.deepEqual([reply.mentioned, reply.quoted.from], [true, 'bot']);
  const other = at(said('me too', { stanzaId: 'Q', participant: '5550001@lid' }));
  assert.deepEqual([other.mentioned, other.quoted.from], [false, 'unknown']);
  const edit = at({ protocolMessage: { type: 14, key: { id: 'ORIG' }, editedMessage: said('@bot', { mentionedJid: ['99887766@lid'] }) } });
  assert.deepEqual([edit.id, edit.mentioned, edit.text], ['ORIG', true, '@bot']);
});
