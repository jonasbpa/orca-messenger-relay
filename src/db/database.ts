import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';

/** Schema of a new database (user_version 0 -> BASELINE_VERSION). */
const BASELINE_VERSION = 1;
const BASELINE = `CREATE TABLE kv (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );

   -- Conversation history: every inbound message as forwarded and every message sent through
   -- /internal/send. Ids are the external ones (no \`tg:\` prefixes); ts in epoch ms.
   CREATE TABLE history (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     channel TEXT NOT NULL,
     chat_id TEXT NOT NULL,
     message_id TEXT,
     direction TEXT NOT NULL,
     sender TEXT NOT NULL,
     sender_name TEXT,
     text TEXT NOT NULL,
     transcript TEXT,
     attachments TEXT NOT NULL DEFAULT '[]',
     reply_to TEXT,
     ts INTEGER NOT NULL
   );
   CREATE INDEX history_chat_ts ON history(channel, chat_id, ts, id);
   CREATE INDEX history_message ON history(channel, chat_id, message_id);

   -- Telegram messages received but not yet forwarded (replayed after a crash).
   CREATE TABLE telegram_pending (
     update_id INTEGER PRIMARY KEY,
     message TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );

   -- WhatsApp messages waiting in the debounce buffer (replayed after a crash or kill).
   CREATE TABLE relay_buffer (
     chat TEXT NOT NULL,
     message_id TEXT NOT NULL,
     message TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (chat, message_id)
   );

   -- Telegram questions sent with inline buttons (answers: JSON array, null = open) and native
   -- polls, so a tap or vote after a restart still finds its question.
   CREATE TABLE telegram_questions (
     chat_id TEXT NOT NULL,
     message_id INTEGER NOT NULL,
     text TEXT NOT NULL,
     spec TEXT NOT NULL,
     answers TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (chat_id, message_id)
   );
   CREATE TABLE telegram_polls (
     poll_id TEXT PRIMARY KEY,
     chat_id TEXT NOT NULL,
     message_id INTEGER NOT NULL,
     question TEXT NOT NULL,
     options TEXT NOT NULL,
     multi INTEGER NOT NULL,
     answered INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );`;

/** Migrations after the baseline, in order; append only. Entry i takes the database to BASELINE_VERSION + i + 1. */
const MIGRATIONS: string[] = [];

/**
 * The relay's SQLite store: the Telegram update offset, the conversation history, messages
 * waiting to be forwarded and the questions sent on Telegram.
 */
@Injectable()
export class Database implements OnApplicationShutdown {
  readonly db: DatabaseSync;

  constructor(@Inject(RELAY_CONFIG) config: RelayConfig) {
    mkdirSync(config.stateDir, { recursive: true });
    this.db = new DatabaseSync(join(config.stateDir, 'relay.db'));
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
    );
    try {
      this.migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  getKv(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value;
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?')
      .run(key, value, value);
  }

  /** Last shutdown hook, so the relay can still flush its debounce buffer before it closes. */
  onApplicationShutdown(): void {
    this.db.close();
  }

  private migrate(): void {
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number })
      .user_version;
    if (version === 0) this.step(BASELINE, BASELINE_VERSION);
    for (
      let i = Math.max(version, BASELINE_VERSION) - BASELINE_VERSION;
      i < MIGRATIONS.length;
      i++
    ) {
      this.step(MIGRATIONS[i]!, BASELINE_VERSION + i + 1);
    }
  }

  private step(sql: string, version: number): void {
    this.db.exec('BEGIN');
    try {
      this.db.exec(sql);
      this.db.exec(`PRAGMA user_version = ${version}`);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
