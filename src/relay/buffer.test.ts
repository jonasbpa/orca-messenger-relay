import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type InboundMessage } from '../bridge/bridge.schemas.js';
import { type RelayConfig } from '../config/env.js';
import { Database } from '../db/database.js';
import { RelayBuffer } from './buffer.store.js';

describe('RelayBuffer', () => {
  let dir: string;
  let db: Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-buffer-'));
    db = new Database({ stateDir: dir } as RelayConfig);
  });

  afterEach(() => {
    db.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const msg = (id: string): InboundMessage => ({
    id,
    chat: '15551234567@s.whatsapp.net',
    sender: '15551234567',
    text: `text ${id}`,
    kind: 'text',
    timestamp: 1,
  });

  it('keeps buffered messages across a kill until done', () => {
    const buffer = new RelayBuffer(db);
    buffer.add(msg('A'));
    buffer.add(msg('B'));
    buffer.add(msg('A')); // stored once

    // Killed here (taskkill /F): the next run, on the same database, replays both in order.
    db.onApplicationShutdown();
    db = new Database({ stateDir: dir } as RelayConfig);
    const next = new RelayBuffer(db);
    expect(next.all()).toEqual([msg('A'), msg('B')]);

    next.done(msg('A'));
    expect(next.all()).toEqual([msg('B')]);
  });
});
