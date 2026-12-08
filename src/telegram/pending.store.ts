import { Injectable } from '@nestjs/common';
import { Database } from '../db/database.js';
import { type TgMessage } from './updates.js';

/** Attempts (counting ones a crash cut short) before a Telegram message is given up on. */
export const MAX_ATTEMPTS = 3;

export interface PendingUpdate {
  updateId: number;
  message: TgMessage;
  attempts: number;
}

/**
 * Telegram messages received but not yet forwarded. A message is stored before the update
 * offset advances and removed once forwarded, so a relay crash (or kill) mid-download or
 * mid-transcription replays it on the next start instead of losing it. Attempts are counted
 * before each try, so a message that keeps crashing the relay is not replayed forever.
 */
@Injectable()
export class PendingUpdates {
  constructor(private readonly store: Database) {}

  add(updateId: number, message: TgMessage): void {
    this.store.db
      .prepare(
        'INSERT OR IGNORE INTO telegram_pending(update_id, message, attempts, created_at) VALUES (?, ?, 0, ?)',
      )
      .run(updateId, JSON.stringify(message), Date.now());
  }

  /** Counts a new attempt and returns the total so far. */
  attempt(updateId: number): number {
    const row = this.store.db
      .prepare(
        'UPDATE telegram_pending SET attempts = attempts + 1 WHERE update_id = ? RETURNING attempts',
      )
      .get(updateId) as { attempts: number } | undefined;
    return row?.attempts ?? 0;
  }

  done(updateId: number): void {
    this.store.db.prepare('DELETE FROM telegram_pending WHERE update_id = ?').run(updateId);
  }

  /** Messages left over from a previous run, oldest first. */
  all(): PendingUpdate[] {
    const rows = this.store.db
      .prepare('SELECT update_id, message, attempts FROM telegram_pending ORDER BY update_id')
      .all() as { update_id: number; message: string; attempts: number }[];
    return rows.map((r) => ({
      updateId: r.update_id,
      message: JSON.parse(r.message) as TgMessage,
      attempts: r.attempts,
    }));
  }
}
