import { Injectable } from '@nestjs/common';
import { type InboundMessage } from '../bridge/bridge.schemas.js';
import { Database } from '../db/database.js';

/**
 * WhatsApp messages accepted into the debounce buffer but not yet done with (delivered, or the
 * owner told they were not). The bridge does not redeliver, so a relay killed while a message
 * waits (taskkill /F, a crash, the terminal closed) replays it from here on the next start.
 * Telegram messages are kept by PendingUpdates instead.
 */
@Injectable()
export class RelayBuffer {
  constructor(private readonly store: Database) {}

  add(message: InboundMessage): void {
    this.store.db
      .prepare(
        'INSERT OR IGNORE INTO relay_buffer(chat, message_id, message, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(message.chat, message.id, JSON.stringify(message), Date.now());
  }

  done(message: Pick<InboundMessage, 'chat' | 'id'>): void {
    this.store.db
      .prepare('DELETE FROM relay_buffer WHERE chat = ? AND message_id = ?')
      .run(message.chat, message.id);
  }

  /** Messages left over from a previous run, oldest first. */
  all(): InboundMessage[] {
    const rows = this.store.db
      .prepare('SELECT message FROM relay_buffer ORDER BY created_at, rowid')
      .all() as { message: string }[];
    return rows.map((r) => JSON.parse(r.message) as InboundMessage);
  }
}
