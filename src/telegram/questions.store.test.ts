import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RelayConfig } from '../config/env.js';
import { Database } from '../db/database.js';
import { initialAnswers, parseButtons } from './questions.js';
import { QuestionStore } from './questions.store.js';

describe('QuestionStore', () => {
  let dir: string;
  let db: Database;
  let store: QuestionStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-questions-'));
    db = new Database({ stateDir: dir } as RelayConfig);
    store = new QuestionStore(db);
  });

  afterEach(() => {
    db.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a button question and its answers', () => {
    const spec = parseButtons('Q1:a*|b;Q2:c|d*');
    store.saveQuestion({
      chatId: '42',
      messageId: 7,
      text: 'Qs',
      spec,
      answers: initialAnswers(spec),
    });
    expect(store.findQuestion('42', 7)).toEqual({
      chatId: '42',
      messageId: 7,
      text: 'Qs',
      spec,
      answers: [null, null],
    });
    store.setAnswers('42', 7, [1, null]);
    expect(store.findQuestion('42', 7)?.answers).toEqual([1, null]);
    expect(store.findQuestion('42', 8)).toBeUndefined();
    expect(store.findQuestion('43', 7)).toBeUndefined();
  });

  it('marks a poll answered once', () => {
    store.savePoll({
      pollId: 'p1',
      chatId: '42',
      messageId: 9,
      question: 'Where?',
      options: ['a', 'b'],
      multi: true,
    });
    expect(store.findPoll('p1')).toMatchObject({ messageId: 9, multi: true, answered: false });
    expect(store.markPollAnswered('p1')).toBe(true);
    expect(store.markPollAnswered('p1')).toBe(false);
    expect(store.findPoll('p1')?.answered).toBe(true);
    expect(store.markPollAnswered('nope')).toBe(false);
  });
});
