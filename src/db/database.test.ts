import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RelayConfig } from '../config/env.js';
import { Database } from './database.js';

describe('Database', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-db-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const open = () => new Database({ stateDir: dir } as RelayConfig);
  const version = (store: Database) =>
    (store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

  it('creates only the relay tables on a new database', () => {
    const store = open();
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
    ).map((t) => t.name);
    expect(tables.filter((t) => t !== 'sqlite_sequence')).toEqual([
      'history',
      'kv',
      'relay_buffer',
      'telegram_pending',
      'telegram_polls',
      'telegram_questions',
    ]);
    expect(version(store)).toBe(1);
    store.setKv('offset', '7');
    store.onApplicationShutdown();

    const again = open();
    expect(again.getKv('offset')).toBe('7');
    expect(version(again)).toBe(1);
    again.onApplicationShutdown();
  });
});
