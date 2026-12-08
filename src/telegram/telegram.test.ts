import { describe, expect, it } from 'vitest';
import { toTelegramHtml } from './format.js';
import { classifyMessage, extensionFor, type TgMessage } from './updates.js';

describe('toTelegramHtml', () => {
  it('converts WhatsApp-style markup', () => {
    expect(toTelegramHtml('*T3 · repo* done, _see below_ ~old~')).toBe(
      '<b>T3 · repo</b> done, <i>see below</i> <s>old</s>',
    );
  });

  it('escapes HTML and keeps code verbatim', () => {
    expect(toTelegramHtml('a < b & `x<y> *not bold*`')).toBe(
      'a &lt; b &amp; <code>x&lt;y&gt; *not bold*</code>',
    );
    expect(toTelegramHtml('```ts\nconst a = 1 < 2;\n```')).toBe('<pre>const a = 1 &lt; 2;</pre>');
  });

  it('leaves underscores and asterisks inside words and paths alone', () => {
    expect(toTelegramHtml('snake_case_name and C:\\my_dir\\a_b.txt and 2*3*4')).toBe(
      'snake_case_name and C:\\my_dir\\a_b.txt and 2*3*4',
    );
  });
});

const msg = (over: Partial<TgMessage>): TgMessage => ({
  message_id: 10,
  date: 1,
  chat: { id: 42, type: 'private' },
  from: { id: 42 },
  ...over,
});

describe('classifyMessage', () => {
  it('accepts allowed users in private chats only', () => {
    expect(classifyMessage(msg({ text: 'hi' }), ['42'])).toMatchObject({
      accept: true,
      chat: 'tg:42',
      sender: '42',
      text: 'hi',
      kind: 'text',
    });
    expect(classifyMessage(msg({ text: 'hi' }), ['7'])).toEqual({
      accept: false,
      reason: 'unknown-user',
      userId: 42,
    });
    expect(classifyMessage(msg({ chat: { id: -1, type: 'group' } }), ['42'])).toMatchObject({
      accept: false,
      reason: 'not-private',
    });
    expect(classifyMessage(msg({ from: { id: 42, is_bot: true } }), ['42'])).toMatchObject({
      accept: false,
    });
  });

  it('maps replies, bot-suffixed commands and media', () => {
    expect(
      classifyMessage(msg({ text: '/status@my_bot', reply_to_message: { message_id: 5 } }), ['42']),
    ).toMatchObject({ text: '/status', quotedId: 'tg:5' });

    expect(
      classifyMessage(msg({ voice: { file_id: 'v1', duration: 3, file_size: 900 } }), ['42']),
    ).toMatchObject({
      kind: 'audio',
      media: { fileId: 'v1', kind: 'audio', mime: 'audio/ogg', voice: true, seconds: 3 },
    });

    expect(
      classifyMessage(
        msg({
          caption: 'look at this',
          photo: [
            { file_id: 'small', width: 90, height: 90 },
            { file_id: 'big', width: 1280, height: 720 },
          ],
        }),
        ['42'],
      ),
    ).toMatchObject({ kind: 'image', text: 'look at this', media: { fileId: 'big' } });

    expect(classifyMessage(msg({ video: { file_id: 'x' } }), ['42'])).toMatchObject({
      unsupported: 'video is not supported',
    });
  });
});

describe('classifyMessage quotes', () => {
  const reply = (r: NonNullable<TgMessage['reply_to_message']>) =>
    classifyMessage(msg({ text: 'and this?', reply_to_message: r }), ['42']);

  it('tells who wrote the quoted message and keeps its text or caption', () => {
    expect(
      reply({
        message_id: 5,
        from: { id: 99, is_bot: true, first_name: 'Bot' },
        text: 'Done.',
      }),
    ).toMatchObject({ quotedId: 'tg:5', quotedFrom: 'bot', quotedText: 'Done.' });
    expect(reply({ message_id: 6, from: { id: 42 }, caption: 'foto' })).toMatchObject({
      quotedFrom: 'owner',
      quotedText: 'foto',
    });
    expect(
      reply({ message_id: 8, from: { id: 99, is_bot: true }, poll: { question: 'Where?' } }),
    ).toMatchObject({ quotedFrom: 'bot', quotedText: 'Where?' });
    const bare = reply({ message_id: 7 });
    expect(bare).toMatchObject({ quotedId: 'tg:7', quotedFrom: 'unknown' });
    expect(bare).not.toHaveProperty('quotedText');
  });
});

describe('extensionFor', () => {
  it('prefers the file name, then the path, then the mime type', () => {
    expect(extensionFor('application/pdf', 'Spec.PDF')).toBe('.pdf');
    expect(extensionFor('audio/ogg', undefined, 'voice/file_3.oga')).toBe('.oga');
    expect(extensionFor('image/jpeg')).toBe('.jpg');
    expect(extensionFor('x/unknown')).toBe('.bin');
  });
});
