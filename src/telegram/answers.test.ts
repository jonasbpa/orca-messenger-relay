import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AuditLog } from '../audit/audit.log.js';
import { type RelayConfig } from '../config/env.js';
import { Database } from '../db/database.js';
import { type RelayForwarder } from '../relay/forwarder.service.js';
import { mergeMessages, type WebhookMessage } from '../relay/relay.js';
import { answerMessage, type TgCallbackQuery } from './answers.js';
import { TelegramAnswers } from './answers.service.js';
import { initialAnswers, parseButtons } from './questions.js';
import { QuestionStore } from './questions.store.js';
import { type TelegramApi } from './telegram.api.js';
import { type TelegramChannel } from './telegram.channel.js';

describe('answerMessage', () => {
  it('shapes a tap as an owner reply to the question, kept by mergeMessages', () => {
    const message = answerMessage({
      chatId: '42',
      user: { id: 42, first_name: 'Alex' },
      questionMessageId: 7,
      questionText: 'Merge?',
      text: 'Yes',
      answers: [
        {
          type: 'button',
          question: 'Merge?',
          questionIndex: 0,
          options: ['Yes'],
          optionIndexes: [0],
          recommended: true,
        },
      ],
      now: Date.UTC(2026, 10, 30),
    });
    expect(message).toEqual({
      channel: 'telegram',
      chatId: '42',
      from: '42',
      fromName: 'Alex',
      messageId: '7',
      text: 'Yes',
      replyTo: '7',
      quoted: { messageId: '7', from: 'bot', text: 'Merge?' },
      attachments: [],
      answers: message.answers,
      ts: '2026-11-30T00:00:00.000Z',
    });
    expect(mergeMessages([message]).answers).toHaveLength(1);
  });
});

describe('TelegramAnswers', () => {
  let dir: string;
  let db: Database;
  let store: QuestionStore;
  let calls: { method: string; params: Record<string, unknown> }[];
  let edits: { text: string; keyboard: unknown[][] }[];
  let delivered: WebhookMessage[];
  let answers: TelegramAnswers;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-answers-'));
    db = new Database({ stateDir: dir } as RelayConfig);
    store = new QuestionStore(db);
    calls = [];
    edits = [];
    delivered = [];
    const api = {
      call: vi.fn((method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return Promise.resolve({});
      }),
    };
    const channel = {
      editMessage: vi.fn((_chat: string, _id: number, text: string, keyboard: unknown[][]) => {
        edits.push({ text, keyboard });
        return Promise.resolve();
      }),
    };
    const relay = {
      answer: vi.fn((m: WebhookMessage) => {
        delivered.push(m);
        return Promise.resolve();
      }),
    };
    answers = new TelegramAnswers(
      { telegram: { allowedUsers: ['42'] } } as RelayConfig,
      api as unknown as TelegramApi,
      channel as unknown as TelegramChannel,
      store,
      relay as unknown as RelayForwarder,
      { write: () => undefined } as unknown as AuditLog,
    );
  });

  afterEach(() => {
    db.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const tap = (data: string, from = 42): TgCallbackQuery => ({
    id: `cb-${data}`,
    from: { id: from, first_name: 'Alex' },
    message: { message_id: 7, date: 1, chat: { id: 42, type: 'private' } },
    data,
  });

  const ask = (buttons: string, allRecommended = false) => {
    const spec = parseButtons({ questions: buttons, allRecommended });
    store.saveQuestion({
      chatId: '42',
      messageId: 7,
      text: 'Questions',
      spec,
      answers: initialAnswers(spec),
    });
  };

  it('answers one question per tap, edits the message and forwards at once', async () => {
    ask('Merge?:Yes*|No;Deploy?:Now|Later*');
    await answers.callback(tap('a:0:0'));
    expect(calls[0]).toEqual({
      method: 'answerCallbackQuery',
      params: { callback_query_id: 'cb-a:0:0', text: '✅ Yes' },
    });
    expect(edits[0]!.text).toBe('Questions\n\n✅ 1 · Yes');
    expect(edits[0]!.keyboard).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      text: '1. Merge?: Yes',
      replyTo: '7',
      quoted: { text: 'Questions' },
      answers: [{ type: 'button', questionIndex: 0, options: ['Yes'], recommended: true }],
    });

    await answers.callback(tap('a:0:1'));
    expect(calls.at(-1)?.params).toMatchObject({ text: 'Already answered.' });
    expect(delivered).toHaveLength(1);

    await answers.callback(tap('a:1:1'));
    expect(edits.at(-1)).toEqual({ text: 'Questions\n\n✅ 1 · Yes\n✅ 2 · Later', keyboard: [] });
    expect(delivered).toHaveLength(2);
    expect(store.findQuestion('42', 7)?.answers).toEqual([0, 1]);
  });

  it('answers every open question with the all-recommended button in one POST', async () => {
    ask('Merge?:Yes*|No;Deploy?:Now|Later*', true);
    await answers.callback(tap('a:all'));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.answers?.map((a) => a.options[0])).toEqual(['Yes', 'Later']);
    expect(edits[0]!.keyboard).toEqual([]);
  });

  it('ignores strangers and closes the keyboard of an unknown question', async () => {
    ask('Yes|No');
    await answers.callback(tap('a:0:0', 99));
    expect(delivered).toHaveLength(0);
    expect(calls).toEqual([
      { method: 'answerCallbackQuery', params: { callback_query_id: 'cb-a:0:0' } },
    ]);

    await answers.callback({
      ...tap('a:0:0'),
      message: { message_id: 8, date: 1, chat: { id: 42, type: 'private' } },
    });
    expect(calls.map((c) => c.method)).toContain('editMessageReplyMarkup');
    expect(delivered).toHaveLength(0);
  });

  it('forwards the first vote of a poll, stops it and ignores retractions and repeats', async () => {
    store.savePoll({
      pollId: 'p1',
      chatId: '42',
      messageId: 9,
      question: 'Where?',
      options: ['home', 'beach', 'mountains'],
      multi: true,
    });
    const user = { id: 42, first_name: 'Alex' };
    await answers.pollAnswer({ poll_id: 'p1', user, option_ids: [] });
    expect(delivered).toHaveLength(0);
    await answers.pollAnswer({ poll_id: 'p1', user: { id: 99 }, option_ids: [0] });
    expect(delivered).toHaveLength(0);

    await answers.pollAnswer({ poll_id: 'p1', user, option_ids: [0, 2] });
    expect(calls).toContainEqual({ method: 'stopPoll', params: { chat_id: '42', message_id: 9 } });
    expect(delivered[0]).toMatchObject({
      chatId: '42',
      messageId: '9',
      text: 'home, mountains',
      quoted: { from: 'bot', text: 'Where?' },
      answers: [
        { type: 'poll', question: 'Where?', options: ['home', 'mountains'], optionIndexes: [0, 2] },
      ],
    });
    await answers.pollAnswer({ poll_id: 'p1', user, option_ids: [1] });
    expect(delivered).toHaveLength(1);
  });
});
