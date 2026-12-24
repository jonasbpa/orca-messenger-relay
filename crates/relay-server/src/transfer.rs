//! The settings of a relay for one bot as sections of a file for several, and back. Only text:
//! `moves.rs` stops, moves and starts what belongs to it. Secrets go from file to file and are
//! never shown.

use std::path::{Path, PathBuf};

use relay_store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use toml_edit::{ArrayOfTables, DocumentMut, Item, Table, TableLike, value};

use crate::config::{self, Config, ConnectorConfig, Env, GroupMode, absolute};
use crate::manage::{EditError, central_doc, entry, put, set_setting, string_array};

/// A connection of a moved relay: its id there and here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Carried {
    pub old: String,
    pub new: String,
    /// The account it was connected with, if the relay knew.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// Which bot a relay moves with, and what of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct For {
    pub id: String,
    pub name: String,
    /// The bot comes with the relay: its settings and its data. Otherwise it is here already and
    /// only the connections move.
    pub comes: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub send_dirs: Vec<PathBuf>,
}

/// The settings of a relay for one bot.
pub(crate) struct Old {
    pub config: Config,
    doc: DocumentMut,
    base: PathBuf,
}

fn conflict(m: impl Into<String>) -> EditError {
    EditError::Conflict(m.into())
}

/// Settings a connection of a relay for several has under other names.
const ROUTED: [&str; 4] = ["allowed", "groups", "allowedGroups", "groupSenders"];
/// Settings of the relay's own connectors that name a file or folder.
const PATHS: [&str; 2] = ["db", "authDir"];

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A copy without the place and the comments it had in its file.
fn fresh(t: &dyn TableLike) -> Table {
    let mut out = Table::new();
    for (key, item) in t.iter() {
        out.insert(key, fresh_item(item));
    }
    out
}

fn fresh_item(item: &Item) -> Item {
    match item {
        Item::Value(v) => {
            let mut v = v.clone();
            v.decor_mut().clear();
            Item::Value(v)
        }
        Item::Table(t) => Item::Table(fresh(t)),
        Item::ArrayOfTables(a) => {
            let mut out = ArrayOfTables::new();
            a.iter().for_each(|t| out.push(fresh(t)));
            Item::ArrayOfTables(out)
        }
        Item::None => Item::None,
    }
}

/// What an item says, however it is written.
fn meaning(item: Option<&Item>) -> Value {
    fn table(t: &dyn TableLike) -> Value {
        Value::Object(t.iter().map(|(k, v)| (k.to_string(), meaning(Some(v)))).collect::<Map<_, _>>())
    }
    fn plain(v: &toml_edit::Value) -> Value {
        match v {
            toml_edit::Value::String(s) => json!(s.value()),
            toml_edit::Value::Integer(n) => json!(n.value()),
            toml_edit::Value::Float(n) => json!(n.value()),
            toml_edit::Value::Boolean(b) => json!(b.value()),
            toml_edit::Value::Datetime(d) => json!(d.value().to_string()),
            toml_edit::Value::Array(a) => a.iter().map(plain).collect(),
            toml_edit::Value::InlineTable(t) => table(t),
        }
    }
    match item {
        None | Some(Item::None) => Value::Null,
        Some(Item::Value(v)) => plain(v),
        Some(Item::Table(t)) => table(t),
        Some(Item::ArrayOfTables(a)) => a.iter().map(|t| table(t)).collect(),
    }
}

/// Writes paths that were relative to the old file as whole ones.
fn whole(t: &mut dyn TableLike, keys: &[&str], base: &Path) {
    for key in keys {
        if let Some(path) = t.get(key).and_then(Item::as_str).map(|p| absolute(base, p)) {
            put(t, key, text(&path).into());
        }
    }
}

/// A part of a command that names a file next to the settings file, as a whole path.
fn whole_part(i: usize, part: &str, base: &Path) -> String {
    let here = base.join(part);
    let program = i == 0 && part.contains(['/', '\\']);
    if program || (part.contains(['/', '\\', '.']) && here.exists()) { text(&here) } else { part.into() }
}

/// Paths in a connection's own folder go with the folder.
fn relocate(settings: &mut dyn TableLike, from: &Path, to: &Path) {
    let moved: Vec<(String, String)> = settings
        .iter()
        .filter_map(|(key, item)| {
            let rest = Path::new(item.as_str()?).strip_prefix(from).ok()?.to_path_buf();
            Some((key.to_string(), text(&to.join(rest))))
        })
        .collect();
    for (key, path) in moved {
        put(settings, &key, path.into());
    }
}

fn set_or_remove(t: &mut Table, key: &str, item: Option<Item>) {
    match item {
        Some(item) => {
            t.insert(key, item);
        }
        None => {
            t.remove(key);
        }
    }
}

/// How a connector of a relay for one bot treats groups.
type Groups = (GroupMode, Vec<String>, bool);

impl Old {
    pub fn read(file: &Path) -> Result<Self, EditError> {
        let text = std::fs::read_to_string(file)
            .map_err(|e| conflict(format!("The settings of that relay cannot be read: {e}.")))?;
        Self::parse(&text, file)
    }

    pub fn parse(text: &str, file: &Path) -> Result<Self, EditError> {
        let base = file.parent().unwrap_or(Path::new(".")).to_path_buf();
        let config = config::parse(text, file, &Env::new(), &base)
            .map_err(|e| conflict(format!("The settings of that relay have a mistake: {e}")))?;
        if config.central.is_some() {
            return Err(conflict("That relay serves several bots already."));
        }
        let doc: DocumentMut =
            text.parse().map_err(|_| conflict("The settings of that relay cannot be read as TOML."))?;
        if doc.get("connector").is_some_and(|c| !c.is_array_of_tables()) {
            return Err(conflict(
                "In the settings of that relay, write each connector as a [[connector]] section.",
            ));
        }
        Ok(Self { config, doc, base })
    }

    pub fn text(&self) -> String {
        self.doc.to_string()
    }

    /// The folder of one of its connections.
    pub fn folder(&self, id: &str) -> PathBuf {
        self.config.state_dir.join("connectors").join(id)
    }

    /// The `[[bot]]` section of its bot.
    fn bot(&self, who: &For) -> Table {
        let c = &self.config;
        let mut t = Table::new();
        t.insert("id", value(who.id.as_str()));
        t.insert("name", value(who.name.as_str()));
        t.insert("state_dir", value(text(&c.state_dir)));
        if c.inbox_dir != c.state_dir.join("inbox") {
            t.insert("inbox_dir", value(text(&c.inbox_dir)));
        }
        if c.database != c.state_dir.join("relay.db") {
            t.insert("database", value(text(&c.database)));
        }
        let dirs = if c.api.send_dirs.is_empty() { &who.send_dirs } else { &c.api.send_dirs };
        if !dirs.is_empty() {
            t.insert("send_dirs", value(string_array(&dirs.iter().map(|d| text(d)).collect::<Vec<_>>())));
        }
        for key in ["webhook", "debounce", "questions"] {
            if let Some(section) = self.doc.get(key).and_then(Item::as_table_like).filter(|s| !s.is_empty()) {
                let mut section = fresh(section);
                whole(&mut section, &["token_file", "signing_key_file"], &self.base);
                t.insert(key, Item::Table(section));
            }
        }
        let voice = &c.transcription;
        let mut section = Table::new();
        // A file from before the switch tried to transcribe whenever it had a model.
        section.insert("enabled", value(voice.enabled.unwrap_or(voice.model.is_some())));
        section.insert("language", value(voice.language.as_str()));
        section.insert("echo", value(voice.echo));
        t.insert("transcription", Item::Table(section));
        t
    }

    /// The `[[connection]]` section of one of its connectors, with its data in `to`.
    fn connection(&self, c: &ConnectorConfig, new: &str, bot: &str, to: &Path) -> Table {
        let mut doc = self.doc.clone();
        let none = Table::new();
        let from = entry(&mut doc, "connector", &c.id).map_or(&none, |t| &*t);
        let mut t = Table::new();
        t.insert("id", value(new));
        t.insert("kind", value(c.kind.as_str()));
        t.insert("channel", value(c.channel.as_str()));
        for key in ["command", "name", "folder", "approved", "secrets"] {
            if let Some(item) = from.get(key) {
                t.insert(key, fresh_item(item));
            }
        }
        whole(&mut t, &["folder"], &self.base);
        // A program that is started from its own folder keeps its command: it was approved so.
        if c.approved.is_none() && !c.command.is_empty() {
            let command: Vec<String> =
                c.command.iter().enumerate().map(|(i, part)| whole_part(i, part, &self.base)).collect();
            t.insert("command", value(string_array(&command)));
        }
        t.insert("enabled", value(c.enabled));
        t.insert("bot", value(bot));
        t.insert("people", value(string_array(&c.allowed())));
        let mut settings = from.get("settings").and_then(Item::as_table_like).map(fresh).unwrap_or_default();
        ROUTED.iter().for_each(|key| {
            settings.remove(key);
        });
        if c.approved.is_none() {
            whole(&mut settings, &PATHS, &self.base);
        }
        relocate(&mut settings, &self.folder(&c.id), to);
        if !settings.is_empty() {
            t.insert("settings", Item::Table(settings));
        }
        let groups = c.groups();
        if groups.mode != GroupMode::Off && !groups.allowed.is_empty() {
            let mut list = ArrayOfTables::new();
            for id in &groups.allowed {
                let mut g = Table::new();
                g.insert("id", value(id.as_str()));
                g.insert("bot", value(bot));
                g.insert("read", value(groups.mode.as_str()));
                g.insert("senders", value(if groups.anyone { "anyone" } else { "allowed" }));
                list.push(g);
            }
            t.insert("group", Item::ArrayOfTables(list));
        }
        t
    }

    /// What of this relay works differently in one for several bots.
    pub fn notes(&self) -> Vec<String> {
        let mut notes = Vec::new();
        if !self.config.restricted_files() {
            notes.push(
                "The bot could send any file of this computer. From now on it sends files it received, files it uploads, and files in its own folders."
                    .into(),
            );
        }
        for c in self.config.connectors.iter().filter(|c| c.groups().mode == GroupMode::Off) {
            if !c.groups().allowed.is_empty() {
                notes.push(format!("Groups are off for {}, so its list of groups does not move.", c.channel));
            }
        }
        notes
    }
}

/// The file for several bots with the relay's sections, its connections switched off.
pub(crate) fn add(
    now: &str,
    old: &Old,
    who: &For,
    list: &[Carried],
    folder: impl Fn(&str) -> PathBuf,
) -> Result<String, EditError> {
    let mut doc = central_doc(now)?;
    let mut push = |section: &str, t: Table| {
        doc.entry(section)
            .or_insert_with(|| Item::ArrayOfTables(ArrayOfTables::new()))
            .as_array_of_tables_mut()
            .map(|a| a.push(t))
            .ok_or_else(|| conflict(format!("relay.toml: `{section}` is not a list of tables")))
    };
    if who.comes {
        push("bot", old.bot(who))?;
    }
    for c in list {
        let Some(config) = old.config.connectors.iter().find(|x| x.id == c.old) else { continue };
        let mut t = old.connection(config, &c.new, &who.id, &folder(&c.new));
        t.insert("enabled", value(false));
        push("connection", t)?;
    }
    // The first relay that can transcribe brings its programs.
    let voice = &old.config.transcription;
    if let Some(model) = voice.model.as_ref().filter(|_| who.comes) {
        let shared = doc.entry("transcription").or_insert_with(|| Item::Table(Table::new()));
        if let Some(t) = shared.as_table_like_mut().filter(|t| !t.contains_key("model")) {
            put(t, "model", model.as_str().into());
            put(t, "ffmpeg", voice.ffmpeg.as_str().into());
            if let Some(whisper) = &voice.whisper {
                put(t, "whisper", whisper.as_str().into());
            }
        }
    }
    for c in list {
        crate::manage::name_apart(&mut doc, &c.new)?;
    }
    Ok(doc.to_string())
}

/// Switches the connections on that were on in the old relay.
pub(crate) fn switch_on(now: &str, old: &Old, list: &[Carried]) -> Result<String, EditError> {
    let mut doc = central_doc(now)?;
    for c in list {
        let on = old.config.connectors.iter().any(|x| x.id == c.old && x.enabled);
        if let Some(t) = entry(&mut doc, "connection", &c.new).filter(|_| on) {
            put(t, "enabled", true.into());
        }
    }
    Ok(doc.to_string())
}

/// The file for several bots without what a move brought. What is gone already is no mistake.
pub(crate) fn take_out(now: &str, who: &For, list: &[Carried]) -> Result<String, EditError> {
    let mut doc = central_doc(now)?;
    if let Some(connections) = doc.get_mut("connection").and_then(Item::as_array_of_tables_mut) {
        connections.retain(|t| {
            let id = t.get("id").and_then(Item::as_str).map(str::trim);
            !list.iter().any(|c| Some(c.new.as_str()) == id)
        });
        if connections.is_empty() {
            doc.remove("connection");
        }
    }
    for bot in
        doc.get_mut("bot").and_then(Item::as_array_of_tables_mut).into_iter().flat_map(|b| b.iter_mut())
    {
        let Some(names) = bot.get_mut("channels").and_then(Item::as_table_like_mut) else { continue };
        list.iter().for_each(|c| {
            names.remove(&c.new);
        });
        if names.is_empty() {
            bot.remove("channels");
        }
    }
    let there = who.comes && entry(&mut doc, "bot", &who.id).is_some();
    let text = doc.to_string();
    if there { crate::manage::apply_remove_bot(&text, &who.id) } else { Ok(text) }
}

/// The groups of a connection as a relay for one bot can say them, and what gets lost.
fn groups_of(c: &ConnectorConfig, bot: &str) -> (Groups, bool) {
    let route = c.route.clone().unwrap_or_default();
    let mine: Vec<_> = route.groups.iter().filter(|g| g.bot.as_deref() == Some(bot)).collect();
    if mine.is_empty() {
        return ((GroupMode::Off, Vec::new(), false), false);
    }
    // Where they differ, the bot reads less and fewer people reach it, never more.
    let all = mine.iter().all(|g| g.mode == GroupMode::All);
    let anyone = mine.iter().all(|g| g.anyone);
    let differ = mine.iter().any(|g| (g.mode == GroupMode::All) != all || g.anyone != anyone);
    let mode = if all { GroupMode::All } else { GroupMode::Mentions };
    ((mode, mine.iter().map(|g| g.id.clone()).collect(), anyone), differ)
}

fn write_groups(t: &mut Table, (mode, ids, anyone): &Groups) -> Result<(), EditError> {
    set_setting(t, "groups", mode.as_str().into())?;
    set_setting(t, "allowedGroups", toml_edit::Value::Array(string_array(ids)))?;
    set_setting(t, "groupSenders", if *anyone { "anyone" } else { "allowed" }.into())
}

/// Why a connection cannot go back to a relay for one bot as it is now.
pub(crate) fn cannot_go_back(c: &ConnectorConfig, bot: &str) -> Option<&'static str> {
    let route = c.route.as_ref()?;
    if route.unclear || route.groups.iter().any(|g| g.closed) {
        return Some("has a mistake in its settings");
    }
    if route.bot.as_deref() != Some(bot) && route.groups.iter().any(|g| g.bot.as_deref() == Some(bot)) {
        return Some("has no bot for its private chats, which a relay for one bot cannot say");
    }
    None
}

/// The settings file of the old relay again, with what changed since the move: people, groups,
/// tokens, the webhook, connections added and removed. Also answers what it cannot say.
pub(crate) fn back(
    old: &Old,
    who: &For,
    list: &[Carried],
    now: &str,
    here: &Config,
    folder: impl Fn(&str) -> PathBuf,
) -> Result<(String, Vec<String>), EditError> {
    let mut shared = central_doc(now)?;
    let mut doc = old.doc.clone();
    let mut notes = Vec::new();
    let gone: Vec<&str> = old
        .config
        .connectors
        .iter()
        .map(|c| c.id.as_str())
        .filter(|id| !list.iter().any(|c| c.old == *id && here.connectors.iter().any(|x| x.id == c.new)))
        .collect();
    if let Some(connectors) = doc.get_mut("connector").and_then(Item::as_array_of_tables_mut) {
        connectors.retain(|t| !gone.contains(&t.get("id").and_then(Item::as_str).unwrap_or_default().trim()));
    }
    for c in list {
        let Some(config) = here.connectors.iter().find(|x| x.id == c.new) else { continue };
        let Some(section) = entry(&mut shared, "connection", &c.new) else { continue };
        let mut settings =
            section.get("settings").and_then(Item::as_table_like).map(fresh).unwrap_or_default();
        relocate(&mut settings, &folder(&c.new), &old.folder(&c.old));
        let (groups, less) = groups_of(config, &who.id);
        if less {
            notes.push(format!(
                "The groups of {} had different settings. A relay for one bot has one for all, so the stricter one is used.",
                config.channel
            ));
        }
        let people = config.allowed();
        let before = old.config.connectors.iter().find(|x| x.id == c.old);
        if let Some(before) = before {
            let was = old.connection(before, &c.new, &who.id, &old.folder(&c.old));
            let was_settings =
                was.get("settings").and_then(Item::as_table_like).map(fresh).unwrap_or_default();
            let t = entry(&mut doc, "connector", &c.old)
                .ok_or_else(|| conflict("The settings of the old relay changed meanwhile."))?;
            for key in ["command", "name", "folder", "approved", "secrets"] {
                if meaning(was.get(key)) != meaning(section.get(key)) {
                    set_or_remove(t, key, section.get(key).map(fresh_item));
                }
            }
            for (key, item) in settings.iter() {
                if meaning(was_settings.get(key)) != meaning(Some(item))
                    && let Some(v) = item.as_value()
                {
                    set_setting(t, key, v.clone())?;
                }
            }
            if let Some(kept) = t.get_mut("settings").and_then(Item::as_table_like_mut) {
                for (key, _) in was_settings.iter().filter(|(key, _)| !settings.contains_key(key)) {
                    kept.remove(key);
                }
            }
            if people != before.allowed() {
                set_setting(t, "allowed", toml_edit::Value::Array(string_array(&people)))?;
            }
            let b = before.groups();
            let same = if b.mode == GroupMode::Off || b.allowed.is_empty() {
                groups.0 == GroupMode::Off
            } else {
                (b.mode, b.allowed, b.anyone) == groups
            };
            if !same {
                write_groups(t, &groups)?;
            }
            if before.enabled != config.enabled {
                put(t, "enabled", config.enabled.into());
            }
            continue;
        }
        let mut t = Table::new();
        t.insert("id", value(c.old.as_str()));
        for key in ["kind", "command", "name", "folder", "approved", "secrets"] {
            if let Some(item) = section.get(key) {
                t.insert(key, fresh_item(item));
            }
        }
        // A relay for one bot tells the platform by this name.
        t.insert("channel", value(config.platform()));
        t.insert("enabled", value(config.enabled));
        t.insert("settings", Item::Table(settings));
        set_setting(&mut t, "allowed", toml_edit::Value::Array(string_array(&people)))?;
        write_groups(&mut t, &groups)?;
        doc.entry("connector")
            .or_insert_with(|| Item::ArrayOfTables(ArrayOfTables::new()))
            .as_array_of_tables_mut()
            .ok_or_else(|| conflict("The settings of the old relay cannot be written."))?
            .push(t);
    }
    if doc.get("connector").and_then(Item::as_array_of_tables).is_some_and(ArrayOfTables::is_empty) {
        doc.remove("connector");
    }
    if who.comes
        && let Some(section) = entry(&mut shared, "bot", &who.id)
    {
        let was = old.bot(who);
        let changed = |key: &str| meaning(was.get(key)) != meaning(section.get(key));
        if changed("name")
            && let Some(name) = section.get("name").and_then(Item::as_str)
        {
            put(doc.as_table_mut(), "bot_name", name.into());
        }
        for key in ["webhook", "debounce", "questions"] {
            if changed(key) {
                set_or_remove(doc.as_table_mut(), key, section.get(key).map(fresh_item));
            }
        }
        if changed("transcription")
            && let Some(now) = section.get("transcription").and_then(Item::as_table_like)
        {
            let voice = doc.entry("transcription").or_insert_with(|| Item::Table(Table::new()));
            for key in ["enabled", "language", "echo"] {
                if let (Some(t), Some(v)) = (voice.as_table_like_mut(), now.get(key).and_then(Item::as_value))
                {
                    put(t, key, v.clone());
                }
            }
        }
    }
    Ok((doc.to_string(), notes))
}

/// What a relay stores about a connection besides the files in its folder.
fn stored_as(id: &str) -> [String; 5] {
    [
        format!("connector:{id}:"),
        crate::core::contacts_key(id),
        crate::core::seen_groups_key(id),
        crate::core::requests_key(id),
        crate::core::invites_key(id),
    ]
}

/// Copies what one database knows of a connection into another, in place of what that has.
pub(crate) fn copy_stored(from: &Store, id: &str, to: &Store, as_id: &str) -> relay_store::Result<()> {
    let mut rows = Vec::new();
    for (i, (key, target)) in stored_as(id).iter().zip(stored_as(as_id)).enumerate() {
        for (found, value) in from.kv_with_prefix(key)? {
            // The first is a prefix; the others are whole keys.
            if i == 0 || found == *key {
                rows.push((format!("{target}{}", &found[key.len()..]), value));
            }
        }
    }
    forget_stored(to, as_id)?;
    to.replace_kv(&[], &rows)
}

/// Forgets what a database knows of a connection.
pub(crate) fn forget_stored(store: &Store, id: &str) -> relay_store::Result<()> {
    let [prefix, whole @ ..] = stored_as(id);
    store.replace_kv(&[prefix], &whole.map(|key| (key, String::new())))
}

/// The settings a relay for one bot runs with, wherever they came from (`RELAY_*` variables, an
/// `.env` file, a relay.toml), as one relay.toml. Holds its secrets.
pub fn as_file(c: &Config) -> String {
    fn plain(v: &Value) -> Option<toml_edit::Value> {
        Some(match v {
            Value::Null => return None,
            Value::Bool(b) => (*b).into(),
            Value::Number(n) => n.as_i64().map_or_else(|| n.as_f64().unwrap_or_default().into(), Into::into),
            Value::String(s) => s.as_str().into(),
            Value::Array(a) => toml_edit::Value::Array(a.iter().filter_map(plain).collect()),
            Value::Object(o) => toml_edit::Value::InlineTable(
                o.iter().filter_map(|(k, v)| Some((k.as_str(), plain(v)?))).collect(),
            ),
        })
    }
    fn section(entries: &[(&str, Value)]) -> Table {
        let mut t = Table::new();
        for (key, v) in entries {
            if let Some(v) = plain(v) {
                t.insert(key, value(v));
            }
        }
        t
    }
    let mut doc = DocumentMut::new();
    let top = [
        ("bot_name", json!(c.bot_name)),
        ("orca_bot_id", json!(c.orca_bot_id)),
        ("state_dir", json!(text(&c.state_dir))),
        ("inbox_dir", json!(text(&c.inbox_dir))),
        ("database", json!(text(&c.database))),
    ];
    for (key, v) in section(&top) {
        doc.insert(&key, v);
    }
    let dirs: Vec<String> = c.api.send_dirs.iter().map(|d| text(d)).collect();
    let path = |p: &Option<PathBuf>| json!(p.as_ref().map(|p| text(p)));
    let api = [
        ("listen", json!(c.api.listen.to_string())),
        ("token", json!(c.api.token)),
        ("admin_token", json!(c.api.admin_token)),
        ("allow_non_loopback", json!(c.api.allow_non_loopback)),
        ("public_url", json!(c.api.public_url)),
        ("tls_cert", path(&c.api.tls_cert)),
        ("tls_key", path(&c.api.tls_key)),
        ("send_dirs", json!(dirs)),
        ("restrict_files", json!(c.api.restrict_files)),
    ];
    let webhook = [
        ("url", json!(c.webhook.url)),
        ("token", json!(c.webhook.token)),
        ("signing_key", json!(c.webhook.signing_key.as_ref().map(|k| k.written()))),
        ("bot_label", json!(c.webhook.bot_label)),
        ("relay_label", json!(c.webhook.relay_label)),
    ];
    let debounce = [
        ("quiet_ms", json!(c.debounce.quiet_ms)),
        ("max_wait_ms", json!(c.debounce.max_wait_ms)),
        ("answer_quiet_ms", json!(c.debounce.answer_quiet_ms)),
        ("answer_max_wait_ms", json!(c.debounce.answer_max_wait_ms)),
    ];
    let voice = &c.transcription;
    let transcription = [
        ("enabled", json!(voice.enabled)),
        ("ffmpeg", json!(voice.ffmpeg)),
        ("whisper", json!(voice.whisper)),
        ("model", json!(voice.model)),
        ("language", json!(voice.language)),
        ("echo", json!(voice.echo)),
    ];
    let questions = [("all_label", json!(c.all_label))];
    for (key, entries) in [
        ("api", api.as_slice()),
        ("webhook", &webhook),
        ("debounce", &debounce),
        ("transcription", &transcription),
        ("questions", &questions),
    ] {
        doc.insert(key, Item::Table(section(entries)));
    }
    let mut connectors = ArrayOfTables::new();
    for x in &c.connectors {
        let command: Vec<String> = match x.approved {
            Some(_) => x.command.clone(),
            None => x.command.iter().enumerate().map(|(i, p)| whole_part(i, p, &c.base_dir)).collect(),
        };
        let mut t = section(&[
            ("id", json!(x.id)),
            ("kind", json!(x.kind)),
            ("channel", json!(x.channel)),
            ("command", if command.is_empty() { Value::Null } else { json!(command) }),
            ("name", json!(x.name)),
            ("folder", path(&x.folder)),
            ("approved", json!(x.approved)),
            ("secrets", if x.secrets.is_empty() { Value::Null } else { json!(x.secrets) }),
            ("enabled", json!(x.enabled)),
        ]);
        let mut settings = Table::new();
        for (key, v) in x.settings.as_object().into_iter().flatten() {
            if let Some(v) = plain(v) {
                settings.insert(key, value(v));
            }
        }
        whole(&mut settings, &PATHS, &c.base_dir);
        t.insert("settings", Item::Table(settings));
        connectors.push(t);
    }
    if !connectors.is_empty() {
        doc.insert("connector", Item::ArrayOfTables(connectors));
    }
    doc.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_from_variables_become_the_same_file() {
        let dir = std::env::temp_dir().join("relay-as-file");
        let env: Env = [
            ("RELAY_BOT_NAME", "Nova \"N\""),
            ("RELAY_PORT", "7799"),
            ("RELAY_API_TOKEN", "0123456789abcdef0123456789abcdef"),
            ("RELAY_STATE_DIR", "data"),
            ("RELAY_WEBHOOK_URL", "https://example.invalid/hooks/wh_a/key"),
            ("RELAY_WEBHOOK_SIGNING_KEY", "whsec_MDEyMzQ1Njc4OWFiY2RlZg=="),
            ("RELAY_DEBOUNCE_MS", "1234"),
            ("RELAY_TELEGRAM_BOT_TOKEN", "123:abc"),
            ("RELAY_TELEGRAM_ALLOWED_USERS", "42, 43"),
            ("RELAY_ALLOWED_NUMBERS", "15550100100"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .into();
        let from_env = config::load(None, &env, &dir).unwrap();
        let file = dir.join("imported").join("relay.toml");
        let from_file = Old::parse(&as_file(&from_env), &file).unwrap().config;
        let same = |a: &ConnectorConfig, b: &ConnectorConfig| {
            (&a.id, &a.kind, &a.channel, a.allowed(), a.groups(), a.enabled)
                == (&b.id, &b.kind, &b.channel, b.allowed(), b.groups(), b.enabled)
        };
        assert_eq!(from_env.connectors.len(), 2);
        assert!(from_env.connectors.iter().zip(&from_file.connectors).all(|(a, b)| same(a, b)));
        assert_eq!(from_env.webhook, from_file.webhook);
        assert_eq!(from_env.debounce, from_file.debounce);
        assert_eq!(from_env.transcription, from_file.transcription);
        assert_eq!((&from_env.database, &from_env.bot_name), (&from_file.database, &from_file.bot_name));
        assert_eq!(from_env.api, from_file.api);
    }

    #[test]
    fn groups_with_different_settings_go_back_with_the_stricter_ones() {
        let mut c = ConnectorConfig::default();
        let group = |id: &str, mode, anyone| config::GroupRoute {
            id: id.into(),
            bot: Some("nova".into()),
            mode,
            anyone,
            closed: false,
        };
        let groups = vec![group("-1", GroupMode::All, true), group("-2", GroupMode::Mentions, true)];
        c.route = Some(config::Route { bot: Some("nova".into()), groups, unclear: false });
        let (said, less) = groups_of(&c, "nova");
        assert_eq!((said, less), ((GroupMode::Mentions, vec!["-1".into(), "-2".into()], true), true));
        assert!(cannot_go_back(&c, "nova").is_none());
        c.route.as_mut().unwrap().bot = None;
        assert!(cannot_go_back(&c, "nova").is_some());
    }
}
