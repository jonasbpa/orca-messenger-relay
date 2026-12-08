import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  externalChat,
  externalMessageId,
  inside,
  internalChat,
  isPhoto,
  mergeMessages,
  mimeFor,
  quotedContext,
  retryable,
  sendRequestSchema,
  sendRequestSchemaFor,
  toPayload,
  transcriptEcho,
  type WebhookMessage,
} from './relay.js';

describe('chat ids', () => {
  it('maps channel chat ids to internal keys and back', () => {
    expect(internalChat('telegram', '42')).toBe('tg:42');
    expect(internalChat('whatsapp', '15551234567@s.whatsapp.net')).toBe(
      '15551234567@s.whatsapp.net',
    );
    expect(externalChat('tg:42')).toEqual({ channel: 'telegram', chatId: '42' });
    expect(externalChat('123@lid')).toEqual({ channel: 'whatsapp', chatId: '123@lid' });
  });

  it('strips internal Telegram message prefixes only', () => {
    expect(externalMessageId('tg:10')).toBe('10');
    expect(externalMessageId('tg-10')).toBe('10');
    expect(externalMessageId('3EB0ABC')).toBe('3EB0ABC');
  });
});

describe('retryable', () => {
  it('retries server errors and rate limits, not other client errors', () => {
    expect([500, 502, 503, 408, 429].every(retryable)).toBe(true);
    expect([400, 401, 403, 404, 422].some(retryable)).toBe(false);
  });
});

describe('inside', () => {
  const inbox = resolve('data', 'inbox');
  it('accepts files in the folder and rejects escapes', () => {
    expect(inside(inbox, join(inbox, 'a.ogg'))).toBe(true);
    expect(inside(inbox, join(inbox, '..', 'relay.db'))).toBe(false);
    expect(inside(inbox, inbox)).toBe(false);
  });
});

describe('mimeFor / isPhoto', () => {
  it('guesses from the extension', () => {
    expect(mimeFor('C:\\x\\shot.PNG')).toBe('image/png');
    expect(mimeFor('/x/report.pdf')).toBe('application/pdf');
    expect(mimeFor('/x/blob')).toBe('application/octet-stream');
    expect(isPhoto('image/png')).toBe(true);
    expect(isPhoto('image/gif')).toBe(false);
  });
});

describe('sendRequestSchema', () => {
  const abs = resolve('data', 'outbox', 'a.png');

  it('needs text or files', () => {
    expect(sendRequestSchema.safeParse({ channel: 'telegram', chatId: '42' }).success).toBe(false);
    expect(
      sendRequestSchema.safeParse({ channel: 'telegram', chatId: '42', text: '  ' }).success,
    ).toBe(false);
    expect(
      sendRequestSchema.safeParse({ channel: 'whatsapp', chatId: 'x@lid', files: [abs] }).success,
    ).toBe(true);
  });

  it('parses buttons into a spec and builds their text when there is none', () => {
    const parsed = sendRequestSchema.safeParse({
      channel: 'telegram',
      chatId: '42',
      buttons: { questions: 'Merge?:Yes*|No;Deploy?:Now*|Later', allRecommended: true },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.buttons?.questions).toHaveLength(2);
    expect(parsed.data?.buttons?.allLabel).toBe('All recommended');
    const localized = sendRequestSchemaFor('Pick all suggested').safeParse({
      channel: 'telegram',
      chatId: '42',
      buttons: { questions: 'Merge?:Yes*|No;Deploy?:Now*|Later', allRecommended: true },
    });
    expect(localized.data?.buttons?.allLabel).toBe('Pick all suggested');
    const bad = sendRequestSchema.safeParse({
      channel: 'telegram',
      chatId: '42',
      buttons: 'Q1:a|b;c',
    });
    expect(bad.error?.issues[0]?.message).toMatch(/^buttons: question 2 has no text/);
  });

  it('keeps buttons, polls and force reply to Telegram, one at a time', () => {
    const poll = { question: 'Where?', options: ['a', 'b'], multi: true };
    const ok = (body: object) =>
      sendRequestSchema.safeParse({ channel: 'telegram', chatId: '42', ...body }).success;
    expect(ok({ poll })).toBe(true);
    expect(ok({ poll: { question: 'Q', options: ['only'] } })).toBe(false);
    expect(ok({ poll, text: 'also text' })).toBe(false);
    expect(ok({ text: 'Qual?', forceReply: true })).toBe(true);
    expect(ok({ text: 'Qual?', forceReply: { placeholder: 'responda' } })).toBe(true);
    expect(ok({ forceReply: true })).toBe(false);
    expect(ok({ text: 'Q', forceReply: true, buttons: 'a|b' })).toBe(false);
    expect(
      sendRequestSchema.safeParse({
        channel: 'whatsapp',
        chatId: 'x@lid',
        text: 'Q',
        buttons: 'a|b',
      }).success,
    ).toBe(false);
  });

  it('rejects relative file paths and unknown channels', () => {
    expect(
      sendRequestSchema.safeParse({ channel: 'telegram', chatId: '42', files: ['a.png'] }).success,
    ).toBe(false);
    expect(sendRequestSchema.safeParse({ channel: 'sms', chatId: '42', text: 'hi' }).success).toBe(
      false,
    );
  });
});

describe('toPayload', () => {
  const inbox = resolve('data', 'inbox');

  it('shapes a Telegram voice note for the webhook', () => {
    const payload = toPayload(
      {
        id: 'tg-10',
        chat: 'tg:42',
        sender: '42',
        senderName: 'Ana',
        text: '',
        kind: 'audio',
        timestamp: 1_700_000_000,
        quotedId: 'tg:9',
        media: { path: join(inbox, 'tg-10.ogg'), mime: 'audio/ogg', voice: true },
      },
      inbox,
    );
    expect(payload).toEqual({
      channel: 'telegram',
      chatId: '42',
      from: '42',
      fromName: 'Ana',
      messageId: '10',
      text: '',
      replyTo: '9',
      attachments: [{ path: join(inbox, 'tg-10.ogg'), mime: 'audio/ogg', name: 'tg-10.ogg' }],
      ts: '2023-11-14T22:13:20.000Z',
    });
  });

  it('drops media outside the inbox and passes media errors on', () => {
    const payload = toPayload(
      {
        id: 'ABC',
        chat: '15551234567@s.whatsapp.net',
        sender: '15551234567',
        text: 'hi',
        kind: 'image',
        timestamp: 1,
        media: { path: resolve('data', 'relay.db'), mime: 'image/png', error: 'download failed' },
      },
      inbox,
    );
    expect(payload).toMatchObject({ channel: 'whatsapp', messageId: 'ABC', attachments: [] });
    expect(payload.mediaError).toBe('download failed');
    expect(payload.fromName).toBeUndefined();
  });
});

describe('mergeMessages', () => {
  const msg = (id: string, extra: Partial<WebhookMessage> = {}): WebhookMessage => ({
    channel: 'telegram',
    chatId: '42',
    from: '42',
    fromName: 'Ana',
    messageId: id,
    text: `text ${id}`,
    attachments: [],
    ts: `2026-11-27T10:00:0${id}.000Z`,
    ...extra,
  });

  it('keeps a single message as it is, plus messages with itself', () => {
    const one = msg('1', { replyTo: '0', mediaError: 'x' });
    expect(mergeMessages([one])).toEqual({ ...one, messages: [one] });
  });

  it('merges a burst: last id and time, joined texts, merged files, first quote', () => {
    const file = (n: string) => ({ path: join('inbox', n), mime: 'image/png', name: n });
    const quoted = { messageId: '0', from: 'bot', text: 'Done.' };
    const batch = [
      msg('1', { attachments: [file('a.png')] }),
      msg('2', { text: '', transcript: 'voice one', mediaError: 'not transcribed: x' }),
      msg('3', { replyTo: '0', quoted, attachments: [file('b.png')] }),
      msg('4', { replyTo: '9', transcript: 'voice two', mediaError: 'not transcribed: x' }),
    ];
    expect(mergeMessages(batch)).toEqual({
      channel: 'telegram',
      chatId: '42',
      from: '42',
      fromName: 'Ana',
      messageId: '4',
      text: 'text 1\ntext 3\ntext 4',
      transcript: 'voice one\nvoice two',
      replyTo: '0',
      quoted,
      attachments: [file('a.png'), file('b.png')],
      mediaError: 'not transcribed: x',
      ts: '2026-11-27T10:00:04.000Z',
      messages: batch,
    });
  });

  it('leaves out what no message of the batch has', () => {
    const merged = mergeMessages([msg('1'), msg('2')]);
    expect(merged).not.toHaveProperty('transcript');
    expect(merged).not.toHaveProperty('replyTo');
    expect(merged).not.toHaveProperty('quoted');
    expect(merged).not.toHaveProperty('mediaError');
    expect(merged.messages).toHaveLength(2);
  });

  it('concatenates the answers of several taps and a typed message, each keeping its quote', () => {
    const answer = (q: string, label: string) => ({
      type: 'button' as const,
      question: q,
      questionIndex: 0,
      options: [label],
      optionIndexes: [0],
    });
    const quote = (id: string) => ({ messageId: id, from: 'bot', text: `question ${id}` });
    const tapA = msg('446', {
      text: 'Question A: A1',
      replyTo: '446',
      quoted: quote('446'),
      answers: [answer('Question A', 'A1')],
    });
    const typed = msg('450', { text: 'and this too' });
    const tapB = msg('447', {
      text: 'Question B: B2',
      replyTo: '447',
      quoted: quote('447'),
      answers: [answer('Question B', 'B2')],
    });
    const merged = mergeMessages([tapA, typed, tapB]);
    expect(merged.answers).toEqual([answer('Question A', 'A1'), answer('Question B', 'B2')]);
    expect(merged.text).toBe(['Question A: A1', 'and this too', 'Question B: B2'].join('\n'));
    expect(merged.messageId).toBe('447');
    expect(merged.replyTo).toBe('446');
    expect(merged.messages.map((m) => m.replyTo)).toEqual(['446', undefined, '447']);
    expect(merged.messages[2]!.quoted).toEqual(quote('447'));
    expect(mergeMessages([typed, msg('451')])).not.toHaveProperty('answers');
  });
});

describe('quotedContext', () => {
  const base = {
    id: 'tg-11',
    chat: 'tg:42',
    sender: '42',
    text: 'and this?',
    kind: 'text' as const,
    timestamp: 1,
  };
  const stored = {
    channel: 'telegram' as const,
    chatId: '42',
    messageId: '10',
    direction: 'out' as const,
    from: 'bot' as const,
    text: '',
    attachments: [resolve('data', 'outbox', 'shot.png')],
    ts: 0,
  };

  it('is absent without a quote, or when nothing is known about it', () => {
    expect(quotedContext(base)).toEqual({});
    expect(quotedContext({ ...base, quotedId: 'tg:10' })).toEqual({});
  });

  it('prefers the platform text and sender', () => {
    expect(
      quotedContext({ ...base, quotedId: 'tg:10', quotedText: 'Done.', quotedFrom: 'bot' }),
    ).toEqual({ quoted: { messageId: '10', from: 'bot', text: 'Done.' } });
  });

  it('fills text, sender and files from the history', () => {
    expect(quotedContext({ ...base, quotedId: 'tg:10' }, stored)).toEqual({
      quoted: {
        messageId: '10',
        from: 'bot',
        text: '',
        attachments: [
          { path: resolve('data', 'outbox', 'shot.png'), mime: 'image/png', name: 'shot.png' },
        ],
      },
    });
    expect(
      quotedContext(
        { ...base, quotedId: 'tg:10', quotedFrom: 'owner' },
        { ...stored, from: 'owner', attachments: [], transcript: 'audio dito' },
      ),
    ).toEqual({ quoted: { messageId: '10', from: 'owner', text: 'audio dito' } });
  });
});

describe('transcriptEcho', () => {
  it('shows the transcript, the failure, or that nothing was heard', () => {
    expect(transcriptEcho({ transcript: 'hi bot' })).toBe('🎙️ hi bot');
    expect(transcriptEcho({ error: 'whisper failed (exit 1)' })).toBe(
      '⚠️ Voice note not transcribed: whisper failed (exit 1)',
    );
    expect(transcriptEcho({})).toBe('🎙️ (no speech detected)');
  });
});
