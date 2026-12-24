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
    #[arg(long, required_unless_present = "shared")]
    pub from_dir: Option<PathBuf>,
    /// Move a relay of this generation that is set up with RELAY_* variables, or with an .env file
    /// (--env, else ./.env), into this computer's relay for several bots. Stop it first, and
    /// remove whatever starts it. Its data stays where it is.
    #[arg(long, conflicts_with_all = ["from_dir", "to", "db", "env_prefix", "legacy_bot_label", "legacy_relay_label", "config_out", "keep_labels", "skip_running_check", "force"])]
    pub shared: bool,
    /// With --shared: the bot's id in Orca (the `id` of its bot.json).
    #[arg(long, requires = "shared")]
    pub bot: Option<String>,
    /// With --shared: the bot's name.
    #[arg(long, requires = "bot")]
    pub bot_name: Option<String>,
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
    #[arg(long, required_unless_present = "shared")]
    pub to: Option<PathBuf>,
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

/// Names older relays used for a setting, with the setting's current name. The current name
/// wins when both are set.
const LEGACY_SETTINGS: &[(&str, &str)] = &[
    ("ORCA_WEBHOOK_URL", "WEBHOOK_URL"),
    ("ORCA_WEBHOOK_TOKEN", "WEBHOOK_TOKEN"),
    ("RELAY_TOKEN", "API_TOKEN"),
];

/// The prefix whose `_API_TOKEN`, `_RELAY_TOKEN` or `_TELEGRAM_BOT_TOKEN` is set.
pub fn detect_prefix(env: &Env) -> String {
    let mut found: Vec<String> = env
        .keys()
        .filter_map(|k| {
            k.strip_suffix("_API_TOKEN")
                .or_else(|| k.strip_suffix("_RELAY_TOKEN"))
                .or_else(|| k.strip_suffix("_TELEGRAM_BOT_TOKEN"))
                .map(String::from)
        })
        .filter(|p| {
            !p.is_empty() && p.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        })
        .collect();
    found.sort();
    found.dedup();
    if found.iter().any(|p| p == "RELAY") || found.is_empty() { "RELAY".into() } else { found[0].clone() }
}

/// Settings of the old .env under their current `RELAY_*` names, legacy names included.
pub fn normalize_env(env: &Env, prefix: &str) -> Env {
    let mut out: Env = SETTINGS
        .iter()
        .filter_map(|name| env.get(&format!("{prefix}_{name}")).map(|v| (format!("RELAY_{name}"), v.clone())))
        .collect();
    for (old, name) in LEGACY_SETTINGS {
        if let Some(v) = env.get(&format!("{prefix}_{old}")) {
            out.entry(format!("RELAY_{name}")).or_insert_with(|| v.clone());
        }
    }
    out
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

/// The state folder as written to relay.toml: absolute, but not canonicalized, since on
/// Windows that gives a verbatim `\\?\C:\...` path that would then show up in every inbox
/// path the bot receives.
fn config_state_dir(to: &Path) -> PathBuf {
    std::path::absolute(to).unwrap_or_else(|_| to.to_path_buf())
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

/// A fresh name in `dir` (`<prefix><random><suffix>`) that did not exist before.
fn fresh_name(dir: &Path, prefix: &str, suffix: &str) -> PathBuf {
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or_default();
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    dir.join(format!("{prefix}{hex}{nanos:08x}{suffix}"))
}

/// The folder holding `path` (`.` for a bare name).
fn folder_of(path: &Path) -> PathBuf {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

/// Copies the old database into a staged new one and writes a staged config; both replace the
/// destination only once everything succeeded, and a failed replacement puts the previous files
/// back. The source is opened read-only before anything is written, and no path of the import
/// may alias another: the staging uses fresh names that cannot be an existing file.
pub fn import_files(plan: &Plan, env: &Env) -> anyhow::Result<Imported> {
    std::fs::create_dir_all(&plan.to)?;
    let new_db = plan.to.join("relay.db");
    let config_dir = folder_of(&plan.config_out);
    std::fs::create_dir_all(&config_dir)?;
    // Every path the import may replace (the database, its sidecars, the config) must be free,
    // or a regular file that --force allows replacing: never a folder or a link, which the
    // publication would otherwise move aside and remove.
    let outputs: Vec<PathBuf> =
        sqlite_sidecars(&new_db).into_iter().chain(std::iter::once(plan.config_out.clone())).collect();
    for p in &outputs {
        let Ok(meta) = std::fs::symlink_metadata(p) else { continue };
        if !meta.file_type().is_file() {
            anyhow::bail!("{} is not a regular file; move it away or name another destination", p.display());
        }
        if !plan.force {
            anyhow::bail!("{} exists; pass --force to overwrite it", p.display());
        }
    }
    let sources: Vec<PathBuf> = sqlite_sidecars(&plan.source).iter().map(|p| identity(p)).collect();
    let db_files: Vec<PathBuf> = sqlite_sidecars(&new_db).iter().map(|p| identity(p)).collect();
    let config = identity(&plan.config_out);
    if sources.iter().any(|s| db_files.contains(s) || *s == config) {
        anyhow::bail!(
            "the source database {} is the destination; import into another folder",
            plan.source.display()
        );
    }
    if db_files.contains(&config) {
        anyhow::bail!(
            "the config {} and the database {} are the same file; choose another --config-out",
            plan.config_out.display(),
            new_db.display()
        );
    }
    // Read-only, before any file is created or removed.
    let old = Connection::open_with_flags(
        &plan.source,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;

    let stage = fresh_name(&plan.to, ".import-", "");
    std::fs::create_dir(&stage)?;
    let staged_config = fresh_name(&config_dir, ".", ".importing");
    std::fs::OpenOptions::new().write(true).create_new(true).open(&staged_config)?;
    let result = (|| -> anyhow::Result<Imported> {
        let (detected_bot, detected_relay) = detect_labels(&old);
        let bot = plan.bot_label.clone().unwrap_or(detected_bot);
        let relay = plan.relay_label.clone().unwrap_or(detected_relay);
        let counts = {
            let store = Store::open(&stage.join("relay.db"))?;
            copy_database(&old, &store, &bot, &relay)?
        };
        let labels = plan.keep_labels && (bot != "bot" || relay != "relay");
        let state_dir = config_state_dir(&plan.to);
        let text = render_config(env, &state_dir, labels.then_some((bot.as_str(), relay.as_str())));
        relay_server::private_file::replace(&staged_config, text.as_bytes())?;
        Ok(Imported { counts, bot, relay, labels })
    })();
    drop(old);
    let published = result.and_then(|imported| {
        publish(&stage, &new_db, &staged_config, &plan.config_out)?;
        Ok(imported)
    });
    // A failed publication that could not put everything back keeps the set-aside files.
    let kept = std::fs::read_dir(stage.join("previous")).is_ok_and(|mut d| d.next().is_some());
    if published.is_ok() || !kept {
        let _ = std::fs::remove_dir_all(&stage);
    }
    let _ = std::fs::remove_file(&staged_config);
    published
}

/// Moves the staged database (`<stage>/relay.db` and its sidecars) and config into place. The
/// files they replace are set aside first and put back when any step fails.
fn publish(stage: &Path, db: &Path, staged_config: &Path, config: &Path) -> anyhow::Result<()> {
    let backup = stage.join("previous");
    std::fs::create_dir_all(&backup)?;
    let config_backup = fresh_name(&folder_of(config), ".", ".previous");
    // (original place, where it was set aside) and the files published so far.
    let mut set_aside: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut placed: Vec<PathBuf> = Vec::new();
    let steps = (|| -> std::io::Result<()> {
        for f in sqlite_sidecars(db) {
            if f.exists() {
                let to = backup.join(f.file_name().unwrap_or_default());
                std::fs::rename(&f, &to)?;
                set_aside.push((f, to));
            }
        }
        if config.exists() {
            std::fs::rename(config, &config_backup)?;
            set_aside.push((config.to_path_buf(), config_backup.clone()));
        }
        for (from, to) in sqlite_sidecars(&stage.join("relay.db")).into_iter().zip(sqlite_sidecars(db)) {
            if from.exists() {
                std::fs::rename(&from, &to)?;
                placed.push(to);
            }
        }
        std::fs::rename(staged_config, config)?;
        placed.push(config.to_path_buf());
        Ok(())
    })();
    match steps {
        Ok(()) => {
            let _ = std::fs::remove_file(&config_backup);
            Ok(())
        }
        Err(e) => {
            for p in placed.iter().rev() {
                let _ = std::fs::remove_file(p);
            }
            let mut restored = true;
            for (original, aside) in set_aside.iter().rev() {
                restored &= std::fs::rename(aside, original).is_ok();
            }
            if restored {
                anyhow::bail!("could not put the import in place ({e}); the previous files are back")
            }
            anyhow::bail!(
                "could not put the import in place ({e}), and some previous files could not be moved back; they are in {} and {}",
                backup.display(),
                config_backup.display()
            )
        }
    }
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

/// Writes the settings a relay runs with as a relay.toml next to its data, and has the shared
/// relay take it in from there.
async fn import_shared(global: &Global, a: &ImportArgs) -> anyhow::Result<bool> {
    let dir = crate::setup::discovery_dir().ok_or_else(|| anyhow::anyhow!("no user data folder"))?;
    let shared = crate::mcp::shared(&dir)
        .ok_or_else(|| anyhow::anyhow!("no relay for several bots is running on this computer: set one up in the Orca panel, or with `orca-relay init --shared`"))?;
    let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    if !crate::mcp::verify_instance(&http, &shared.owner).await {
        anyhow::bail!("the shared relay does not answer; start it first");
    }
    let global = Global { env_file: a.env.clone().or_else(|| global.env_file.clone()), ..global.clone() };
    let config = crate::setup::load(&global).map_err(|e| anyhow::anyhow!(e))?.config;
    if config.central.is_some() {
        anyhow::bail!("{} is the relay for several bots itself", config.state_dir.display());
    }
    let file = config.state_dir.join("imported").join("relay.toml");
    if file.exists() {
        std::fs::remove_file(&file)?;
    }
    write_private(&file, &relay_server::as_file(&config))?;
    let mut body = serde_json::json!({"config": std::path::absolute(&file)?});
    if let Some(id) = &a.bot {
        body["bot"] =
            serde_json::json!({"id": id, "name": a.bot_name.as_deref().unwrap_or(&config.bot_name)});
    }
    let res = http
        .post(format!("{}/v1/moves", shared.owner.url))
        .bearer_auth(&shared.owner.token)
        .json(&body)
        .send()
        .await?;
    let ok = res.status().is_success();
    let said: serde_json::Value = res.json().await.unwrap_or_default();
    if !ok {
        // A move that could not go back completely still needs these settings.
        if !move_needs(&http, &shared.owner, &std::path::absolute(&file)?).await {
            let _ = std::fs::remove_file(&file);
        }
        let why = said["error"].as_str().unwrap_or("the shared relay did not take it in");
        anyhow::bail!("{why}{}", if why.starts_with("bot:") { " (--bot <id>)" } else { "" });
    }
    println!(
        "{} is in the shared relay now. Its data stays in {}.",
        said["bot"]["name"].as_str().unwrap_or("The bot"),
        config.state_dir.display()
    );
    for note in said["notes"].as_array().into_iter().flatten().filter_map(|n| n.as_str()) {
        println!("  {note}");
    }
    println!("Do not start the old relay again: its login works in one place only.");
    Ok(true)
}

/// Whether the shared relay still has a move of this settings file; also when it cannot be asked.
async fn move_needs(http: &reqwest::Client, relay: &crate::mcp::Found, file: &Path) -> bool {
    let asked = http.get(format!("{}/v1/connectors", relay.url)).bearer_auth(&relay.token).send().await;
    let Ok(res) = asked else { return true };
    let Ok(view) = res.json::<serde_json::Value>().await else { return true };
    let Some(moves) = view["moves"].as_array() else { return true };
    moves.iter().any(|m| m["config"].as_str().is_some_and(|c| Path::new(c) == file))
}

pub async fn import(global: &Global, a: ImportArgs) -> anyhow::Result<bool> {
    if a.shared {
        return import_shared(global, &a).await;
    }
    let (Some(from_dir), Some(to)) = (a.from_dir.clone(), a.to.clone()) else {
        anyhow::bail!("give --from-dir and --to, or --shared");
    };
    let db_path = find_db(&from_dir, a.db.as_deref())?;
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
    let config_out = a.config_out.clone().unwrap_or_else(|| to.join("relay.toml"));
    let plan = Plan {
        source: db_path.clone(),
        to,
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
    fn the_state_folder_in_the_config_is_absolute_and_not_verbatim() {
        let dir = config_state_dir(Path::new("."));
        assert!(dir.is_absolute(), "{}", dir.display());
        assert!(!dir.display().to_string().starts_with(r"\\?\"), "{}", dir.display());
    }

    #[test]
    fn legacy_setting_names_are_imported_and_current_names_win() {
        let mut raw = Env::new();
        merge_dotenv(
            "ATLAS_RELAY_TOKEN=0123456789abcdef0123456789abcdef
ATLAS_ORCA_WEBHOOK_URL=https://example.invalid/hook
ATLAS_ORCA_WEBHOOK_TOKEN=hooktoken
ATLAS_WHATSAPP_ENABLED=false
",
            &mut raw,
        );
        assert_eq!(detect_prefix(&raw), "ATLAS");
        let env = normalize_env(&raw, "ATLAS");
        assert_eq!(env.get("RELAY_API_TOKEN").map(String::as_str), Some("0123456789abcdef0123456789abcdef"));
        assert_eq!(env.get("RELAY_WEBHOOK_URL").map(String::as_str), Some("https://example.invalid/hook"));
        assert_eq!(env.get("RELAY_WEBHOOK_TOKEN").map(String::as_str), Some("hooktoken"));

        raw.insert("ATLAS_WEBHOOK_URL".into(), "https://example.invalid/current".into());
        let env = normalize_env(&raw, "ATLAS");
        assert_eq!(env.get("RELAY_WEBHOOK_URL").map(String::as_str), Some("https://example.invalid/current"));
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

    fn plan_for(source: &Path, to: &Path, config_out: &Path) -> Plan {
        Plan {
            source: source.to_path_buf(),
            to: to.to_path_buf(),
            config_out: config_out.to_path_buf(),
            force: true,
            bot_label: None,
            relay_label: None,
            keep_labels: false,
        }
    }

    #[test]
    fn a_source_named_like_a_staging_file_is_never_deleted() {
        let dir = std::env::temp_dir().join(format!("orca-relay-import-stage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // A saved database that happens to carry the old staging name, imported into its folder.
        let source = dir.join("relay.db.importing");
        legacy_db(&source);
        let before = std::fs::read(&source).unwrap();
        let done = import_files(&plan_for(&source, &dir, &dir.join("relay.toml")), &Env::new()).unwrap();
        assert_eq!(done.counts.history, 3);
        assert_eq!(std::fs::read(&source).unwrap(), before, "the source changed");
        // Nothing of the staging is left behind.
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect();
        assert!(left.is_empty(), "{left:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn occupied_sidecar_paths_are_never_taken_over() {
        let dir = std::env::temp_dir().join(format!("orca-relay-import-sidecar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let dest = dir.join("dest");
        std::fs::create_dir_all(dest.join("relay.db-wal")).unwrap();
        std::fs::write(dest.join("relay.db-wal").join("notes.txt"), b"keep me").unwrap();
        let source = dir.join("old.db");
        legacy_db(&source);
        // A folder where a database sidecar would go: refused, with or without --force.
        for force in [false, true] {
            let mut plan = plan_for(&source, &dest, &dest.join("relay.toml"));
            plan.force = force;
            let err = import_files(&plan, &Env::new()).err().unwrap().to_string();
            assert!(err.contains("relay.db-wal"), "{err}");
            assert_eq!(std::fs::read(dest.join("relay.db-wal").join("notes.txt")).unwrap(), b"keep me");
        }
        // A leftover sidecar file counts as an existing destination without --force.
        std::fs::remove_dir_all(dest.join("relay.db-wal")).unwrap();
        std::fs::write(dest.join("relay.db-shm"), b"left over").unwrap();
        let mut plan = plan_for(&source, &dest, &dest.join("relay.toml"));
        plan.force = false;
        let err = import_files(&plan, &Env::new()).err().unwrap().to_string();
        assert!(err.contains("--force"), "{err}");
        assert_eq!(std::fs::read(dest.join("relay.db-shm")).unwrap(), b"left over");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_publication_leaves_the_previous_destination_whole() {
        let dir = std::env::temp_dir().join(format!("orca-relay-import-publish-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let dest = dir.join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        let source = dir.join("old.db");
        legacy_db(&source);
        std::fs::write(dest.join("relay.db"), b"previous good database").unwrap();

        // The config output is a folder: refused before anything is written.
        std::fs::create_dir_all(dest.join("taken")).unwrap();
        let err = import_files(&plan_for(&source, &dest, &dest.join("taken")), &Env::new()).err().unwrap();
        assert!(err.to_string().contains("is not a regular file"), "{err}");
        assert_eq!(std::fs::read(dest.join("relay.db")).unwrap(), b"previous good database");

        // The config output is the database itself: refused too.
        let err = import_files(&plan_for(&source, &dest, &dest.join("relay.db")), &Env::new()).err().unwrap();
        assert!(err.to_string().contains("same file"), "{err}");
        assert_eq!(std::fs::read(dest.join("relay.db")).unwrap(), b"previous good database");

        // A publication that fails halfway (the staged config vanished) puts the previous files back.
        std::fs::write(dest.join("relay.toml"), b"previous config").unwrap();
        let stage = dest.join(".stage-test");
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::write(stage.join("relay.db"), b"new database").unwrap();
        let missing_config = dest.join(".missing.importing");
        assert!(publish(&stage, &dest.join("relay.db"), &missing_config, &dest.join("relay.toml")).is_err());
        assert_eq!(std::fs::read(dest.join("relay.db")).unwrap(), b"previous good database");
        assert_eq!(std::fs::read(dest.join("relay.toml")).unwrap(), b"previous config");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
