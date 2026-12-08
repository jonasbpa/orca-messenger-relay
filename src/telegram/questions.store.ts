import { Injectable } from '@nestjs/common';
import { Database } from '../db/database.js';
import { type Answers, type ButtonSpec } from './questions.js';

export interface StoredQuestion {
  chatId: string;
  messageId: number;
  /** The text the question message was sent with (before any answer was appended). */
  text: string;
  spec: ButtonSpec;
  answers: Answers;
}

export interface StoredPoll {
  pollId: string;
  chatId: string;
  messageId: number;
  question: string;
  options: string[];
  multi: boolean;
  answered: boolean;
}

/**
 * Button questions and polls the bot sent on Telegram (external chat ids), so a tap or a vote
 * after a restart still finds what it answers. Reads and writes are synchronous, so a check and
 * the update that follows it cannot interleave with another tap.
 */
@Injectable()
export class QuestionStore {
  constructor(private readonly store: Database) {}

  saveQuestion(q: Omit<StoredQuestion, 'answers'> & { answers: Answers }): void {
    this.store.db
      .prepare(
        `INSERT OR REPLACE INTO telegram_questions(chat_id, message_id, text, spec, answers, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        q.chatId,
        q.messageId,
        q.text,
        JSON.stringify(q.spec),
        JSON.stringify(q.answers),
        Date.now(),
      );
  }

  findQuestion(chatId: string, messageId: number): StoredQuestion | undefined {
    const row = this.store.db
      .prepare(
        'SELECT text, spec, answers FROM telegram_questions WHERE chat_id = ? AND message_id = ?',
      )
      .get(chatId, messageId) as { text: string; spec: string; answers: string } | undefined;
    if (!row) return undefined;
    return {
      chatId,
      messageId,
      text: row.text,
      spec: JSON.parse(row.spec) as ButtonSpec,
      answers: JSON.parse(row.answers) as Answers,
    };
  }

  setAnswers(chatId: string, messageId: number, answers: Answers): void {
    this.store.db
      .prepare('UPDATE telegram_questions SET answers = ? WHERE chat_id = ? AND message_id = ?')
      .run(JSON.stringify(answers), chatId, messageId);
  }

  savePoll(p: Omit<StoredPoll, 'answered'>): void {
    this.store.db
      .prepare(
        `INSERT OR REPLACE INTO telegram_polls(poll_id, chat_id, message_id, question, options, multi, answered, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        p.pollId,
        p.chatId,
        p.messageId,
        p.question,
        JSON.stringify(p.options),
        p.multi ? 1 : 0,
        Date.now(),
      );
  }

  findPoll(pollId: string): StoredPoll | undefined {
    const row = this.store.db
      .prepare(
        'SELECT chat_id, message_id, question, options, multi, answered FROM telegram_polls WHERE poll_id = ?',
      )
      .get(pollId) as
      | {
          chat_id: string;
          message_id: number;
          question: string;
          options: string;
          multi: number;
          answered: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      pollId,
      chatId: row.chat_id,
      messageId: row.message_id,
      question: row.question,
      options: JSON.parse(row.options) as string[],
      multi: row.multi === 1,
      answered: row.answered === 1,
    };
  }

  /** Marks a poll answered; false when it already was (a second vote is ignored). */
  markPollAnswered(pollId: string): boolean {
    const res = this.store.db
      .prepare('UPDATE telegram_polls SET answered = 1 WHERE poll_id = ? AND answered = 0')
      .run(pollId);
    return Number(res.changes) > 0;
  }
}
