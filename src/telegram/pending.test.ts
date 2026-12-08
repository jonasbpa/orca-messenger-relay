import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RelayConfig } from '../config/env.js';
import { Database } from '../db/database.js';
import { PendingUpdates } from './pending.store.js';
import { type TgMessage } from './updates.js';

describe('PendingUpdates', () => {
  let dir: string;
  let db: Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-pending-'));
    db = new Database({ stateDir: dir } as RelayConfig);
  });

  afterEach(() => {
    db.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const msg = (id: number): TgMessage => ({
    message_id: id,
    date: 1,
    chat: { id: 42, type: 'private' },
    voice: { file_id: 'f' },
  });

  it('keeps messages and their attempts across a restart until done', () => {
    const pending = new PendingUpdates(db);
    pending.add(7, msg(70));
    pending.add(5, msg(50));
    pending.add(5, msg(50)); // a redelivered update is stored once
    expect(pending.attempt(5)).toBe(1);

    // A crash here: the next run (same database) sees both, oldest first.
    db.onApplicationShutdown();
    db = new Database({ stateDir: dir } as RelayConfig);
    const next = new PendingUpdates(db);
    expect(next.all()).toEqual([
      { updateId: 5, message: msg(50), attempts: 1 },
      { updateId: 7, message: msg(70), attempts: 0 },
    ]);
    expect(next.attempt(5)).toBe(2);

    next.done(5);
    expect(next.all().map((p) => p.updateId)).toEqual([7]);
    expect(next.attempt(5)).toBe(0);
  });
});
