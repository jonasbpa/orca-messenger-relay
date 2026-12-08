import { z } from 'zod';
import { RELAY_CHANNELS, type RelayChannel } from '../relay/relay.js';

/**
 * Who wrote a message: the owner (inbound), the bot (sent through /internal/send), or the
 * relay itself (voice note transcript echoes).
 */
export type HistorySender = 'owner' | 'bot' | 'relay';

/** One stored message. Ids are external (what the webhook and /internal/send use). */
export interface HistoryRecord {
  channel: RelayChannel;
  chatId: string;
  messageId?: string;
  direction: 'in' | 'out';
  from: HistorySender;
  fromName?: string;
  text: string;
  transcript?: string;
  /** Absolute paths of the files in the message. */
  attachments: string[];
  replyTo?: string;
  /** Epoch milliseconds. */
  ts: number;
}

/** A stored message as `GET /internal/history` returns it. */
export interface HistoryEntry extends Omit<HistoryRecord, 'ts'> {
  ts: string;
}

export const historyQuerySchema = z.object({
  channel: z.enum(RELAY_CHANNELS),
  chatId: z.string().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(500).default(20),
  /** A message id, an ISO 8601 time, or epoch milliseconds: only older messages are listed. */
  before: z.string().min(1).max(200).optional(),
});

export type HistoryQuery = z.infer<typeof historyQuerySchema>;

/** Where a page of history ends: before a time, or before a given message. */
export type HistoryCursor = { ts: number } | { messageId: string };

/**
 * Reads `before`. Digits from 1e12 up are epoch ms, ISO-looking strings are times, anything
 * else (Telegram ids are small numbers, WhatsApp ids are hex) is a message id.
 */
export function parseBefore(before: string): HistoryCursor {
  if (/^\d{12,}$/.test(before)) return { ts: Number(before) };
  if (/^\d{4}-\d{2}-\d{2}/.test(before)) {
    const ts = Date.parse(before);
    if (!Number.isNaN(ts)) return { ts };
  }
  return { messageId: before };
}

export function toEntry(record: HistoryRecord): HistoryEntry {
  return { ...record, ts: new Date(record.ts).toISOString() };
}
