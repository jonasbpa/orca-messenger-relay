//! `orca-relay import`: moves a relay of the previous (TypeScript) generation to this one.
//! The old database is opened read-only and copied (history, questions, polls, the Telegram
//! offset, messages still waiting); its `.env` becomes a `relay.toml` with the same port, tokens,
//! webhook and allowlists. Secrets go file to file and are never printed.
//!
//! Older setups may use another variable prefix (`<PREFIX>_API_TOKEN`) and other sender labels
//! in the history; both are detected or can be given.

use std::path::{Path, PathBuf};
use std::time::Duration;

use clap::Args;
use relay_core::history::{Direction, HistoryRecord};
use relay_server::config::{Env, merge_dotenv};
use relay_store::{Store, StoredPoll, StoredQuestion};
use rusqlite::{Connection, OpenFlags, OptionalExtension};

use crate::Global;
use crate::init::write_private;

#[derive(Args)]
pub struct ImportArgs {
    /// The old relay's data folder (holds its SQLite database).
    #[arg(long)]
    pub from_dir: PathBuf,
    /// Database file name inside --from-dir (default: relay.db, or the only *.db there).
    #[arg(long)]
    pub db: Option<String>,
    /// The old relay's .env file.
    #[arg(long)]
    pub env: Option<PathBuf>,
    /// Variable prefix of that .env (default: detected; RELAY when unsure).
    #[arg(long)]
    pub env_prefix: Option<String>,
    /// History sender value the old relay used for the bot (default: detected).
    #[arg(long)]
    pub legacy_bot_label: Option<String>,
    /// History sender value the old relay used for its own messages (default: detected).
    #[arg(long)]
    pub legacy_relay_label: Option<String>,
    /// New state folder (database, inbox, logs).
    #[arg(long)]
    pub to: PathBuf,
    /// Where to write the new relay.toml (default: <to>/relay.toml).
    #[arg(long)]
    pub config_out: Option<PathBuf>,
    /// Keep writing the old sender labels to the bot (until its skill is updated).
    #[arg(long)]
    pub keep_labels: bool,
    /// Do not check whether the old relay is still running.
    #[arg(long)]
    pub skip_running_check: bool,
    /// Overwrite an existing database or config at the destination.
    #[arg(long)]
    pub force: bool,
}

#[derive(Args)]
pub struct ExportOffsetArgs {
    /// The old relay's database, to write the current Telegram offset into.
    #[arg(long)]
    pub to: PathBuf,
    /// The kv key holding the offset there.
    #[arg(long, default_value = "telegram_offset")]
    pub key: String,
}

/// Known setting names (without prefix) and where they go.
const SETTINGS: &[&str] = &[
    "HOST",
    "PORT",
    "STATE_DIR",
    "BOT_NAME",
    "WHATSAPP_ENABLED",
    "TRANSCRIPT_ECHO",
    "DEBOUNCE_MS",
    "DEBOUNCE_MAX_WAIT_MS",
    "ANSWER_DEBOUNCE_MS",
    "ANSWER_DEBOUNCE_MAX_WAIT_MS",
    "WEBHOOK_URL",
    "WEBHOOK_TOKEN",
    "API_TOKEN",
    "INBOX_DIR",
    "FFMPEG_BIN",
    "WHISPER_BIN",
    "WHISPER_MODEL",
    "WHISPER_LANG",
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_ALL_LABEL",
    "TELEGRAM_API_URL",
    "TELEGRAM_ALLOWED_USERS",
    "ALLOWED_NUMBERS",
    "WA_DB",
];

/// The prefix whose `_API_TOKEN` or `_TELEGRAM_BOT_TOKEN` is set.
pub fn detect_prefix(env: &Env) -> String {
    let mut found: Vec<String> = env
        .keys()
        .filter_map(|k| {
            k.strip_suffix("_API_TOKEN").or_else(|| k.strip_suffix("_TELEGRAM_BOT_TOKEN")).map(String::from)
        })
        .filter(|p| {
            !p.is_empty() && p.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        })
        .collect();
    found.sort();
    found.dedup();
    if found.iter().any(|p| p == "RELAY") || found.is_empty() { "RELAY".into() } else { found[0].clone() }
}

/// Settings of the old .env under their current `RELAY_*` names.
pub fn normalize_env(env: &Env, prefix: &str) -> Env {
    SETTINGS
        .iter()
        .filter_map(|name| env.get(&format!("{prefix}_{name}")).map(|v| (format!("RELAY_{name}"), v.clone())))
        .collect()
}

fn toml_str(s: &str) -> String {
    toml::Value::String(s.to_string()).to_string()
}

fn csv(v: Option<&String>) -> Vec<String> {
    v.map(|s| s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect())
        .unwrap_or_default()
}

fn list(items: &[String]) -> String {
    format!("[{}]", items.iter().map(|i| toml_str(i)).collect::<Vec<_>>().join(", "))
}

/// The new relay.toml for the old settings.
pub fn render_config(env: &Env, state_dir: &Path, labels: Option<(&str, &str)>) -> String {
    let get = |k: &str| env.get(&format!("RELAY_{k}")).filter(|v| !v.trim().is_empty());
    let mut out =
        String::from("# Imported by `orca-relay import`. Keep this file private: it holds tokens.\n\n");
    if let Some(n) = get("BOT_NAME") {
        out.push_str(&format!("bot_name = {}\n", toml_str(n)));
    }
    out.push_str(&format!("state_dir = {}\n\n[api]\n", toml_str(&state_dir.display().to_string())));
    let host = get("HOST").map_or("127.0.0.1", String::as_str);
    let host = if host == "localhost" { "127.0.0.1" } else { host };
    let port = get("PORT").map_or("7780", String::as_str);
    let listen = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
    out.push_str(&format!("listen = {}\n", toml_str(&listen)));
    if let Some(t) = get("API_TOKEN") {
        out.push_str(&format!("token = {}\n", toml_str(t)));
    }
    out.push_str("\n[webhook]\n");
    if let Some(u) = get("WEBHOOK_URL") {
        out.push_str(&format!("url = {}\n", toml_str(u)));
    }
    if let Some(t) = get("WEBHOOK_TOKEN") {
        out.push_str(&format!("token = {}\n", toml_str(t)));
    }
    if let Some((bot, relay)) = labels {
        out.push_str(&format!("bot_label = {}\nrelay_label = {}\n", toml_str(bot), toml_str(relay)));
    }
    let ms = |k: &str| get(k).and_then(|v| v.parse::<u64>().ok());
    let debounce: Vec<String> = [
        ("quiet_ms", ms("DEBOUNCE_MS")),
        ("max_wait_ms", ms("DEBOUNCE_MAX_WAIT_MS")),
        ("answer_quiet_ms", ms("ANSWER_DEBOUNCE_MS")),
        ("answer_max_wait_ms", ms("ANSWER_DEBOUNCE_MAX_WAIT_MS")),
    ]
    .into_iter()
    .filter_map(|(k, v)| v.map(|v| format!("{k} = {v}")))
    .collect();
    if !debounce.is_empty() {
        out.push_str(&format!("\n[debounce]\n{}\n", debounce.join("\n")));
    }
    out.push_str("\n[transcription]\n");
    for (key, var) in [
        ("ffmpeg", "FFMPEG_BIN"),
        ("whisper", "WHISPER_BIN"),
        ("model", "WHISPER_MODEL"),
        ("language", "WHISPER_LANG"),
    ] {
        if let Some(v) = get(var) {
            out.push_str(&format!("{key} = {}\n", toml_str(v)));
        }
    }
    if let Some(e) = get("TRANSCRIPT_ECHO") {
        let on = !matches!(e.trim().to_ascii_lowercase().as_str(), "false" | "0" | "no" | "off");
        out.push_str(&format!("echo = {on}\n"));
    }
    if let Some(l) = get("TELEGRAM_ALL_LABEL") {
        out.push_str(&format!("\n[questions]\nall_label = {}\n", toml_str(l)));
    }
    if let Some(token) = get("TELEGRAM_BOT_TOKEN") {
        out.push_str("\n[[connector]]\nid = \"telegram\"\nkind = \"telegram\"\n[connector.settings]\n");
        out.push_str(&format!(
            "token = {}\nallowed = {}\n",
            toml_str(token),
            list(&csv(get("TELEGRAM_ALLOWED_USERS")))
        ));
        if let Some(u) = get("TELEGRAM_API_URL") {
            out.push_str(&format!("apiUrl = {}\n", toml_str(u)));
        }
    }
    let whatsapp_on = get("WHATSAPP_ENABLED")
        .is_none_or(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "false" | "0" | "no" | "off"));
    let numbers: Vec<String> = csv(get("ALLOWED_NUMBERS"))
        .iter()
        .map(|n| n.chars().filter(char::is_ascii_digit).collect())
        .collect();
    if whatsapp_on && !numbers.is_empty() {
        out.push_str("\n[[connector]]\nid = \"whatsapp\"\nkind = \"external\"\nchannel = \"whatsapp\"\ncommand = [\"whatsmeow-connector\"]\n");
        out.push_str(&format!("[connector.settings]\nallowed = {}\n", list(&numbers)));
        if let Some(db) = get("WA_DB") {
            out.push_str(&format!("db = {}\n", toml_str(db)));
        }
    }
    out
}

fn find_db(dir: &Path, name: Option<&str>) -> anyhow::Result<PathBuf> {
    if let Some(n) = name {
        return Ok(dir.join(n));
    }
    if dir.join("relay.db").is_file() {
        return Ok(dir.join("relay.db"));
    }
    let dbs: Vec<PathBuf> = std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.extension().is_some_and(|e| e == "db")
                && !p.file_name().is_some_and(|n| n.to_string_lossy().contains("whatsapp"))
        })
        .collect();
    match dbs.as_slice() {
        [one] => Ok(one.clone()),
        [] => anyhow::bail!("no database in {}", dir.display()),
        _ => anyhow::bail!("several databases in {}; pass --db", dir.display()),
    }
}

fn has_table(conn: &Connection, table: &str) -> bool {
    conn.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1", [table], |_| Ok(()))
        .optional()
        .ok()
        .flatten()
        .is_some()
}

/// Sender values of the bot and the relay in the old history.
pub fn detect_labels(conn: &Connection) -> (String, String) {
    let mut bot = "bot".to_string();
    let mut relay = "relay".to_string();
    if let Ok(mut stmt) = conn.prepare("SELECT DISTINCT sender FROM history WHERE direction = 'out'") {
        let values: Vec<String> =
            stmt.query_map([], |r| r.get(0)).map(|r| r.filter_map(Result::ok).collect()).unwrap_or_default();
        for v in values {
            match v.as_str() {
                "bot" | "relay" | "owner" => {}
                s if s.ends_with("-relay") || s.ends_with("_relay") => relay = s.to_string(),
                s => bot = s.to_string(),
            }
        }
    }
    (bot, relay)
}

pub struct Counts {
    pub history: usize,
    pub questions: usize,
    pub polls: usize,
    pub pending: usize,
    pub buffered: usize,
    pub offset: bool,
}

/// Copies the old database into a new store.
pub fn copy_database(
    old: &Connection,
    store: &Store,
    bot_label: &str,
    relay_label: &str,
) -> anyhow::Result<Counts> {
    let mut counts = Counts { history: 0, questions: 0, polls: 0, pending: 0, buffered: 0, offset: false };
    if has_table(old, "history") {
        let mut stmt = old.prepare(
            "SELECT channel, chat_id, message_id, direction, sender, sender_name, text, transcript, attachments, reply_to, ts
             FROM history ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, Option<String>>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, Option<String>>(9)?,
                r.get::<_, i64>(10)?,
            ))
        })?;
        for row in rows {
            let (
                channel,
                chat_id,
                message_id,
                direction,
                sender,
                sender_name,
                text,
                transcript,
                attachments,
                reply_to,
                ts,
            ) = row?;
            let from = if sender == bot_label {
                "bot".to_string()
            } else if sender == relay_label {
                "relay".to_string()
            } else {
                sender
            };
            store.record(&HistoryRecord {
                channel,
                chat_id,
                message_id,
                direction: if direction == "out" { Direction::Out } else { Direction::In },
                from,
                from_name: sender_name,
                text,
                transcript,
                attachments: serde_json::from_str(&attachments).unwrap_or_default(),
                reply_to,
                ts,
            });
            counts.history += 1;
        }
    }
    if has_table(old, "telegram_questions") {
        let mut stmt =
            old.prepare("SELECT chat_id, message_id, text, spec, answers FROM telegram_questions")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;
        for row in rows {
            let (chat_id, message_id, text, spec, answers) = row?;
            let (Ok(spec), Ok(answers)) = (serde_json::from_str(&spec), serde_json::from_str(&answers))
            else {
                continue;
            };
            store.save_question(&StoredQuestion {
                channel: "telegram".into(),
                chat_id,
                message_id: message_id.to_string(),
                text,
                spec,
                answers,
            })?;
            counts.questions += 1;
        }
    }
    if has_table(old, "telegram_polls") {
        let mut stmt = old.prepare(
            "SELECT poll_id, chat_id, message_id, question, options, multi, answered FROM telegram_polls",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, bool>(5)?,
                r.get::<_, bool>(6)?,
            ))
        })?;
        for row in rows {
            let (poll_id, chat_id, message_id, question, options, multi, answered) = row?;
            let poll = StoredPoll {
                channel: "telegram".into(),
                poll_id: poll_id.clone(),
                chat_id: chat_id.clone(),
                message_id: message_id.to_string(),
                question,
                options: serde_json::from_str(&options).unwrap_or_default(),
                multi,
                answered,
            };
            store.save_poll(&poll)?;
            if answered {
                store.mark_poll_answered("telegram", &poll_id)?;
            }
            // The Telegram connector closes a poll by its chat and message id.
            store
                .connector_state("telegram")
                .set(&format!("poll:{poll_id}"), &format!("{chat_id}:{message_id}"));
            counts.polls += 1;
        }
    }
    if has_table(old, "kv") {
        let offset: Option<String> = old
            .query_row("SELECT value FROM kv WHERE key = 'telegram_offset'", [], |r| r.get(0))
            .optional()?;
        if let Some(o) = offset {
            store.connector_state("telegram").set("offset", &o);
            counts.offset = true;
        }
    }
    if has_table(old, "telegram_pending") {
        let mut stmt =
            old.prepare("SELECT update_id, message, attempts, created_at FROM telegram_pending")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?))
        })?;
        let pending: Vec<_> = rows.collect::<Result<_, _>>()?;
        store.import_legacy_pending(&pending)?;
        counts.pending = pending.len();
    }
    if has_table(old, "relay_buffer") {
        let mut stmt = old.prepare("SELECT chat, message_id, message, created_at FROM relay_buffer")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?))
        })?;
        let buffered: Vec<_> = rows.collect::<Result<_, _>>()?;
        store.import_legacy_buffer(&buffered)?;
        counts.buffered = buffered.len();
    }
    Ok(counts)
}

/// What an import reads and where it writes.
pub struct Plan {
    pub source: PathBuf,
    pub to: PathBuf,
    pub config_out: PathBuf,
    pub force: bool,
    pub bot_label: Option<String>,
    pub relay_label: Option<String>,
    pub keep_labels: bool,
}

pub struct Imported {
    pub counts: Counts,
    pub bot: String,
    pub relay: String,
    pub labels: bool,
}

/// A path's identity: canonical when it exists, else its canonical folder plus its name.
fn identity(path: &Path) -> PathBuf {
    if let Ok(p) = std::fs::canonicalize(path) {
        return p;
    }
    match (path.parent(), path.file_name()) {
        (Some(dir), Some(name)) => {
            let dir = if dir.as_os_str().is_empty() { Path::new(".") } else { dir };
            std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()).join(name)
        }
        _ => path.to_path_buf(),
    }
}

fn sqlite_sidecars(db: &Path) -> [PathBuf; 3] {
    let s = db.as_os_str().to_string_lossy();
    [db.to_path_buf(), PathBuf::from(format!("{s}-wal")), PathBuf::from(format!("{s}-shm"))]
}

fn remove_db(db: &Path) -> std::io::Result<()> {
    for f in sqlite_sidecars(db) {
        match std::fs::remove_file(&f) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

/// Copies the old database into a staged new one and writes a staged config; both replace the
/// destination only once everything succeeded. The source is opened read-only and must not be
/// (an alias of) the destination database or config.
pub fn import_files(plan: &Plan, env: &Env) -> anyhow::Result<Imported> {
    std::fs::create_dir_all(&plan.to)?;
    let new_db = plan.to.join("relay.db");
    let source = identity(&plan.source);
    if source == identity(&new_db) || source == identity(&plan.config_out) {
        anyhow::bail!(
            "the source database {} is the destination; import into another folder",
            plan.source.display()
        );
    }
    for p in [&new_db, &plan.config_out] {
        if p.exists() && !plan.force {
            anyhow::bail!("{} exists; pass --force to overwrite it", p.display());
        }
    }
    let staged_db = plan.to.join("relay.db.importing");
    let staged_config = PathBuf::from(format!("{}.importing", plan.config_out.display()));
    remove_db(&staged_db)?;
    let result = (|| -> anyhow::Result<Imported> {
        let old = Connection::open_with_flags(
            &plan.source,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let (detected_bot, detected_relay) = detect_labels(&old);
        let bot = plan.bot_label.clone().unwrap_or(detected_bot);
        let relay = plan.relay_label.clone().unwrap_or(detected_relay);
        let counts = {
            let store = Store::open(&staged_db)?;
            copy_database(&old, &store, &bot, &relay)?
        };
        let labels = plan.keep_labels && (bot != "bot" || relay != "relay");
        let state_dir = std::fs::canonicalize(&plan.to).unwrap_or_else(|_| plan.to.clone());
        let text = render_config(env, &state_dir, labels.then_some((bot.as_str(), relay.as_str())));
        write_private(&staged_config, &text)?;
        Ok(Imported { counts, bot, relay, labels })
    })();
    let imported = match result {
        Ok(i) => i,
        Err(e) => {
            let _ = remove_db(&staged_db);
            let _ = std::fs::remove_file(&staged_config);
            return Err(e);
        }
    };
    // Everything is written: publish.
    remove_db(&new_db)?;
    std::fs::rename(&staged_db, &new_db)?;
    let _ = std::fs::remove_file(&plan.config_out);
    std::fs::rename(&staged_config, &plan.config_out)?;
    Ok(imported)
}

async fn old_relay_answers(env: &Env) -> bool {
    let host = env.get("RELAY_HOST").map_or("127.0.0.1", String::as_str);
    let host = if host == "localhost" { "127.0.0.1" } else { host };
    let port = env.get("RELAY_PORT").map_or("7780", String::as_str);
    let addr = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
    matches!(
        tokio::time::timeout(Duration::from_secs(2), tokio::net::TcpStream::connect(addr)).await,
        Ok(Ok(_))
    )
}

pub async fn import(a: ImportArgs) -> anyhow::Result<bool> {
    let db_path = find_db(&a.from_dir, a.db.as_deref())?;
    let mut raw = Env::new();
    if let Some(env_file) = &a.env {
        merge_dotenv(
            &std::fs::read_to_string(env_file)
                .map_err(|e| anyhow::anyhow!("cannot read {}: {e}", env_file.display()))?,
            &mut raw,
        );
    }
    let prefix = a.env_prefix.clone().unwrap_or_else(|| detect_prefix(&raw));
    let env = normalize_env(&raw, &prefix);
    if !a.skip_running_check && old_relay_answers(&env).await {
        anyhow::bail!(
            "something answers on the old relay's port; stop the old relay first (two Telegram pollers would steal each other's updates)"
        );
    }
    let config_out = a.config_out.clone().unwrap_or_else(|| a.to.join("relay.toml"));
    let plan = Plan {
        source: db_path.clone(),
        to: a.to.clone(),
        config_out: config_out.clone(),
        force: a.force,
        bot_label: a.legacy_bot_label.clone(),
        relay_label: a.legacy_relay_label.clone(),
        keep_labels: a.keep_labels,
    };
    let Imported { counts, bot, relay, labels } = import_files(&plan, &env)?;
    println!("imported from {} (settings prefix {prefix}):", db_path.display());
    println!(
        "  history: {} message(s), questions: {}, polls: {}, waiting: {} telegram + {} buffered, telegram offset: {}",
        counts.history,
        counts.questions,
        counts.polls,
        counts.pending,
        counts.buffered,
        if counts.offset { "copied" } else { "none" }
    );
    if bot != "bot" || relay != "relay" {
        println!(
            "  history sender labels \"{bot}\"/\"{relay}\" became \"bot\"/\"relay\"{}",
            if labels {
                "; the webhook and history API keep showing the old labels (webhook.bot_label)"
            } else {
                ""
            }
        );
    }
    println!("  wrote {} (tokens copied, not shown)", config_out.display());
    println!("next: orca-relay --config {} doctor", config_out.display());
    Ok(true)
}

/// Rollback helper: the current offset back into the old database's `kv`.
pub fn export_offset(global: &Global, a: ExportOffsetArgs) -> anyhow::Result<bool> {
    let loaded = crate::setup::load(global).map_err(|e| anyhow::anyhow!(e))?;
    let store = Store::open(&loaded.config.database)?;
    let id = loaded
        .config
        .connectors
        .iter()
        .find(|c| c.kind == "telegram")
        .map_or("telegram".to_string(), |c| c.id.clone());
    let Some(offset) = store.connector_state(&id).get("offset") else {
        anyhow::bail!("no Telegram offset stored yet");
    };
    let old = Connection::open_with_flags(&a.to, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    old.execute(
        "INSERT INTO kv(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [&a.key, &offset],
    )?;
    println!("wrote offset {offset} to {} ({})", a.to.display(), a.key);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A synthetic database of the previous generation at a later schema version, with an extra
    /// table and custom labels.
    fn legacy_db(path: &Path) {
        let c = Connection::open(path).unwrap();
        c.execute_batch(
            "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, chat_id TEXT NOT NULL,
               message_id TEXT, direction TEXT NOT NULL, sender TEXT NOT NULL, sender_name TEXT, text TEXT NOT NULL,
               transcript TEXT, attachments TEXT NOT NULL DEFAULT '[]', reply_to TEXT, ts INTEGER NOT NULL);
             CREATE TABLE telegram_pending (update_id INTEGER PRIMARY KEY, message TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
             CREATE TABLE telegram_questions (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, text TEXT NOT NULL, spec TEXT NOT NULL, answers TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (chat_id, message_id));
             CREATE TABLE telegram_polls (poll_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL, multi INTEGER NOT NULL, answered INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
             CREATE TABLE leftover_from_an_older_app (x TEXT);
             PRAGMA user_version = 14;
             INSERT INTO kv VALUES ('telegram_offset', '555');
             INSERT INTO history(channel, chat_id, message_id, direction, sender, text, ts) VALUES
               ('telegram', '42', '1', 'in', 'owner', 'hi', 1), ('telegram', '42', '2', 'out', 'nova', 'hello', 2),
               ('telegram', '42', '3', 'out', 'nova-relay', '🎙️ hi', 3);
             INSERT INTO telegram_pending VALUES (9, '{\"message_id\":7,\"date\":1,\"chat\":{\"id\":42,\"type\":\"private\"},\"from\":{\"id\":42},\"text\":\"later\"}', 0, 1);
             INSERT INTO telegram_questions VALUES ('42', 2, 'Deploy?', '{\"questions\":[{\"text\":\"Deploy?\",\"options\":[{\"label\":\"Yes\",\"recommended\":true}]}]}', '[null]', 1);
             INSERT INTO telegram_polls VALUES ('p1', '42', 4, 'Where?', '[\"a\",\"b\"]', 0, 1, 1);",
        )
        .unwrap();
    }

    #[test]
    fn imports_a_synthetic_legacy_setup() {
        let dir = std::env::temp_dir().join(format!("orca-relay-import-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("old")).unwrap();
        legacy_db(&dir.join("old").join("nova.db"));
        let env_text = "NOVA_PORT=7790\nNOVA_API_TOKEN=0123456789abcdef0123456789abcdef\nNOVA_WEBHOOK_URL=https://example.invalid/hook\nNOVA_TELEGRAM_BOT_TOKEN=123:abc\nNOVA_TELEGRAM_ALLOWED_USERS=42\nNOVA_WHATSAPP_ENABLED=false\nNOVA_DEBOUNCE_MS=4000\n";
        let mut raw = Env::new();
        merge_dotenv(env_text, &mut raw);
        assert_eq!(detect_prefix(&raw), "NOVA");
        let env = normalize_env(&raw, "NOVA");

        let old =
            Connection::open_with_flags(dir.join("old").join("nova.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        assert_eq!(detect_labels(&old), ("nova".to_string(), "nova-relay".to_string()));
        std::fs::create_dir_all(dir.join("new")).unwrap();
        let store = Store::open(&dir.join("new").join("relay.db")).unwrap();
        let counts = copy_database(&old, &store, "nova", "nova-relay").unwrap();
        assert_eq!((counts.history, counts.questions, counts.polls, counts.pending), (3, 1, 1, 1));
        let history = store.list("telegram", "42", 10, None).unwrap();
        assert_eq!(
            history.iter().map(|h| h.from.as_str()).collect::<Vec<_>>(),
            vec!["owner", "bot", "relay"]
        );
        assert_eq!(store.connector_state("telegram").get("offset").as_deref(), Some("555"));
        assert!(store.find_poll("telegram", "p1").unwrap().unwrap().answered);
        assert_eq!(store.connector_state("telegram").get("poll:p1").as_deref(), Some("42:4"));
        assert_eq!(store.legacy_telegram_pending().unwrap().len(), 1);
        assert!(store.find_question("telegram", "42", "2").unwrap().is_some());

        let text = render_config(&env, &dir.join("new"), Some(("nova", "nova-relay")));
        let file = dir.join("new").join("relay.toml");
        write_private(&file, &text).unwrap();
        let config = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
        assert_eq!(config.api.listen.port(), 7790);
        assert_eq!(config.debounce.quiet_ms, 4000);
        assert_eq!(config.webhook.bot_label, "nova");
        assert_eq!(config.connectors.len(), 1);
        assert_eq!(config.connectors[0].allowed(), vec!["42"]);
        drop(store);
        drop(old);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_forced_import_onto_its_own_database_is_refused_and_leaves_it_intact() {
        let dir = std::env::temp_dir().join(format!("orca-relay-import-alias-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("relay.db");
        legacy_db(&db);
        let before = std::fs::read(&db).unwrap();
        let plan = |to: &Path, force| Plan {
            source: db.clone(),
            to: to.to_path_buf(),
            config_out: to.join("relay.toml"),
            force,
            bot_label: None,
            relay_label: None,
            keep_labels: false,
        };
        // Same folder, and the same folder spelled differently.
        let err = import_files(&plan(&dir, true), &Env::new()).err().unwrap().to_string();
        assert!(err.contains("is the destination"), "{err}");
        assert!(import_files(&plan(&dir.join(".").join("sub").join(".."), true), &Env::new()).is_err());
        assert_eq!(std::fs::read(&db).unwrap(), before);

        // A failing import (unreadable source) leaves an existing destination untouched.
        let dest = dir.join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::write(dest.join("relay.db"), b"previous good database").unwrap();
        std::fs::write(dest.join("relay.toml"), b"previous config").unwrap();
        let mut bad = plan(&dest, true);
        bad.source = dir.join("missing.db");
        assert!(import_files(&bad, &Env::new()).is_err());
        assert_eq!(std::fs::read(dest.join("relay.db")).unwrap(), b"previous good database");
        assert_eq!(std::fs::read(dest.join("relay.toml")).unwrap(), b"previous config");
        assert!(!dest.join("relay.db.importing").exists());

        // A good import replaces it.
        let done = import_files(&plan(&dest, true), &Env::new()).unwrap();
        assert_eq!(done.counts.history, 3);
        assert!(Store::open(&dest.join("relay.db")).unwrap().find("telegram", "42", "2").unwrap().is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
