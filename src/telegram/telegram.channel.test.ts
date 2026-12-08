import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TelegramApi } from './telegram.api.js';
import { TelegramChannel, TYPING_MAX_MS, TYPING_REFRESH_MS } from './telegram.channel.js';

describe('TelegramChannel typing', () => {
  let actions: string[];
  let channel: TelegramChannel;

  beforeEach(() => {
    vi.useFakeTimers();
    actions = [];
    const api = {
      call: vi.fn((method: string, params: Record<string, unknown>) => {
        if (method === 'sendChatAction') actions.push(String(params.chat_id));
        if (method === 'sendPoll') return Promise.resolve({ message_id: 7, poll: { id: 'p1' } });
        return Promise.resolve({ message_id: 7 });
      }),
      upload: vi.fn(() => Promise.resolve({ message_id: 8 })),
    };
    channel = new TelegramChannel(api as unknown as TelegramApi);
  });

  afterEach(() => {
    channel.onModuleDestroy();
    vi.useRealTimers();
  });

  /** Number of typing actions sent over the next `ms`. */
  const refreshesOver = (ms: number) => {
    const before = actions.length;
    vi.advanceTimersByTime(ms);
    return actions.length - before;
  };

  it('refreshes typing until turned off', async () => {
    await channel.typing('tg:42', true);
    expect(actions).toEqual(['42']);
    expect(refreshesOver(TYPING_REFRESH_MS * 3)).toBe(3);
    await channel.typing('tg:42', false);
    expect(refreshesOver(TYPING_REFRESH_MS * 3)).toBe(0);
  });

  it.each([
    ['a message', (c: TelegramChannel) => c.sendMessage('tg:42', 'hi')],
    ['a file', (c: TelegramChannel) => c.sendFile('tg:42', 'a.pdf', '')],
    ['a poll', (c: TelegramChannel) => c.sendPoll('tg:42', { question: 'q', options: ['a', 'b'] })],
    ['a reaction', (c: TelegramChannel) => c.react('tg:42', 'tg:5', '👍')],
  ])('stops typing once %s is sent to the chat', async (_name, send) => {
    await channel.typing('tg:42', true);
    await send(channel);
    expect(refreshesOver(TYPING_REFRESH_MS * 3)).toBe(0);
  });

  it('keeps typing in other chats when one gets a message', async () => {
    await channel.typing('tg:42', true);
    await channel.typing('tg:43', true);
    await channel.sendMessage('tg:42', 'hi');
    actions = [];
    vi.advanceTimersByTime(TYPING_REFRESH_MS);
    expect(actions).toEqual(['43']);
  });

  it('stops typing by itself after the hard cap', async () => {
    await channel.typing('tg:42', true);
    const sent = refreshesOver(TYPING_MAX_MS);
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(Math.ceil(TYPING_MAX_MS / TYPING_REFRESH_MS));
    expect(refreshesOver(TYPING_MAX_MS)).toBe(0);
  });

  it('restarts the cap when typing is turned on again', async () => {
    await channel.typing('tg:42', true);
    vi.advanceTimersByTime(TYPING_MAX_MS - TYPING_REFRESH_MS);
    await channel.typing('tg:42', true);
    expect(refreshesOver(TYPING_REFRESH_MS * 3)).toBe(3);
  });
});
