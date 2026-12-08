import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RelayConfig } from '../config/env.js';
import { Database } from '../db/database.js';
import { historyQuerySchema, parseBefore, type HistoryRecord } from './history.js';
import { HistoryStore } from './history.store.js';

describe('parseBefore', () => {
  it('tells times from message ids', () => {
    expect(parseBefore('1700000000000')).toEqual({ ts: 1_700_000_000_000 });
    expect(parseBefore('2026-11-23T21:00:00Z')).toEqual({
      ts: Date.parse('2026-11-23T21:00:00Z'),
    });
    expect(parseBefore('42')).toEqual({ messageId: '42' });
    expect(parseBefore('3EB0C0FFEE')).toEqual({ messageId: '3EB0C0FFEE' });
  });
});

describe('historyQuerySchema', () => {
  it('defaults and bounds the limit', () => {
    const parse = (q: Record<string, string>) =>
      historyQuerySchema.safeParse({ channel: 'telegram', chatId: '42', ...q });
    expect(parse({}).data?.limit).toBe(20);
    expect(parse({ limit: '5' }).data?.limit).toBe(5);
    expect(parse({ limit: '0' }).success).toBe(false);
  });
});

describe('HistoryStore', () => {
  let dir: string;
  let db: Database;
  let history: HistoryStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-history-'));
    db = new Database({ stateDir: dir } as RelayConfig);
    history = new HistoryStore(db);
  });

  afterEach(() => {
    db.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const message = (id: string, ts: number, extra: Partial<HistoryRecord> = {}): HistoryRecord => ({
    channel: 'telegram',
    chatId: '42',
    messageId: id,
    direction: 'in',
    from: 'owner',
    text: `m${id}`,
    attachments: [],
    ts,
    ...extra,
  });
  const ids = (records: HistoryRecord[]) => records.map((m) => m.messageId);

  it('pages a chat oldest first, before a time or a message', () => {
    for (let i = 1; i <= 5; i++) history.record(message(String(i), i * 1000));
    history.record({ ...message('9', 9000), chatId: '7' });

    expect(ids(history.list('telegram', '42', 2))).toEqual(['4', '5']);
    expect(ids(history.list('telegram', '42', 10, { messageId: '3' }))).toEqual(['1', '2']);
    expect(ids(history.list('telegram', '42', 10, { ts: 2000 }))).toEqual(['1']);
    expect(history.list('telegram', '42', 10, { messageId: 'nope' })).toEqual([]);
  });

  it('round-trips optional fields and finds a message', () => {
    const sent = message('10', 5000, {
      direction: 'out',
      from: 'bot',
      attachments: ['C:\\tmp\\shot.png'],
      replyTo: '9',
    });
    history.record(sent);
    const { messageId: _, ...unnamed } = message('11', 6000, { transcript: 'hi' });
    history.record(unnamed);

    expect(history.find('telegram', '42', '10')).toEqual(sent);
    expect(history.list('telegram', '42', 1)).toEqual([unnamed]);
    expect(history.find('telegram', '42', 'nope')).toBeUndefined();
  });
});
