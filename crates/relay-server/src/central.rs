//! The settings of a relay that serves several bots: a `relay.toml` with `version = 2`. Each
//! `[[bot]]` has its webhook, files and timing; each `[[connection]]` says which bot answers its
//! private chats and which one each group. A file without `version = 2` describes one bot, as
//! before (`config.rs`).
//!
//! The section names differ from the ones of a file for one bot on purpose: an older program
//! finds no connector in such a file, so it cannot open a connection and drop its messages.
//!
//! A mistake in one bot or connection switches off that part only and is kept as a
//! [`SectionProblem`] for the owner. Only a file that cannot be read at all, or a bad `[api]`
//! section, stops the start.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::config::{
    self, ApiConfig, BotConfig, Config, ConnectorConfig, Env, Errors, FileApi, FileConnector, FileDebounce,
    FileQuestions, FileTranscription, FileWebhook, GroupMode, GroupRoute, ManagedEnv, Route, absolute,
};

/// The bots of a relay that serves several.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Central {
    pub bots: Vec<BotConfig>,
    /// Sections that are switched off, and why.
    pub problems: Vec<SectionProblem>,
    /// Folders and files the `[[bot]]` sections that are off name for their data.
    pub(crate) off_paths: Vec<PathBuf>,
}

/// A part of the file that cannot be used as written.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct SectionProblem {
    /// `bot`, `connection` or `relay`.
    pub section: &'static str,
    /// The part's id, or its place in the file when it has none.
    pub id: String,
    pub message: String,
    /// The whole part is off; otherwise only what the message names.
    pub off: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct FileBot {
    id: String,
    name: Option<String>,
    state_dir: Option<String>,
    inbox_dir: Option<String>,
    database: Option<String>,
    token: Option<String>,
    token_file: Option<String>,
    send_dirs: Option<Vec<String>>,
    webhook: FileWebhook,
    debounce: FileDebounce,
    transcription: FileBotTranscription,
    questions: FileQuestions,
    channels: BTreeMap<String, String>,
}

/// What a bot decides about its voice notes; the programs and the model are the relay's.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct FileBotTranscription {
    enabled: Option<bool>,
    language: Option<String>,
    echo: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct FileConnection {
    #[serde(flatten)]
    connector: FileConnector,
    platform: Option<String>,
    bot: Option<String>,
    people: Vec<toml::Value>,
    group: Vec<toml::Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct FileGroup {
    id: String,
    bot: Option<String>,
    read: Option<String>,
    senders: Option<String>,
}

/// The files a settings file reads its secrets from, in any section.
pub(crate) fn secret_files(text: &str, cwd: &Path) -> Vec<PathBuf> {
    fn collect(value: &toml::Value, cwd: &Path, out: &mut Vec<PathBuf>) {
        match value {
            toml::Value::Table(t) => {
                for (key, v) in t {
                    match v.as_str() {
                        Some(path) if key.to_lowercase().ends_with("file") || key == "tls_key" => {
                            out.push(absolute(cwd, path));
                        }
                        _ => collect(v, cwd, out),
                    }
                }
            }
            toml::Value::Array(a) => a.iter().for_each(|v| collect(v, cwd, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    if let Ok(table) = toml::from_str::<toml::Table>(text) {
        collect(&toml::Value::Table(table), cwd, &mut out);
    }
    out
}

/// The parsed file, when it is one for several bots.
pub(crate) fn is_central(text: &str) -> Result<Option<toml::Table>, String> {
    // A file that is no TOML is reported by the loader, with its place.
    let Ok(table) = toml::from_str::<toml::Table>(text) else { return Ok(None) };
    match table.get("version") {
        None => Ok(None),
        Some(v) if v.as_integer() == Some(1) => Ok(None),
        Some(v) if v.as_integer() == Some(2) => Ok(Some(table)),
        Some(_) => {
            Err("this relay.toml has a version this orca-relay does not know: update orca-relay".into())
        }
    }
}

fn section<T: DeserializeOwned + Default>(value: Option<toml::Value>) -> Result<T, String> {
    match value {
        None => Ok(T::default()),
        Some(v) => v.try_into().map_err(|e: toml::de::Error| config::without_values(e.message())),
    }
}

fn list(table: &mut toml::Table, key: &str) -> Result<Vec<toml::Value>, String> {
    match table.remove(key) {
        None => Ok(Vec::new()),
        Some(toml::Value::Array(a)) => Ok(a),
        Some(_) => Err(format!("`{key}` must be written as [[{key}]] sections")),
    }
}

fn id_of(v: &toml::Value) -> Option<String> {
    let id = v.get("id")?.as_str()?.trim();
    (!id.is_empty()).then(|| id.to_string())
}

/// Whether an id can be a folder name on every system.
fn plain_name(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Where the section of a bot says its data is, as far as it can be read. The default folders
/// are all in the relay's `bots`.
fn named_paths(v: &toml::Value, relay_dir: &Path, cwd: &Path) -> Vec<PathBuf> {
    let text = |key: &str| v.get(key).and_then(toml::Value::as_str);
    let state_dir = text("state_dir").map(|p| absolute(cwd, p));
    let base = state_dir.clone().unwrap_or_else(|| relay_dir.join("bots"));
    let inbox = text("inbox_dir").map(|p| absolute(cwd, p));
    let database = text("database").map(|p| absolute(&base, p));
    [state_dir, inbox, database].into_iter().flatten().collect()
}

/// The folder of a bot that names none: its id, or a digest of an id that is no folder name.
fn bot_folder(id: &str) -> String {
    if plain_name(id) {
        return id.to_lowercase();
    }
    use sha2::Digest;
    sha2::Sha256::digest(id.as_bytes()).iter().take(12).map(|b| format!("{b:02x}")).collect()
}

/// A path as it is compared: resolved as far as it exists, without case where the system has none.
fn comparable(path: &Path) -> PathBuf {
    let path = relay_core::mime::normalize(path);
    let mut rest = Vec::new();
    let mut base = path.as_path();
    let real = loop {
        if let Ok(real) = std::fs::canonicalize(base) {
            break real;
        }
        match (base.parent(), base.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                base = parent;
            }
            _ => break base.to_path_buf(),
        }
    };
    let full = rest.into_iter().rev().fold(real, |p, name| p.join(name));
    if cfg!(any(windows, target_os = "macos")) {
        PathBuf::from(full.to_string_lossy().to_lowercase())
    } else {
        full
    }
}

/// Whether one of two paths is the other or holds it.
pub(crate) fn overlap(a: &Path, b: &Path) -> bool {
    let (a, b) = (comparable(a), comparable(b));
    a.starts_with(&b) || b.starts_with(&a)
}

/// Whether a path is a folder or in it.
pub(crate) fn within(path: &Path, folder: &Path) -> bool {
    comparable(path).starts_with(comparable(folder))
}

impl BotConfig {
    /// Where this bot's data is: no other bot may read or send from there.
    pub(crate) fn private_paths(&self) -> [&Path; 3] {
        [&self.state_dir, &self.inbox_dir, &self.database]
    }
}

impl Central {
    fn off(&mut self, section: &'static str, id: &str, message: impl Into<String>) {
        self.problems.push(SectionProblem { section, id: id.into(), message: message.into(), off: true });
    }

    fn note(&mut self, section: &'static str, id: &str, message: impl Into<String>) {
        self.problems.push(SectionProblem { section, id: id.into(), message: message.into(), off: false });
    }

    /// Whether the file has this bot, also when its section cannot be used.
    pub fn knows(&self, id: &str) -> bool {
        self.bots.iter().any(|b| b.id == id) || self.problem_of("bot", id).is_some()
    }

    /// Why a part is off.
    pub fn problem_of(&self, section: &str, id: &str) -> Option<&str> {
        self.problems.iter().find(|p| p.off && p.section == section && p.id == id).map(|p| p.message.as_str())
    }
}

pub(crate) fn parse(mut table: toml::Table, file: &Path, env: &Env, cwd: &Path) -> Result<Config, String> {
    // The variables of a relay for one bot name no bot, so they decide nothing here.
    let none = Env::new();
    let mut ignored: Vec<String> = env
        .iter()
        .filter(|(k, v)| {
            !v.trim().is_empty()
                && (config::BEHAVIOR_ENV.contains(&k.as_str()) || SETTING_ENV.contains(&k.as_str()))
        })
        .map(|(k, _)| format!("{k} (a relay.toml with version = 2 takes no settings from the environment)"))
        .collect();
    ignored.sort();

    let mut errors = Errors(Vec::new());
    let fatal = |m: String| format!("Invalid configuration:\n  {m}");
    let mut file_api: FileApi = section(table.remove("api")).map_err(|e| fatal(format!("api: {e}")))?;
    if file_api.token.take().is_some() | file_api.token_file.take().is_some() {
        ignored.push("api.token (each [[bot]] has its own token)".into());
    }
    if !std::mem::take(&mut file_api.send_dirs).is_empty() {
        ignored.push("api.send_dirs (each [[bot]] has its own send_dirs)".into());
    }
    if file_api.restrict_files.take() == Some(false) {
        ignored.push("api.restrict_files (a bot of a shared relay sends only its own files)".into());
    }
    let api = config::api_config(file_api, &none, cwd, &mut errors);
    let (bots, connections) = match (list(&mut table, "bot"), list(&mut table, "connection")) {
        (Ok(b), Ok(c)) => (b, c),
        (b, c) => {
            errors.0.extend([b.err(), c.err()].into_iter().flatten());
            (Vec::new(), Vec::new())
        }
    };
    let state_dir = match table.remove("state_dir") {
        None => cwd.join("data"),
        Some(toml::Value::String(s)) => absolute(cwd, &s),
        Some(_) => {
            errors.add("state_dir", "must be a path");
            cwd.join("data")
        }
    };
    if !errors.0.is_empty() {
        return Err(fatal(errors.0.join("\n  ")));
    }

    let mut central = Central::default();
    let shared: FileTranscription = section(table.remove("transcription")).unwrap_or_else(|e| {
        central.note("relay", "transcription", e);
        FileTranscription::default()
    });
    let shared = config::transcription_config(shared, &none, cwd, &mut errors);

    // A section with a name that means nothing here may hold a group of any connection.
    let mut lost = false;
    for (name, text) in strange_sections(&table, "", &RELAY_KEYS) {
        central.note("relay", &name, text);
        lost = true;
    }

    for (i, value) in bots.into_iter().enumerate() {
        let id = id_of(&value);
        let at = id.clone().unwrap_or_else(|| format!("bot[{i}]"));
        for (_, text) in value.as_table().into_iter().flat_map(|t| strange_sections(t, "bot.", &BOT_KEYS)) {
            central.note("bot", &at, text);
            lost = true;
        }
        let paths = named_paths(&value, &state_dir, cwd);
        let problem = match bot(value, &api, &state_dir, cwd, &shared) {
            Ok(b) => match clash(&central, &b, &api, &state_dir) {
                None => {
                    central.bots.push(b);
                    continue;
                }
                Some(message) => message,
            },
            Err(e) => e,
        };
        central.off("bot", &at, problem);
        central.off_paths.extend(paths);
    }

    let mut connectors: Vec<ConnectorConfig> = Vec::new();
    // Sections that are off and have groups, by the id they name.
    let mut unused: Vec<String> = Vec::new();
    for (i, value) in connections.into_iter().enumerate() {
        let at = id_of(&value).unwrap_or_else(|| format!("connection[{i}]"));
        for (_, text) in
            value.as_table().into_iter().flat_map(|t| strange_sections(t, "connection.", &CONNECTION_KEYS))
        {
            central.note("connection", &at, text);
            lost = true;
        }
        let has_groups = value.get("group").is_some();
        let before = connectors.len();
        match connection(value, &at, &mut central) {
            Ok(c) if connectors.iter().any(|x| x.id.eq_ignore_ascii_case(&c.id)) => {
                central.off(
                    "connection",
                    &format!("connection[{i}]"),
                    format!("two connections have the id {}", c.id),
                );
            }
            Ok(c) => connectors.push(c),
            Err(e) => central.off("connection", &at, e),
        }
        if has_groups && connectors.len() == before {
            unused.push(at);
        }
    }
    place_groups(&mut connectors, &mut central, lost, &unused);
    one_name_per_bot(&mut connectors, &mut central);
    for c in &mut connectors {
        combine(c);
    }

    Ok(Config {
        base_dir: cwd.to_path_buf(),
        bot_name: "The bot".into(),
        orca_bot_id: None,
        inbox_dir: state_dir.join("media"),
        database: state_dir.join("connections.db"),
        state_dir,
        api,
        webhook: config::webhook_config(FileWebhook::default(), &none, cwd, &mut errors),
        debounce: config::debounce_config(FileDebounce::default(), &none, &mut errors),
        transcription: shared,
        all_label: relay_core::questions::DEFAULT_ALL_LABEL.into(),
        connectors,
        ignored,
        file: Some(file.to_path_buf()),
        env_managed: Vec::new(),
        managed_env: ManagedEnv::default(),
        central: Some(central),
    })
}

/// Variables that set something in a relay for one bot, besides `config::BEHAVIOR_ENV`.
const SETTING_ENV: [&str; 20] = [
    "RELAY_HOST",
    "RELAY_PORT",
    "RELAY_API_TOKEN",
    "RELAY_API_TOKEN_FILE",
    "RELAY_ADMIN_TOKEN",
    "RELAY_ADMIN_TOKEN_FILE",
    "RELAY_ALLOW_NON_LOOPBACK",
    "RELAY_PUBLIC_URL",
    "RELAY_TLS_CERT",
    "RELAY_TLS_KEY",
    "RELAY_RESTRICT_FILES",
    "RELAY_SEND_DIRS",
    "RELAY_STATE_DIR",
    "RELAY_INBOX_DIR",
    "RELAY_DATABASE",
    "RELAY_TELEGRAM_BOT_TOKEN",
    "RELAY_TELEGRAM_BOT_TOKEN_FILE",
    "RELAY_TELEGRAM_ALLOWED_USERS",
    "RELAY_WHATSAPP_ENABLED",
    "RELAY_ALLOWED_NUMBERS",
];

fn bot(
    value: toml::Value,
    api: &ApiConfig,
    relay_dir: &Path,
    cwd: &Path,
    shared: &config::TranscriptionConfig,
) -> Result<BotConfig, String> {
    let f: FileBot = section(Some(value))?;
    let none = Env::new();
    let mut errors = Errors(Vec::new());
    let id = f.id.trim().to_string();
    if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
        errors.add("id", "must be 1-128 printable characters");
    }
    let name = f.name.unwrap_or_else(|| "The bot".into()).trim().to_string();
    if name.is_empty() || name.chars().count() > 64 {
        errors.add("name", "must be 1-64 characters");
    }
    let state_dir =
        f.state_dir.map_or_else(|| relay_dir.join("bots").join(bot_folder(&id)), |p| absolute(cwd, &p));
    let inbox_dir = f.inbox_dir.map_or_else(|| state_dir.join("inbox"), |p| absolute(cwd, &p));
    let database = f.database.map_or_else(|| state_dir.join("relay.db"), |p| absolute(&state_dir, &p));
    let token = config::file_secret(cwd, f.token, f.token_file, "token_file", &mut errors);
    if token.as_ref().is_some_and(|t| t.len() < config::MIN_TOKEN) {
        errors.add("token", format!("must be at least {} characters", config::MIN_TOKEN));
    }
    let send_dirs = match f.send_dirs {
        Some(dirs) => dirs.iter().map(|p| absolute(cwd, p)).collect(),
        None => vec![state_dir.join("outbox")],
    };
    let all_label = f.questions.all_label.unwrap_or_else(|| relay_core::questions::DEFAULT_ALL_LABEL.into());
    if all_label.is_empty() || all_label.chars().count() > 60 {
        errors.add("questions.all_label", "must be 1-60 characters");
    }
    for (connection, channel) in &f.channels {
        if !channel_name(channel) {
            errors.add(&format!("channels.{connection}"), "must be lowercase letters, digits, - or _");
        }
    }
    let webhook = config::webhook_config(f.webhook, &none, cwd, &mut errors);
    let debounce = config::debounce_config(f.debounce, &none, &mut errors);
    let transcription = config::TranscriptionConfig {
        // Unlike a file from before the switch existed, this one says what it wants.
        enabled: Some(f.transcription.enabled.or(shared.enabled).unwrap_or(false)),
        language: f.transcription.language.unwrap_or_else(|| shared.language.clone()),
        echo: f.transcription.echo.unwrap_or(shared.echo),
        ..shared.clone()
    };
    if !errors.0.is_empty() {
        return Err(errors.0.join("; "));
    }
    Ok(BotConfig {
        orca_bot_id: Some(id.clone()),
        id,
        name,
        token,
        channels: f.channels,
        state_dir,
        inbox_dir,
        database,
        webhook,
        debounce,
        transcription,
        all_label,
        public_url: api.public_url.clone(),
        send_dirs,
        restricted_files: true,
    })
}

/// Why a bot cannot run next to the ones before it. Never names what the other one has.
fn clash(central: &Central, b: &BotConfig, api: &ApiConfig, relay_dir: &Path) -> Option<String> {
    if central.bots.iter().any(|x| x.id == b.id) {
        return Some("two bots have this id".into());
    }
    if b.token.is_some() && (api.admin_token == b.token || central.bots.iter().any(|x| x.token == b.token)) {
        return Some("token: another part of the relay already uses it".into());
    }
    // Adopted folders may be anywhere, but the relay's own files are never inside one.
    let own = [relay_dir.join("connections.db"), relay_dir.join("connectors"), relay_dir.join("media")];
    let others = central.bots.iter().flat_map(|x| x.private_paths().map(Path::to_path_buf)).chain(own);
    for other in others {
        if b.private_paths().iter().any(|p| overlap(p, &other)) {
            return Some("state_dir: another part of the relay already uses this folder".into());
        }
    }
    None
}

pub(crate) fn channel_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 40
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

/// What a `[[connection]]` can have, besides its settings.
const CONNECTION_KEYS: [&str; 14] = [
    "id", "kind", "channel", "command", "name", "folder", "approved", "secrets", "enabled", "settings",
    "platform", "bot", "people", "group",
];

/// What a `[[bot]]` can have.
const BOT_KEYS: [&str; 13] = [
    "id",
    "name",
    "state_dir",
    "inbox_dir",
    "database",
    "token",
    "token_file",
    "send_dirs",
    "webhook",
    "debounce",
    "transcription",
    "questions",
    "channels",
];

/// What the file itself can have.
const RELAY_KEYS: [&str; 6] = ["version", "state_dir", "api", "transcription", "bot", "connection"];

fn is_section(v: &toml::Value) -> bool {
    v.is_table() || v.as_array().is_some_and(|a| a.iter().any(toml::Value::is_table))
}

/// A section as its header is written, down to the first part that says something, with the ids
/// of its entries: `[[conection.group]] (id -1001)`.
fn header(path: &str, v: &toml::Value) -> String {
    if let Some(entries) = v.as_array() {
        let ids: Vec<String> = entries.iter().filter_map(group_id).collect();
        let ids = if ids.is_empty() { String::new() } else { format!(" (id {})", ids.join(", ")) };
        return format!("[[{path}]]{ids}");
    }
    let parts: Vec<(&String, &toml::Value)> = v.as_table().into_iter().flatten().collect();
    match parts.first() {
        Some((key, inner)) if parts.iter().all(|(_, x)| is_section(x)) => {
            let plain = key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            let key = if plain { key.to_string() } else { format!("\"{key}\"") };
            header(&format!("{path}.{key}"), inner)
        }
        _ => format!("[{path}]"),
    }
}

/// The sections of a table that have none of the known names, each with what to tell the owner.
fn strange_sections(table: &toml::Table, inside: &str, known: &[&str]) -> Vec<(String, String)> {
    let strange = table.iter().filter(|(k, v)| !known.contains(&k.as_str()) && is_section(v));
    let told = strange.map(|(k, v)| {
        let text = format!(
            "unknown section {}: correct its name or remove it. A group is a [[connection.group]] below its connection. Until then no bot writes to a group that is not listed, on any connection, and none is left",
            header(&format!("{inside}{k}"), v)
        );
        (k.clone(), text)
    });
    told.collect()
}

/// Marks the connections a group may belong to that is written in the wrong place: until it is
/// moved, a group they do not list may be the one that was meant. `lost`: a section could not be
/// read at all, so that goes for every connection. `unused`: ids of sections that are off.
fn place_groups(connectors: &mut [ConnectorConfig], central: &mut Central, lost: bool, unused: &[String]) {
    let fits =
        |c: &ConnectorConfig, id: &str| crate::manage::group_list(c.platform(), &[id.to_string()]).is_ok();
    let mut unclear = vec![lost; connectors.len()];
    for (i, c) in connectors.iter().enumerate() {
        for g in c.route.iter().flat_map(|r| &r.groups).filter(|g| !fits(c, &g.id)) {
            let others: Vec<usize> = (0..connectors.len()).filter(|n| fits(&connectors[*n], &g.id)).collect();
            unclear[i] = true;
            let (id, platform) = (&g.id, c.platform());
            let message = if others.is_empty() {
                // It is not known what was meant, so neither is where.
                unclear.fill(true);
                format!(
                    "[[connection.group]] with id {id}: this is no group ID of {platform}. Correct it. Until then no bot writes to a group that is not listed, on any connection, and none is left"
                )
            } else {
                others.iter().for_each(|n| unclear[*n] = true);
                let names: Vec<&str> = others.iter().map(|n| connectors[*n].id.as_str()).collect();
                let names = names.join(" or ");
                format!(
                    "[[connection.group]] with id {id}: this is no group ID of {platform}. Move the entry below connection {names}. Until then no bot writes to a group that is not listed there or here, and none is left"
                )
            };
            central.note("connection", &c.id, message);
        }
        if unused.iter().any(|id| id.eq_ignore_ascii_case(&c.id)) {
            unclear[i] = true;
            central.note(
                "connection",
                &c.id,
                format!(
                    "another [[connection]] with the id {} is off, and its groups with it. Move its [[connection.group]] entries below the one that is used. Until then no bot writes to a group that is not listed there, and none is left",
                    c.id
                ),
            );
        }
    }
    for (c, _) in connectors.iter_mut().zip(unclear).filter(|(_, unclear)| *unclear) {
        if let Some(route) = &mut c.route {
            route.unclear = true;
        }
    }
}

/// The id of a group entry, also when it was written as a number.
fn group_id(v: &toml::Value) -> Option<String> {
    match v.get("id")? {
        toml::Value::String(s) => Some(s.trim().to_string()).filter(|s| !s.is_empty()),
        toml::Value::Integer(n) => Some(n.to_string()),
        _ => None,
    }
}

/// What a group entry says: its bot, what is read there and from whom.
fn group_entry(v: toml::Value) -> Result<(Option<String>, GroupMode, bool), String> {
    let known = ["id", "bot", "read", "senders"];
    if let Some(key) = v.as_table().and_then(|t| t.keys().find(|k| !known.contains(&k.as_str()))) {
        // Taken for a detail, a misspelled `bot` would give the group away.
        return Err(format!("unknown field {key}"));
    }
    let g: FileGroup = section(Some(v))?;
    let mode = match g.read.as_deref() {
        None | Some("mentions") => GroupMode::Mentions,
        Some("all") => GroupMode::All,
        Some(_) => return Err("read must be mentions or all".into()),
    };
    let anyone = match g.senders.as_deref() {
        None | Some("allowed") => false,
        Some("anyone") => true,
        Some(_) => return Err("senders must be allowed or anyone".into()),
    };
    Ok((g.bot.map(|b| b.trim().to_string()).filter(|b| !b.is_empty()), mode, anyone))
}

const NOBODY: &str = "so no bot answers or writes there";

fn connection(value: toml::Value, at: &str, central: &mut Central) -> Result<ConnectorConfig, String> {
    let f: FileConnection = section(Some(value))?;
    let mut errors = Errors(Vec::new());
    if f.connector.id.is_empty() {
        return Err("id: missing".into());
    }
    let mut c = config::connector_config(f.connector, "connection", &mut errors);
    if !channel_name(&c.channel) {
        errors.add("channel", "must be lowercase letters, digits, - or _");
    }
    if !errors.0.is_empty() {
        return Err(errors.0.join("; "));
    }
    c.platform = f.platform.map(|p| p.trim().to_lowercase()).filter(|p| !p.is_empty());
    let mut route = Route::default();
    let mut bad = Vec::new();
    if let Some(bot) = f.bot.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        if central.knows(&bot) {
            route.bot = Some(bot);
        } else {
            bad.push("bot names a bot this relay does not have, so nobody answers there".to_string());
        }
    }
    for g in f.group {
        let Some(id) = group_id(&g) else {
            bad.push("a [[connection.group]] has no id that can be read, so no bot writes to a group that is not listed, and none is left".to_string());
            route.unclear = true;
            continue;
        };
        if let Some(same) = route.groups.iter_mut().find(|x| x.id == id) {
            // Which of the two is meant is a guess, and a wrong one shows a chat to the wrong bot.
            same.bot = None;
            same.closed = true;
            bad.push(format!("group {id} is listed twice, {NOBODY}"));
            continue;
        }
        let mut entry = GroupRoute { id, ..GroupRoute::default() };
        match group_entry(g) {
            Ok((bot, mode, anyone)) => {
                (entry.mode, entry.anyone) = (mode, anyone);
                entry.closed = bot.as_ref().is_some_and(|b| !central.knows(b));
                if entry.closed {
                    bad.push(format!("group {} names a bot this relay does not have, {NOBODY}", entry.id));
                } else {
                    entry.bot = bot;
                }
            }
            Err(e) => {
                bad.push(format!("group {}: {e}, {NOBODY}", entry.id));
                entry.closed = true;
            }
        }
        route.groups.push(entry);
    }
    for message in bad {
        central.note("connection", at, message);
    }
    if !c.settings.is_object() {
        c.settings = json!({});
    }
    let people: Vec<Value> = f
        .people
        .iter()
        .map(|v| match v {
            toml::Value::String(s) => json!(s),
            other => json!(other.to_string()),
        })
        .collect();
    c.settings["allowed"] = Value::Array(people);
    c.route = Some(route);
    Ok(c)
}

/// A bot knows each of its connections by one name. Two with the same name could not be told
/// apart in what it is told and in what it sends, so the later one stays without that bot.
fn one_name_per_bot(connectors: &mut [ConnectorConfig], central: &mut Central) {
    let bots = central.bots.clone();
    for b in &bots {
        let mut names: Vec<String> = Vec::new();
        for c in connectors.iter_mut().filter(|c| c.enabled) {
            let name = b.channels.get(&c.id).unwrap_or(&c.channel).clone();
            let Some(route) = c.route.as_mut().filter(|r| r.bots().contains(&b.id.as_str())) else {
                continue;
            };
            if !names.contains(&name) {
                names.push(name);
                continue;
            }
            let mine = |x: &Option<String>| x.as_deref() == Some(b.id.as_str());
            if mine(&route.bot) {
                route.bot = None;
            }
            for g in route.groups.iter_mut().filter(|g| mine(&g.bot)) {
                g.bot = None;
                g.closed = true;
            }
            central.note(
                "connection",
                &c.id,
                format!(
                    "{} has another connection named {name}. Give this one a name of its own under [bot.channels]",
                    b.name
                ),
            );
        }
    }
}

/// What the connector gets: every person, every listed group, and the widest reading any group
/// asks for. The hub then applies each group's own rule, also that nobody answers there: a bot
/// that comes or goes must not reconnect the account.
pub(crate) fn combine(c: &mut ConnectorConfig) {
    let Some(route) = &c.route else { return };
    let mode = if route.groups.is_empty() {
        GroupMode::Off
    } else if route.groups.iter().any(|g| g.mode == GroupMode::All) {
        GroupMode::All
    } else {
        GroupMode::Mentions
    };
    let ids: Vec<&str> = route.groups.iter().map(|g| g.id.as_str()).collect();
    let senders = if route.groups.iter().any(|g| g.anyone) { "anyone" } else { "allowed" };
    c.settings["groups"] = json!(mode.as_str());
    c.settings["allowedGroups"] = json!(ids);
    c.settings["groupSenders"] = json!(senders);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(text: &str) -> Result<Config, String> {
        let dir = std::env::temp_dir().join("relay-central-config");
        config::parse(text, &dir.join("relay.toml"), &Env::new(), &dir)
    }

    fn central(c: &Config) -> &Central {
        c.central.as_ref().unwrap()
    }

    const FILE: &str = r#"
version = 2
state_dir = "shared"

[transcription]
ffmpeg = "ffmpeg"
language = "en"

[[bot]]
id = "nova"
name = "Nova"
state_dir = "nova-data"
[bot.webhook]
url = "https://example.com/hooks/nova"
[bot.transcription]
enabled = true

[[bot]]
id = "atlas"
name = "Atlas"
[bot.debounce]
quiet_ms = 100

[[connection]]
id = "whatsapp"
kind = "external"
channel = "whatsapp"
command = ["whatsmeow-connector"]
bot = "nova"
people = ["+1 555 010 0100"]
[[connection.group]]
id = "120300000000000001@g.us"
bot = "nova"
[[connection.group]]
id = "120300000000000002@g.us"
bot = "atlas"
read = "all"
senders = "anyone"
[[connection.group]]
id = "120300000000000003@g.us"
"#;

    #[test]
    fn reads_bots_and_who_answers_where() {
        let c = load(FILE).unwrap();
        let k = central(&c);
        assert_eq!(k.problems, []);
        let [nova, atlas] = &k.bots[..] else { panic!("two bots") };
        assert!(nova.state_dir.ends_with("nova-data") && nova.database.ends_with("nova-data/relay.db"));
        assert!(atlas.state_dir.ends_with("shared/bots/atlas"));
        assert!(nova.transcription.enabled() && !atlas.transcription.enabled());
        assert_eq!((atlas.debounce.quiet_ms, nova.debounce.quiet_ms), (100, 8_000));
        assert!(nova.restricted_files && atlas.webhook.url.is_none());
        let wa = &c.connectors[0];
        assert_eq!(wa.allowed(), ["15550100100"]);
        let route = wa.route.as_ref().unwrap();
        assert_eq!(route.bots(), ["nova", "atlas"]);
        // The connector gets the widest rule and every listed group; the hub refuses the one without a bot.
        let groups = wa.groups();
        assert_eq!((groups.mode, groups.anyone, groups.allowed.len()), (GroupMode::All, true, 3));
        assert!(route.group("120300000000000003@g.us").unwrap().bot.is_none());
        assert!(c.database.ends_with("shared/connections.db"));
    }

    #[test]
    fn a_mistake_switches_off_only_its_own_part() {
        let text = FILE.replace("quiet_ms = 100", "quiet_ms = \"soon\"").replace(
            "[[connection]]",
            "[[connection]]\nid = \"broken\"\nkind = \"pigeon\"\n\n[[connection]]",
        );
        let c = load(&text).unwrap();
        let k = central(&c);
        assert_eq!(k.bots.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(), ["nova"]);
        assert!(k.problem_of("bot", "atlas").is_some());
        assert!(!k.problem_of("bot", "atlas").unwrap().contains("soon"), "a value is never quoted");
        assert!(k.problem_of("connection", "broken").unwrap().contains("kind"));
        // The group stays Atlas's: it is off, not free for another bot.
        assert_eq!(c.connectors.len(), 1);
        let route = c.connectors[0].route.as_ref().unwrap();
        assert_eq!(route.group("120300000000000002@g.us").unwrap().bot.as_deref(), Some("atlas"));
        // The relay itself needs a readable file and a sound [api].
        assert!(load("version = 2\n[api]\nlisten = \"nowhere\"").unwrap_err().contains("listen address"));
        assert!(load("version = 2\n[[bot]").is_err());
        assert!(load("version = 3").unwrap_err().contains("update orca-relay"));
    }

    #[test]
    fn a_group_listed_twice_and_an_unknown_bot_belong_to_nobody() {
        let text = FILE.replace("120300000000000003@g.us", "120300000000000002@g.us").replacen(
            "bot = \"nova\"",
            "bot = \"comet\"",
            1,
        );
        let c = load(&text).unwrap();
        let route = c.connectors[0].route.as_ref().unwrap();
        assert!(route.group("120300000000000002@g.us").unwrap().bot.is_none());
        assert!(route.bot.is_none());
        assert_eq!(central(&c).problems.iter().filter(|p| !p.off).count(), 2);
    }

    #[test]
    fn a_misplaced_group_leaves_only_what_it_may_mean_unclear() {
        let unclear = |text: &str| {
            let c = load(text).unwrap();
            let marks: Vec<bool> = c.connectors.iter().map(|c| c.route.as_ref().unwrap().unclear).collect();
            (marks, central(&c).problems.iter().map(|p| p.message.clone()).collect::<Vec<_>>())
        };
        let more = "\n[[connection]]\nid = \"tg\"\nkind = \"telegram\"\nbot = \"nova\"\n[connection.settings]\ntoken = \"x\"\n\n[[connection]]\nid = \"wa2\"\nkind = \"whatsapp-rust\"\nchannel = \"whatsapp-2\"\nbot = \"nova\"\n";
        let file = format!("{FILE}{more}");
        assert_eq!(unclear(&file), (vec![false; 3], vec![]), "nothing is closed without a mistake");
        let group = |id: &str| format!("[[connection.group]]\nid = \"{id}\"\nbot = \"atlas\"\n");
        // Below wa2, where a Telegram group cannot be.
        let (marks, told) = unclear(&format!("{file}{}", group("-1002")));
        assert_eq!(marks, [false, true, true]);
        assert!(told[0].contains("id -1002") && told[0].contains("below connection tg."), "{told:?}");
        // No group of any of them.
        assert_eq!(unclear(&format!("{file}{}", group("1002"))).0, [true; 3]);
        // A plain value is no section.
        assert_eq!(unclear(&file.replacen("version = 2", "version = 2\nnote = \"x\"", 1)).0, [false; 3]);
        for (section, name) in [
            ("[[group]]\nid = \"-1002\"", "[[group]] (id -1002)"),
            ("[[conection.group]]\nid = \"-1002\"", "[[conection.group]] (id -1002)"),
            ("[groups.\"-1002\"]\nbot = \"atlas\"", "[groups.-1002]"),
            ("[[connection.gruop]]\nid = \"-1002\"", "[[connection.gruop]] (id -1002)"),
            ("[[bot.group]]\nid = \"-1002\"", "[[bot.group]] (id -1002)"),
        ] {
            let (marks, told) = unclear(&format!("{file}{section}\n"));
            assert_eq!(marks, [true; 3], "{section}");
            assert!(told.len() == 1 && told[0].contains(&format!("unknown section {name}:")), "{told:?}");
        }
    }

    #[test]
    fn bots_cannot_share_folders_tokens_or_ids() {
        let token = "0123456789abcdef0123456789abcdef";
        let bot = |id: &str, extra: &str| format!("[[bot]]\nid = \"{id}\"\n{extra}\n");
        let off = |a: String, b: String| {
            let c = load(&format!("version = 2\n[api]\nadmin_token = \"{0}\"\n{a}{b}", token.to_uppercase()))
                .unwrap();
            central(&c).problem_of("bot", "b").map(String::from)
        };
        assert_eq!(off(bot("a", ""), bot("b", "")), None);
        for (a, b) in [
            ("state_dir = \"x\"", "state_dir = \"x\""),
            ("state_dir = \"x\"", "state_dir = \"x/inner\""),
            ("state_dir = \"x\"", "state_dir = \"y/../x\""),
            ("inbox_dir = \"media\"", "state_dir = \"media\""),
            ("", "state_dir = \"data/connectors/whatsapp\""),
            ("", "state_dir = \".\""),
            (&format!("token = \"{token}\""), &format!("token = \"{token}\"")),
            ("", &format!("token = \"{}\"", token.to_uppercase())),
        ] {
            let problem = off(bot("a", a), bot("b", b));
            assert!(problem.is_some_and(|p| !p.contains(token)), "{a} / {b}");
        }
        assert!(off(bot("b", ""), bot("b", "")).is_some());
    }

    #[test]
    fn two_connections_of_one_name_need_a_second_name() {
        let second = "\n[[connection]]\nid = \"second\"\nkind = \"whatsapp-rust\"\nchannel = \"whatsapp\"\nbot = \"atlas\"\npeople = [\"+1 555 010 0101\"]\n";
        let c = load(&format!("{FILE}{second}")).unwrap();
        assert!(c.connectors[1].route.as_ref().unwrap().bot.is_none());
        assert!(central(&c).problems[0].message.contains("[bot.channels]"));
        let named =
            FILE.replace("name = \"Atlas\"", "name = \"Atlas\"\nchannels = { second = \"whatsapp-2\" }");
        let c = load(&format!("{named}{second}")).unwrap();
        assert_eq!(central(&c).problems, []);
        assert_eq!(c.connectors[1].route.as_ref().unwrap().bot.as_deref(), Some("atlas"));
        // By platform, not by name: its numbers are cleaned too.
        let renamed = second.replace("channel = \"whatsapp\"", "channel = \"whatsapp-2\"");
        let c = load(&format!("{FILE}{renamed}")).unwrap();
        assert_eq!(c.connectors[1].allowed(), ["15550100101"]);
    }

    #[test]
    fn the_documented_example_works() {
        let docs = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/reference.md");
        let docs = std::fs::read_to_string(docs).unwrap().replace("\r\n", "\n");
        let example = docs.split("```toml\n").find(|t| t.starts_with("version = 2")).unwrap();
        let example = example.split("```").next().unwrap();
        let text: Vec<String> = example
            .lines()
            .map(|l| match l.split_once("\"<") {
                Some((key, _)) => format!("{key}\"https://example.com/hook\""),
                None => l.to_string(),
            })
            .collect();
        let c = load(&text.join("\n")).unwrap();
        let k = central(&c);
        assert_eq!(k.problems, []);
        assert_eq!(
            (k.bots.len(), c.connectors[0].route.as_ref().unwrap().bots()),
            (2, vec!["nova", "atlas"])
        );
    }
}
