import { Injectable, Logger } from '@nestjs/common';
import { Database } from '../db/database.js';
import { type RelayChannel } from '../relay/relay.js';
import { type HistoryCursor, type HistoryRecord, type HistorySender } from './history.js';

interface Row {
  id: number;
  channel: RelayChannel;
  chat_id: string;
  message_id: string | null;
  direction: 'in' | 'out';
  sender: HistorySender;
  sender_name: string | null;
  text: string;
  transcript: string | null;
  attachments: string;
  reply_to: string | null;
  ts: number;
}

/** Append-only conversation history in SQLite (nothing is pruned). */
@Injectable()
export class HistoryStore {
  private readonly logger = new Logger(HistoryStore.name);

  constructor(private readonly store: Database) {}

  /** Stores a message; a failure is logged, never thrown, so sending and forwarding go on. */
  record(r: HistoryRecord): void {
    try {
      this.store.db
        .prepare(
          `INSERT INTO history(channel, chat_id, message_id, direction, sender, sender_name, text,
             transcript, attachments, reply_to, ts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          r.channel,
          r.chatId,
          r.messageId ?? null,
          r.direction,
          r.from,
          r.fromName ?? null,
          r.text,
          r.transcript ?? null,
          JSON.stringify(r.attachments),
          r.replyTo ?? null,
          r.ts,
        );
    } catch (err) {
      this.logger.warn(`could not store history: ${(err as Error).message}`);
    }
  }

  /** The latest stored copy of a message, if any. */
  find(channel: RelayChannel, chatId: string, messageId: string): HistoryRecord | undefined {
    const row = this.store.db
      .prepare(
        `SELECT * FROM history WHERE channel = ? AND chat_id = ? AND message_id = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(channel, chatId, messageId) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  /**
   * The `limit` latest messages of a chat before the cursor, oldest first. A message id the
   * store does not know gives an empty page.
   */
  list(
    channel: RelayChannel,
    chatId: string,
    limit: number,
    before?: HistoryCursor,
  ): HistoryRecord[] {
    let where = 'channel = ? AND chat_id = ?';
    const params: (string | number)[] = [channel, chatId];
    if (before && 'ts' in before) {
      where += ' AND ts < ?';
      params.push(before.ts);
    } else if (before) {
      const anchor = this.store.db
        .prepare(
          `SELECT id, ts FROM history WHERE channel = ? AND chat_id = ? AND message_id = ?
           ORDER BY id LIMIT 1`,
        )
        .get(channel, chatId, before.messageId) as { id: number; ts: number } | undefined;
      if (!anchor) return [];
      where += ' AND (ts < ? OR (ts = ? AND id < ?))';
      params.push(anchor.ts, anchor.ts, anchor.id);
    }
    const rows = this.store.db
      .prepare(`SELECT * FROM history WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...params, limit) as unknown as Row[];
    return rows.reverse().map(toRecord);
  }
}

function toRecord(row: Row): HistoryRecord {
  return {
    channel: row.channel,
    chatId: row.chat_id,
    ...(row.message_id !== null ? { messageId: row.message_id } : {}),
    direction: row.direction,
    from: row.sender,
    ...(row.sender_name !== null ? { fromName: row.sender_name } : {}),
    text: row.text,
    ...(row.transcript !== null ? { transcript: row.transcript } : {}),
    attachments: parsePaths(row.attachments),
    ...(row.reply_to !== null ? { replyTo: row.reply_to } : {}),
    ts: row.ts,
  };
}

function parsePaths(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}
