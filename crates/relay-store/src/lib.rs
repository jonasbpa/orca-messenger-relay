//! The relay's SQLite store (`relay.db`): connector state (the Telegram update offset), the
//! conversation history, messages waiting to be forwarded, and the questions and polls the bot
//! sent. A database written by the TypeScript relay opens as is and is migrated forward.
//!
//! Every call is a short local query, so one connection behind a mutex is enough.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use relay_connector::{Inbound, Media, MessageKind, Quoted, StateStore};
use relay_core::history::{Cursor, Direction, HistoryRecord};
use relay_core::questions::{Answers, ButtonSpec};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use tracing::warn;

const BASELINE_VERSION: i64 = 1;
/// Schema of a new database (user_version 0 → 1). Identical to the TypeScript relay's, so its
/// databases open without conversion. Never edit it: add a migration. Public only for tests that
/// build historical databases.
#[doc(hidden)]
pub const BASELINE: &str = "
CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Conversation history: every inbound message as forwarded and every message sent. Ids are
-- the external ones; ts in epoch ms.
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
);";

/// Migrations after the baseline, in order. **Append only**: entry `i` takes the database to
/// `BASELINE_VERSION + i + 1`.
const MIGRATIONS: &[&str] = &[
    // 2: connector-neutral buffer (every channel, with attempts), questions and polls keyed by
    // channel with string message ids, and the Telegram offset and open polls under the
    // connector's namespace. The legacy question and poll tables stay, so the previous relay can
    // still answer what it asked if it is started again on this database (rollback).
    "
ALTER TABLE relay_buffer ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE TABLE questions (
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  text TEXT NOT NULL,
  spec TEXT NOT NULL,
  answers TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel, chat_id, message_id)
);
INSERT INTO questions
  SELECT 'telegram', chat_id, CAST(message_id AS TEXT), text, spec, answers, created_at FROM telegram_questions;
CREATE TABLE polls (
  channel TEXT NOT NULL,
  poll_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL,
  multi INTEGER NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel, poll_id)
);
INSERT INTO polls
  SELECT 'telegram', poll_id, chat_id, CAST(message_id AS TEXT), question, options, multi, answered, created_at
  FROM telegram_polls;
INSERT OR IGNORE INTO kv(key, value)
  SELECT 'connector:telegram:offset', value FROM kv WHERE key = 'telegram_offset';
INSERT OR IGNORE INTO kv(key, value)
  SELECT 'connector:telegram:poll:' || poll_id, chat_id || ':' || message_id FROM telegram_polls;
",
    // 3: an earlier build dropped the previous relay's question and poll tables in migration 2.
    // Bring them back (where missing) with the Telegram questions and polls of the new tables, so
    // the writes that keep them in step work and a rollback finds them.
    "
CREATE TABLE IF NOT EXISTS telegram_questions (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  spec TEXT NOT NULL,
  answers TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
CREATE TABLE IF NOT EXISTS telegram_polls (
  poll_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL,
  multi INTEGER NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO telegram_questions
  SELECT chat_id, CAST(message_id AS INTEGER), text, spec, answers, created_at FROM questions
  WHERE channel = 'telegram' AND message_id <> '' AND message_id NOT GLOB '*[^0-9]*';
INSERT OR IGNORE INTO telegram_polls
  SELECT poll_id, chat_id, CAST(message_id AS INTEGER), question, options, multi, answered, created_at FROM polls
  WHERE channel = 'telegram' AND message_id <> '' AND message_id NOT GLOB '*[^0-9]*';
",
    // 4: bring the two sides in step after upgrades by earlier builds. The new tables are
    // authoritative for question answers (only they were written since the upgrade); a poll is
    // closed when either side closed it. Open Telegram polls get the lookup the connector closes
    // them by (an earlier build's migration 2 wrote none).
    "
UPDATE telegram_questions SET answers = (
  SELECT q.answers FROM questions q
  WHERE q.channel = 'telegram' AND q.chat_id = telegram_questions.chat_id
    AND q.message_id = CAST(telegram_questions.message_id AS TEXT))
WHERE EXISTS (
  SELECT 1 FROM questions q
  WHERE q.channel = 'telegram' AND q.chat_id = telegram_questions.chat_id
    AND q.message_id = CAST(telegram_questions.message_id AS TEXT));
UPDATE telegram_polls SET answered = 1 WHERE answered = 0 AND EXISTS (
  SELECT 1 FROM polls p WHERE p.channel = 'telegram' AND p.poll_id = telegram_polls.poll_id AND p.answered = 1);
UPDATE polls SET answered = 1 WHERE channel = 'telegram' AND answered = 0 AND EXISTS (
  SELECT 1 FROM telegram_polls t WHERE t.poll_id = polls.poll_id AND t.answered = 1);
INSERT OR IGNORE INTO kv(key, value)
  SELECT 'connector:telegram:poll:' || poll_id, chat_id || ':' || message_id FROM polls
  WHERE channel = 'telegram' AND answered = 0;
",
];

/// Latest schema version.
pub const SCHEMA_VERSION: i64 = BASELINE_VERSION + MIGRATIONS.len() as i64;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("database {path}: {message}")]
    Open { path: String, message: String },
}

impl StoreError {
    /// Whether the file is damaged or no database at all, so trying again cannot help.
    pub fn is_damaged(&self) -> bool {
        matches!(self, Self::Sqlite(e) if matches!(
            e.sqlite_error_code(),
            Some(rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt)
        ))
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
}

fn now_ms() -> i64 {
    relay_core::time::now_ms()
}

impl Store {
    /// Opens (creating) the database and migrates it to the latest version.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| StoreError::Open { path: path.display().to_string(), message: e.to_string() })?;
        }
        let conn = Connection::open(path)?;
        snapshot_before_upgrade(&conn, path)?;
        Self::init(conn)
    }

    /// A private in-memory database (tests).
    pub fn memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )?;
        migrate(&mut conn)?;
        Ok(Self { conn: Arc::new(Mutex::new(conn)) })
    }

    fn db(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn version(&self) -> Result<i64> {
        Ok(self.db().query_row("PRAGMA user_version", [], |r| r.get(0))?)
    }

    // -- kv -------------------------------------------------------------------------------------

    pub fn get_kv(&self, key: &str) -> Result<Option<String>> {
        Ok(self.db().query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0)).optional()?)
    }

    pub fn set_kv(&self, key: &str, value: &str) -> Result<()> {
        self.db().execute(
            "INSERT INTO kv(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [key, value],
        )?;
        Ok(())
    }

    /// Every key that starts with `prefix`, with its value.
    pub fn kv_with_prefix(&self, prefix: &str) -> Result<Vec<(String, String)>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT key, value FROM kv WHERE substr(key, 1, length(?1)) = ?1")?;
        let rows = stmt.query_map([prefix], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Replaces what is stored under some prefixes, all of it or nothing.
    pub fn replace_kv(&self, prefixes: &[String], rows: &[(String, String)]) -> Result<()> {
        let mut conn = self.db();
        let tx = conn.transaction()?;
        for prefix in prefixes {
            tx.execute("DELETE FROM kv WHERE substr(key, 1, length(?1)) = ?1", [prefix])?;
        }
        for (key, value) in rows {
            tx.execute("INSERT OR REPLACE INTO kv(key, value) VALUES (?1, ?2)", [key, value])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Whether a program has this database open, in whatever version: each one holds a shared lock
    /// on the file until it closes it.
    pub fn in_use(path: &Path) -> Result<bool> {
        if !path.is_file() {
            return Ok(false);
        }
        let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        conn.busy_timeout(std::time::Duration::ZERO)?;
        match conn.execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;") {
            Ok(()) => Ok(false),
            Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => Ok(true),
            Err(e) => Err(e.into()),
        }
    }

    /// The version of a database file, without changing or migrating it; `None`: no file.
    pub fn version_of(path: &Path) -> Result<Option<i64>> {
        if !path.is_file() {
            return Ok(None);
        }
        let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        Ok(Some(conn.query_row("PRAGMA user_version", [], |r| r.get(0))?))
    }

    /// Key-value state of one connector instance.
    pub fn connector_state(&self, instance: &str) -> Arc<dyn StateStore> {
        Arc::new(ConnectorState { store: self.clone(), prefix: format!("connector:{instance}:") })
    }

    // -- history --------------------------------------------------------------------------------

    /// Stores a message; a failure is logged, never returned, so sending and forwarding go on.
    pub fn record(&self, r: &HistoryRecord) {
        let attachments = serde_json::to_string(&r.attachments).unwrap_or_else(|_| "[]".into());
        let res = self.db().execute(
            "INSERT INTO history(channel, chat_id, message_id, direction, sender, sender_name, text, transcript,
               attachments, reply_to, ts) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                r.channel,
                r.chat_id,
                r.message_id,
                r.direction.as_str(),
                r.from,
                r.from_name,
                r.text,
                r.transcript,
                attachments,
                r.reply_to,
                r.ts
            ],
        );
        if let Err(e) = res {
            warn!("could not store history: {e}");
        }
    }

    /// The latest stored copy of a message, if any.
    pub fn find(&self, channel: &str, chat_id: &str, message_id: &str) -> Result<Option<HistoryRecord>> {
        Ok(self
            .db()
            .query_row(
                "SELECT * FROM history WHERE channel = ?1 AND chat_id = ?2 AND message_id = ?3 ORDER BY id DESC LIMIT 1",
                [channel, chat_id, message_id],
                row_to_record,
            )
            .optional()?)
    }

    /// Whether `sender` already answered message `reply_to` of the chat (a transcript echo sent
    /// before a restart, so the replay does not send it again).
    pub fn replied(&self, channel: &str, chat_id: &str, reply_to: &str, sender: &str) -> Result<bool> {
        Ok(self
            .db()
            .query_row(
                "SELECT 1 FROM history WHERE channel = ?1 AND chat_id = ?2 AND reply_to = ?3 AND sender = ?4
                   AND direction = 'out' LIMIT 1",
                [channel, chat_id, reply_to, sender],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    /// Replaces the text of a stored message (an edit).
    pub fn update_text(&self, channel: &str, chat_id: &str, message_id: &str, text: &str) -> Result<usize> {
        Ok(self.db().execute(
            "UPDATE history SET text = ?4 WHERE channel = ?1 AND chat_id = ?2 AND message_id = ?3",
            [channel, chat_id, message_id, text],
        )?)
    }

    /// The `limit` latest messages of a chat before the cursor, oldest first. A message id the
    /// store does not know gives an empty page.
    pub fn list(
        &self,
        channel: &str,
        chat_id: &str,
        limit: usize,
        before: Option<&Cursor>,
    ) -> Result<Vec<HistoryRecord>> {
        let db = self.db();
        let limit = limit as i64;
        let mut rows = match before {
            None => {
                let mut stmt = db.prepare(
                    "SELECT * FROM history WHERE channel = ?1 AND chat_id = ?2 ORDER BY ts DESC, id DESC LIMIT ?3",
                )?;
                stmt.query_map(params![channel, chat_id, limit], row_to_record)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            }
            Some(Cursor::Ts(ts)) => {
                let mut stmt = db.prepare(
                    "SELECT * FROM history WHERE channel = ?1 AND chat_id = ?2 AND ts < ?3
                     ORDER BY ts DESC, id DESC LIMIT ?4",
                )?;
                stmt.query_map(params![channel, chat_id, ts, limit], row_to_record)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            }
            Some(Cursor::MessageId(id)) => {
                let anchor: Option<(i64, i64)> = db
                    .query_row(
                        "SELECT id, ts FROM history WHERE channel = ?1 AND chat_id = ?2 AND message_id = ?3
                         ORDER BY id LIMIT 1",
                        [channel, chat_id, id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let Some((anchor_id, anchor_ts)) = anchor else { return Ok(Vec::new()) };
                let mut stmt = db.prepare(
                    "SELECT * FROM history WHERE channel = ?1 AND chat_id = ?2 AND (ts < ?3 OR (ts = ?3 AND id < ?4))
                     ORDER BY ts DESC, id DESC LIMIT ?5",
                )?;
                stmt.query_map(params![channel, chat_id, anchor_ts, anchor_id, limit], row_to_record)?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            }
        };
        rows.reverse();
        Ok(rows)
    }

    // -- buffer ---------------------------------------------------------------------------------

    /// Stores an inbound message until it is done with. `false` when it was already stored.
    pub fn buffer_add(&self, channel: &str, message: &Inbound) -> Result<bool> {
        let row = BufferRow { v: 2, channel: channel.to_string(), message: message.clone() };
        let json = serde_json::to_string(&row).unwrap_or_default();
        let n = self.db().execute(
            "INSERT OR IGNORE INTO relay_buffer(chat, message_id, message, created_at, attempts) VALUES (?1, ?2, ?3, ?4, 0)",
            params![buffer_chat(channel, &message.chat), buffer_id(message), json, now_ms()],
        )?;
        Ok(n > 0)
    }

    /// Counts a new attempt at a buffered message and returns the total so far.
    pub fn buffer_attempt(&self, channel: &str, message: &Inbound) -> Result<i64> {
        Ok(self
            .db()
            .query_row(
                "UPDATE relay_buffer SET attempts = attempts + 1 WHERE chat = ?1 AND message_id = ?2 RETURNING attempts",
                params![buffer_chat(channel, &message.chat), buffer_id(message)],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }

    pub fn buffer_done(&self, channel: &str, message: &Inbound) -> Result<()> {
        self.db().execute(
            "DELETE FROM relay_buffer WHERE chat = ?1 AND message_id = ?2",
            params![buffer_chat(channel, &message.chat), buffer_id(message)],
        )?;
        Ok(())
    }

    /// A processed message waiting for a webhook or new credentials has no processing failures.
    pub fn buffer_reset_attempts(&self, channel: &str, message: &Inbound) -> Result<()> {
        self.db().execute(
            "UPDATE relay_buffer SET attempts = 0 WHERE chat = ?1 AND message_id = ?2",
            params![buffer_chat(channel, &message.chat), buffer_id(message)],
        )?;
        Ok(())
    }

    /// Messages left over from a previous run, oldest first (rows of the TypeScript relay too).
    /// A row stored under another key than this build gives its message (an earlier build's key
    /// format) is moved to the current key first, so attempts and completion find it; when a row
    /// already has that key, the two merge into it with the older creation time and the higher
    /// attempt count.
    pub fn buffered(&self) -> Result<Vec<Buffered>> {
        let mut conn = self.db();
        let tx = conn.transaction()?;
        let rows = {
            let mut stmt =
                tx.prepare("SELECT rowid, chat, message_id, message FROM relay_buffer ORDER BY rowid")?;
            stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (rowid, chat, id, json) in rows {
            let Some((channel, message)) = parse_buffer_row(&json) else { continue };
            let (key_chat, key_id) = (buffer_chat(&channel, &message.chat), buffer_id(&message));
            if (key_chat.as_str(), key_id.as_str()) == (chat.as_str(), id.as_str()) {
                continue;
            }
            let merged = tx.execute(
                "UPDATE relay_buffer SET
                   attempts = MAX(attempts, (SELECT attempts FROM relay_buffer WHERE rowid = ?1)),
                   created_at = MIN(created_at, (SELECT created_at FROM relay_buffer WHERE rowid = ?1))
                 WHERE chat = ?2 AND message_id = ?3 AND rowid <> ?1",
                params![rowid, key_chat, key_id],
            )?;
            if merged > 0 {
                tx.execute("DELETE FROM relay_buffer WHERE rowid = ?1", [rowid])?;
            } else {
                tx.execute(
                    "UPDATE relay_buffer SET chat = ?2, message_id = ?3 WHERE rowid = ?1",
                    params![rowid, key_chat, key_id],
                )?;
            }
        }
        tx.commit()?;
        let mut stmt =
            conn.prepare("SELECT message, attempts FROM relay_buffer ORDER BY created_at, rowid")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|(json, attempts)| {
                let parsed = parse_buffer_row(&json);
                if parsed.is_none() {
                    warn!("skipped an unreadable buffered message");
                }
                parsed.map(|(channel, message)| Buffered { channel, message, attempts })
            })
            .collect())
    }

    // -- legacy Telegram pending rows --------------------------------------------------------------

    /// Raw Telegram messages the TypeScript relay stored before forwarding them.
    pub fn legacy_telegram_pending(&self) -> Result<Vec<(i64, String)>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT update_id, message FROM telegram_pending ORDER BY update_id")?;
        let rows =
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Copies rows of an old `telegram_pending` table (importer).
    pub fn import_legacy_pending(&self, rows: &[(i64, String, i64, i64)]) -> Result<()> {
        let db = self.db();
        for (update_id, message, attempts, created_at) in rows {
            db.execute(
                "INSERT OR IGNORE INTO telegram_pending(update_id, message, attempts, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![update_id, message, attempts, created_at],
            )?;
        }
        Ok(())
    }

    /// Copies rows of an old `relay_buffer` table (importer).
    pub fn import_legacy_buffer(&self, rows: &[(String, String, String, i64)]) -> Result<()> {
        let db = self.db();
        for (chat, message_id, message, created_at) in rows {
            db.execute(
                "INSERT OR IGNORE INTO relay_buffer(chat, message_id, message, created_at, attempts) VALUES (?1, ?2, ?3, ?4, 0)",
                params![chat, message_id, message, created_at],
            )?;
        }
        Ok(())
    }

    pub fn remove_legacy_telegram_pending(&self, update_id: i64) -> Result<()> {
        self.db().execute("DELETE FROM telegram_pending WHERE update_id = ?1", [update_id])?;
        Ok(())
    }

    // -- questions ------------------------------------------------------------------------------

    pub fn save_question(&self, q: &StoredQuestion) -> Result<()> {
        let mut conn = self.db();
        // Both tables change together or not at all.
        let db = conn.transaction()?;
        let spec = serde_json::to_string(&q.spec).unwrap_or_default();
        let answers = serde_json::to_string(&q.answers).unwrap_or_default();
        db.execute(
            "INSERT OR REPLACE INTO questions(channel, chat_id, message_id, text, spec, answers, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![q.channel, q.chat_id, q.message_id, q.text, spec, answers, now_ms()],
        )?;
        if let Some(id) = legacy_message_id(&q.channel, &q.message_id) {
            db.execute(
                "INSERT OR REPLACE INTO telegram_questions(chat_id, message_id, text, spec, answers, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![q.chat_id, id, q.text, spec, answers, now_ms()],
            )?;
        }
        db.commit()?;
        Ok(())
    }

    pub fn find_question(
        &self,
        channel: &str,
        chat_id: &str,
        message_id: &str,
    ) -> Result<Option<StoredQuestion>> {
        let row: Option<(String, String, String)> = self
            .db()
            .query_row(
                "SELECT text, spec, answers FROM questions WHERE channel = ?1 AND chat_id = ?2 AND message_id = ?3",
                [channel, chat_id, message_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        Ok(row.and_then(|(text, spec, answers)| {
            Some(StoredQuestion {
                channel: channel.into(),
                chat_id: chat_id.into(),
                message_id: message_id.into(),
                text,
                spec: serde_json::from_str(&spec).ok()?,
                answers: serde_json::from_str(&answers).ok()?,
            })
        }))
    }

    pub fn set_answers(
        &self,
        channel: &str,
        chat_id: &str,
        message_id: &str,
        answers: &Answers,
    ) -> Result<()> {
        let mut conn = self.db();
        // Both tables change together or not at all.
        let db = conn.transaction()?;
        let answers = serde_json::to_string(answers).unwrap_or_default();
        db.execute(
            "UPDATE questions SET answers = ?4 WHERE channel = ?1 AND chat_id = ?2 AND message_id = ?3",
            params![channel, chat_id, message_id, answers],
        )?;
        if let Some(id) = legacy_message_id(channel, message_id) {
            db.execute(
                "UPDATE telegram_questions SET answers = ?3 WHERE chat_id = ?1 AND message_id = ?2",
                params![chat_id, id, answers],
            )?;
        }
        db.commit()?;
        Ok(())
    }

    pub fn save_poll(&self, p: &StoredPoll) -> Result<()> {
        let mut conn = self.db();
        // Both tables change together or not at all.
        let db = conn.transaction()?;
        let options = serde_json::to_string(&p.options).unwrap_or_default();
        db.execute(
            "INSERT OR REPLACE INTO polls(channel, poll_id, chat_id, message_id, question, options, multi, answered, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)",
            params![p.channel, p.poll_id, p.chat_id, p.message_id, p.question, options, p.multi, now_ms()],
        )?;
        if let Some(id) = legacy_message_id(&p.channel, &p.message_id) {
            db.execute(
                "INSERT OR REPLACE INTO telegram_polls(poll_id, chat_id, message_id, question, options, multi, answered, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                params![p.poll_id, p.chat_id, id, p.question, options, p.multi, now_ms()],
            )?;
        }
        db.commit()?;
        Ok(())
    }

    pub fn find_poll(&self, channel: &str, poll_id: &str) -> Result<Option<StoredPoll>> {
        let row = self
            .db()
            .query_row(
                "SELECT chat_id, message_id, question, options, multi, answered FROM polls WHERE channel = ?1 AND poll_id = ?2",
                [channel, poll_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, bool>(4)?,
                        r.get::<_, bool>(5)?,
                    ))
                },
            )
            .optional()?;
        Ok(row.map(|(chat_id, message_id, question, options, multi, answered)| StoredPoll {
            channel: channel.into(),
            poll_id: poll_id.into(),
            chat_id,
            message_id,
            question,
            options: serde_json::from_str(&options).unwrap_or_default(),
            multi,
            answered,
        }))
    }

    /// Marks a poll answered; `false` when it already was (a second vote is ignored).
    pub fn mark_poll_answered(&self, channel: &str, poll_id: &str) -> Result<bool> {
        let mut conn = self.db();
        // Both tables change together or not at all.
        let db = conn.transaction()?;
        let n = db.execute(
            "UPDATE polls SET answered = 1 WHERE channel = ?1 AND poll_id = ?2 AND answered = 0",
            [channel, poll_id],
        )?;
        if channel == "telegram" {
            db.execute("UPDATE telegram_polls SET answered = 1 WHERE poll_id = ?1", [poll_id])?;
        }
        db.commit()?;
        Ok(n > 0)
    }

    /// Row counts for `/v1/status`.
    pub fn counts(&self) -> Result<(i64, i64)> {
        let db = self.db();
        let buffered = db.query_row("SELECT COUNT(*) FROM relay_buffer", [], |r| r.get(0))?;
        let history = db.query_row("SELECT COUNT(*) FROM history", [], |r| r.get(0))?;
        Ok((buffered, history))
    }
}

/// The previous relay's own question and poll tables (Telegram only, integer message ids) are
/// kept in step with the new ones, so a rollback onto the same database sees the answers given
/// and the questions asked since the upgrade.
fn legacy_message_id(channel: &str, message_id: &str) -> Option<i64> {
    if channel == "telegram" { message_id.parse().ok() } else { None }
}

/// Before an existing database is migrated, a copy of it is kept next to it
/// (`relay.db.v<version>.bak`), so a rollback to the relay that wrote it can start from it.
fn snapshot_before_upgrade(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version == 0 || version >= SCHEMA_VERSION {
        return Ok(());
    }
    let backup = PathBuf::from(format!("{}.v{version}.bak", path.display()));
    if !backup.exists() {
        conn.execute("VACUUM INTO ?1", [backup.to_string_lossy()])?;
        warn!("upgrading {} from schema {version}; a copy is kept at {}", path.display(), backup.display());
    }
    Ok(())
}

fn migrate(conn: &mut Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version == 0 {
        step(conn, BASELINE, BASELINE_VERSION)?;
    }
    let start = (version.max(BASELINE_VERSION) - BASELINE_VERSION) as usize;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(start) {
        step(conn, sql, BASELINE_VERSION + i as i64 + 1)?;
    }
    Ok(())
}

fn step(conn: &mut Connection, sql: &str, version: i64) -> Result<()> {
    let tx = conn.transaction()?;
    tx.execute_batch(sql)?;
    tx.execute_batch(&format!("PRAGMA user_version = {version}"))?;
    tx.commit()?;
    Ok(())
}

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<HistoryRecord> {
    let attachments: String = row.get("attachments")?;
    let direction: String = row.get("direction")?;
    Ok(HistoryRecord {
        channel: row.get("channel")?,
        chat_id: row.get("chat_id")?,
        message_id: row.get("message_id")?,
        direction: if direction == "out" { Direction::Out } else { Direction::In },
        from: row.get("sender")?,
        from_name: row.get("sender_name")?,
        text: row.get("text")?,
        transcript: row.get("transcript")?,
        attachments: serde_json::from_str::<Vec<serde_json::Value>>(&attachments)
            .map(|v| v.into_iter().filter_map(|p| p.as_str().map(String::from)).collect())
            .unwrap_or_default(),
        reply_to: row.get("reply_to")?,
        ts: row.get("ts")?,
    })
}

struct ConnectorState {
    store: Store,
    prefix: String,
}

impl StateStore for ConnectorState {
    fn get(&self, key: &str) -> Option<String> {
        self.store.get_kv(&format!("{}{key}", self.prefix)).ok().flatten()
    }

    fn set(&self, key: &str, value: &str) {
        if let Err(e) = self.store.set_kv(&format!("{}{key}", self.prefix), value) {
            warn!("could not store connector state: {e}");
        }
    }
}

/// A message waiting in the buffer.
#[derive(Debug, Clone, PartialEq)]
pub struct Buffered {
    pub channel: String,
    pub message: Inbound,
    pub attempts: i64,
}

#[derive(Serialize, Deserialize)]
struct BufferRow {
    v: u32,
    channel: String,
    message: Inbound,
}

/// The buffer's chat column: as the TypeScript relay keyed it for its two channels.
fn buffer_chat(channel: &str, chat: &str) -> String {
    match channel {
        "whatsapp" => chat.to_string(),
        "telegram" => format!("tg:{chat}"),
        other => format!("{other}:{chat}"),
    }
}

/// Edits and deletes reuse the original message id: keep them apart from the message itself.
/// A message's identity in the buffer and in the relay's dedupe: edits and deletes reuse the
/// original id, so they are told apart (an edit by its new text too, as two edits can share a
/// timestamp second).
pub fn buffer_id(message: &Inbound) -> String {
    if message.deleted {
        format!("{}#deleted", message.id)
    } else if message.edited {
        // FNV-1a: stable across runs and platforms.
        let hash = message
            .text
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3));
        format!("{}#edit:{}:{hash:016x}", message.id, message.ts)
    } else {
        message.id.clone()
    }
}

/// The TypeScript relay's buffered WhatsApp message.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyInbound {
    id: String,
    chat: String,
    sender: String,
    sender_name: Option<String>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    kind: MessageKind,
    timestamp: i64,
    quoted_id: Option<String>,
    quoted_text: Option<String>,
    quoted_from: Option<String>,
    media: Option<LegacyMedia>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyMedia {
    path: Option<String>,
    mime: String,
    file_name: Option<String>,
    seconds: Option<u32>,
    voice: Option<bool>,
    error: Option<String>,
}

fn strip_tg(id: &str) -> String {
    id.strip_prefix("tg:").or_else(|| id.strip_prefix("tg-")).unwrap_or(id).to_string()
}

fn parse_buffer_row(json: &str) -> Option<(String, Inbound)> {
    if let Ok(row) = serde_json::from_str::<BufferRow>(json) {
        return Some((row.channel, row.message));
    }
    let old: LegacyInbound = serde_json::from_str(json).ok()?;
    let channel = if old.chat.starts_with("tg:") { "telegram" } else { "whatsapp" };
    let mut m = Inbound::new(strip_tg(&old.id), strip_tg(&old.chat), old.sender, old.timestamp);
    m.sender_name = old.sender_name;
    m.text = old.text;
    m.kind = old.kind;
    m.quoted = old.quoted_id.map(|id| {
        let mut q = Quoted::new(strip_tg(&id));
        q.text = old.quoted_text;
        q.from = old.quoted_from;
        q
    });
    m.media = old.media.map(|lm| {
        let mut media = Media::new(lm.mime);
        media.path = lm.path;
        media.file_name = lm.file_name;
        media.seconds = lm.seconds;
        media.voice = lm.voice.unwrap_or(false);
        media.error = lm.error;
        media
    });
    Some((channel.to_string(), m))
}

/// A question sent with buttons.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredQuestion {
    pub channel: String,
    pub chat_id: String,
    pub message_id: String,
    /// The text the question was sent with (before any answer was appended).
    pub text: String,
    pub spec: ButtonSpec,
    pub answers: Answers,
}

/// A native poll.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredPoll {
    pub channel: String,
    pub poll_id: String,
    pub chat_id: String,
    pub message_id: String,
    pub question: String,
    pub options: Vec<String>,
    pub multi: bool,
    pub answered: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use relay_core::questions::{DEFAULT_ALL_LABEL, initial_answers, parse_buttons};

    fn rec(id: &str, ts: i64) -> HistoryRecord {
        HistoryRecord {
            channel: "telegram".into(),
            chat_id: "42".into(),
            message_id: Some(id.into()),
            direction: Direction::In,
            from: "owner".into(),
            text: format!("m{id}"),
            attachments: vec!["/i/a.ogg".into()],
            ts,
            ..Default::default()
        }
    }

    #[test]
    fn says_whether_a_program_has_a_database_open() {
        let dir = std::env::temp_dir().join(format!("relay-store-in-use-{}", std::process::id()));
        let file = dir.join("relay.db");
        assert!(!Store::in_use(&file).unwrap());
        let store = Store::open(&file).unwrap();
        assert!(Store::in_use(&file).unwrap());
        store.set_kv("a", "1").unwrap();
        assert!(Store::in_use(&file).unwrap());
        drop(store);
        assert!(!Store::in_use(&file).unwrap());
        assert_eq!(Store::open(&file).unwrap().get_kv("a").unwrap().as_deref(), Some("1"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn creates_and_migrates_a_new_database() {
        let s = Store::memory().unwrap();
        assert_eq!(s.version().unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn migrates_a_database_of_the_typescript_relay() {
        let dir = std::env::temp_dir().join(format!("relay-store-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("relay.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(BASELINE).unwrap();
            conn.execute_batch("PRAGMA user_version = 1").unwrap();
            conn.execute("INSERT INTO kv VALUES ('telegram_offset', '777')", []).unwrap();
            conn.execute(
                "INSERT INTO telegram_questions VALUES ('42', 118, 'Deploy?', ?1, '[null]', 1)",
                [r#"{"questions":[{"text":"Deploy?","options":[{"label":"Yes","recommended":true}]}]}"#],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO telegram_polls VALUES ('p1', '42', 120, 'Where?', '[\"a\",\"b\"]', 0, 0, 1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO relay_buffer VALUES ('15551234567@s.whatsapp.net', 'ABC', ?1, 1)",
                [r#"{"id":"ABC","chat":"15551234567@s.whatsapp.net","sender":"15551234567","text":"hi","kind":"text","timestamp":1700000000,"quotedId":"Q1","quotedFrom":"bot"}"#],
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.version().unwrap(), SCHEMA_VERSION);
        assert_eq!(s.connector_state("telegram").get("offset").as_deref(), Some("777"));
        // Rollback stays possible: a pre-upgrade copy, and the legacy tables are kept.
        let backup = Connection::open(dir.join("relay.db.v1.bak")).unwrap();
        let v: i64 = backup.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, 1);
        let legacy: i64 =
            s.db().query_row("SELECT COUNT(*) FROM telegram_questions", [], |r| r.get(0)).unwrap();
        assert_eq!(legacy, 1);
        // Open polls can still be closed by the Telegram connector.
        assert_eq!(s.connector_state("telegram").get("poll:p1").as_deref(), Some("42:120"));
        drop(backup);
        let q = s.find_question("telegram", "42", "118").unwrap().unwrap();
        assert_eq!(q.answers, vec![None]);
        let p = s.find_poll("telegram", "p1").unwrap().unwrap();
        assert_eq!(p.message_id, "120");
        assert_eq!(p.options, vec!["a", "b"]);
        // What happens after the upgrade reaches the legacy tables too, so a rollback onto the
        // same database sees answered questions and closed polls, and the questions asked since.
        s.set_answers("telegram", "42", "118", &vec![Some(0)]).unwrap();
        s.mark_poll_answered("telegram", "p1").unwrap();
        let asked_later = StoredQuestion {
            channel: "telegram".into(),
            chat_id: "42".into(),
            message_id: "130".into(),
            text: "Merge?".into(),
            spec: q.spec.clone(),
            answers: vec![None],
        };
        s.save_question(&asked_later).unwrap();
        s.save_poll(&StoredPoll {
            channel: "telegram".into(),
            poll_id: "p2".into(),
            chat_id: "42".into(),
            message_id: "131".into(),
            question: "When?".into(),
            options: vec!["now".into(), "later".into()],
            multi: false,
            answered: false,
        })
        .unwrap();
        let legacy_answers: String = s
            .db()
            .query_row(
                "SELECT answers FROM telegram_questions WHERE chat_id = '42' AND message_id = 118",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(legacy_answers, "[0]");
        let legacy_closed: bool = s
            .db()
            .query_row("SELECT answered FROM telegram_polls WHERE poll_id = 'p1'", [], |r| r.get(0))
            .unwrap();
        assert!(legacy_closed);
        let later: i64 = s
            .db()
            .query_row(
                "SELECT (SELECT COUNT(*) FROM telegram_questions WHERE message_id = 130)
                      + (SELECT COUNT(*) FROM telegram_polls WHERE poll_id = 'p2')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(later, 2);
        // Other channels and non-numeric ids stay out of the Telegram-only legacy tables.
        let mut wa = asked_later.clone();
        wa.channel = "whatsapp".into();
        wa.message_id = "3EB0".into();
        s.save_question(&wa).unwrap();
        let legacy: i64 =
            s.db().query_row("SELECT COUNT(*) FROM telegram_questions", [], |r| r.get(0)).unwrap();
        assert_eq!(legacy, 2);
        let buffered = s.buffered().unwrap();
        assert_eq!(buffered.len(), 1);
        assert_eq!(buffered[0].channel, "whatsapp");
        assert_eq!(buffered[0].message.quoted.as_ref().unwrap().from.as_deref(), Some("bot"));
        // The legacy row is done with under its old key.
        s.buffer_done("whatsapp", &buffered[0].message).unwrap();
        assert!(s.buffered().unwrap().is_empty());
        drop(s);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_pages_and_finds() {
        let s = Store::memory().unwrap();
        for (i, ts) in [(1, 100), (2, 200), (3, 200), (4, 300)] {
            s.record(&rec(&i.to_string(), ts));
        }
        let ids = |v: Vec<HistoryRecord>| v.into_iter().map(|r| r.message_id.unwrap()).collect::<Vec<_>>();
        assert_eq!(ids(s.list("telegram", "42", 2, None).unwrap()), vec!["3", "4"]);
        assert_eq!(ids(s.list("telegram", "42", 10, Some(&Cursor::Ts(300))).unwrap()), vec!["1", "2", "3"]);
        assert_eq!(
            ids(s.list("telegram", "42", 10, Some(&Cursor::MessageId("3".into()))).unwrap()),
            vec!["1", "2"]
        );
        assert!(s.list("telegram", "42", 10, Some(&Cursor::MessageId("x".into()))).unwrap().is_empty());
        let found = s.find("telegram", "42", "2").unwrap().unwrap();
        assert_eq!(found.attachments, vec!["/i/a.ogg"]);
        s.update_text("telegram", "42", "2", "edited").unwrap();
        assert_eq!(s.find("telegram", "42", "2").unwrap().unwrap().text, "edited");
    }

    #[test]
    fn stale_legacy_rows_take_the_new_tables_state_on_upgrade() {
        // Schema 2 as an earlier build left it: legacy tables kept, but answers given since were
        // written to the new tables only.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(BASELINE).unwrap();
        conn.execute(
            "INSERT INTO telegram_questions VALUES ('42', 118, 'Deploy?', ?1, '[null]', 1)",
            [r#"{"questions":[{"text":"Deploy?","options":[{"label":"Yes","recommended":true}]}]}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO telegram_polls VALUES ('p1', '42', 120, 'Where?', '[\"a\",\"b\"]', 0, 0, 1)",
            [],
        )
        .unwrap();
        conn.execute_batch(MIGRATIONS[0]).unwrap();
        conn.execute_batch(
            "UPDATE questions SET answers = '[0]';
             UPDATE polls SET answered = 1;
             PRAGMA user_version = 2;",
        )
        .unwrap();
        let s = Store::init(conn).unwrap();
        let (answers, answered): (String, bool) = s
            .db()
            .query_row(
                "SELECT (SELECT answers FROM telegram_questions WHERE message_id = 118),
                        (SELECT answered FROM telegram_polls WHERE poll_id = 'p1')",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(answers, "[0]", "the legacy question kept its stale answers");
        assert!(answered, "the legacy poll stayed open after the new relay closed it");
    }

    #[test]
    fn a_schema_2_database_without_the_legacy_tables_gets_them_back() {
        // What an earlier build of this relay left: schema 2 with the legacy tables dropped.
        let dir = std::env::temp_dir().join(format!("relay-store-v2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("relay.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(BASELINE).unwrap();
            conn.execute_batch(MIGRATIONS[0]).unwrap();
            conn.execute_batch(
                "DROP TABLE telegram_questions; DROP TABLE telegram_polls; PRAGMA user_version = 2;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO questions VALUES ('telegram', '42', '118', 'Deploy?', ?1, '[null]', 1)",
                [r#"{"questions":[{"text":"Deploy?","options":[{"label":"Yes","recommended":true}]}]}"#],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO polls VALUES ('telegram', 'p1', '42', '120', 'Where?', '[\"a\",\"b\"]', 0, 0, 1)",
                [],
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        // The vote is recorded in both places (it used to be marked answered, then fail).
        assert!(s.mark_poll_answered("telegram", "p1").unwrap());
        s.set_answers("telegram", "42", "118", &vec![Some(0)]).unwrap();
        let (answered, answers): (bool, String) = s
            .db()
            .query_row(
                "SELECT (SELECT answered FROM telegram_polls WHERE poll_id = 'p1'),
                        (SELECT answers FROM telegram_questions WHERE message_id = 118)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(answered);
        assert_eq!(answers, "[0]");

        // Both writes of one change happen together: when the second fails, the first is undone.
        s.db().execute_batch("DROP TABLE telegram_polls").unwrap();
        s.save_poll(&StoredPoll {
            channel: "telegram".into(),
            poll_id: "p2".into(),
            chat_id: "42".into(),
            message_id: "121".into(),
            question: "When?".into(),
            options: vec!["now".into(), "later".into()],
            multi: false,
            answered: false,
        })
        .unwrap_err();
        assert!(s.find_poll("telegram", "p2").unwrap().is_none(), "half of a failed write stayed");
        drop(s);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rows_under_an_older_and_the_current_key_merge_keeping_the_attempts() {
        let mut edit = Inbound::new("5", "42", "42", 1);
        edit.edited = true;
        edit.text = "edited".into();
        let json =
            serde_json::to_string(&BufferRow { v: 2, channel: "telegram".into(), message: edit.clone() })
                .unwrap();
        let current = buffer_id(&edit);
        for old_first in [true, false] {
            let s = Store::memory().unwrap();
            let insert = |id: &str, created: i64, attempts: i64| {
                s.db()
                    .execute(
                        "INSERT INTO relay_buffer(chat, message_id, message, created_at, attempts) VALUES ('tg:42', ?1, ?2, ?3, ?4)",
                        params![id, json, created, attempts],
                    )
                    .unwrap();
            };
            if old_first {
                insert("5#edit:1", 10, 1);
                insert(&current, 20, 2);
            } else {
                insert(&current, 20, 2);
                insert("5#edit:1", 10, 1);
            }
            let rows = s.buffered().unwrap();
            assert_eq!(rows.len(), 1, "old_first={old_first}");
            assert_eq!(rows[0].attempts, 2, "the higher attempt count was lost (old_first={old_first})");
            let (n, created): (i64, i64) = s
                .db()
                .query_row("SELECT COUNT(*), MIN(created_at) FROM relay_buffer", [], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .unwrap();
            assert_eq!((n, created), (1, 10), "old_first={old_first}");
        }
    }

    #[test]
    fn a_row_kept_under_an_older_key_is_still_done_with() {
        // An edit buffered by an earlier build, whose key had no text hash.
        let s = Store::memory().unwrap();
        let mut edit = Inbound::new("5", "42", "42", 1);
        edit.edited = true;
        edit.text = "edited".into();
        let json =
            serde_json::to_string(&BufferRow { v: 2, channel: "telegram".into(), message: edit.clone() })
                .unwrap();
        s.db()
            .execute(
                "INSERT INTO relay_buffer(chat, message_id, message, created_at, attempts) VALUES ('tg:42', '5#edit:1', ?1, 1, 0)",
                [json],
            )
            .unwrap();
        let rows = s.buffered().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(s.buffer_attempt("telegram", &rows[0].message).unwrap(), 1, "attempts not counted");
        s.buffer_done("telegram", &rows[0].message).unwrap();
        assert!(s.buffered().unwrap().is_empty(), "the row would be replayed on every start");
    }

    #[test]
    fn buffer_counts_attempts_and_keeps_edits_apart() {
        let s = Store::memory().unwrap();
        let m = Inbound::new("5", "42", "42", 1);
        assert!(s.buffer_add("telegram", &m).unwrap());
        assert!(!s.buffer_add("telegram", &m).unwrap());
        let mut edit = m.clone();
        edit.edited = true;
        assert!(s.buffer_add("telegram", &edit).unwrap());
        // A second edit in the same second is a different event.
        let mut again = edit.clone();
        again.text = "edited twice".into();
        assert_ne!(buffer_id(&edit), buffer_id(&again));
        assert_eq!(s.buffer_attempt("telegram", &m).unwrap(), 1);
        assert_eq!(s.buffer_attempt("telegram", &m).unwrap(), 2);
        let all = s.buffered().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].attempts, 2);
        s.buffer_done("telegram", &m).unwrap();
        assert_eq!(s.buffered().unwrap().len(), 1);
    }

    #[test]
    fn questions_and_polls() {
        let s = Store::memory().unwrap();
        let spec = parse_buttons(&serde_json::json!("Deploy?:Yes*|No"), DEFAULT_ALL_LABEL).unwrap();
        let q = StoredQuestion {
            channel: "telegram".into(),
            chat_id: "42".into(),
            message_id: "118".into(),
            text: "Deploy?".into(),
            answers: initial_answers(&spec),
            spec,
        };
        s.save_question(&q).unwrap();
        s.set_answers("telegram", "42", "118", &vec![Some(0)]).unwrap();
        assert_eq!(s.find_question("telegram", "42", "118").unwrap().unwrap().answers, vec![Some(0)]);
        assert!(s.find_question("telegram", "42", "119").unwrap().is_none());
        let p = StoredPoll {
            channel: "telegram".into(),
            poll_id: "p".into(),
            chat_id: "42".into(),
            message_id: "5".into(),
            question: "Q".into(),
            options: vec!["a".into(), "b".into()],
            multi: true,
            answered: false,
        };
        s.save_poll(&p).unwrap();
        assert!(s.find_poll("telegram", "p").unwrap().unwrap().multi);
        assert!(s.mark_poll_answered("telegram", "p").unwrap());
        assert!(!s.mark_poll_answered("telegram", "p").unwrap());
    }
}
