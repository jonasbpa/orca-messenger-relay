//! Connector settings through the API: `GET /v1/connectors` lists them (no secret ever goes out,
//! only whether one is set) and `PUT /v1/connectors/{id}` adds or changes one. This is what the
//! Orca plugin panel uses. An edit is written to `relay.toml` in place (comments and layout
//! kept), checked the way the relay loads its configuration, and then only the
//! connector it touches starts again (`connectors.rs`).
//!
//! The endpoints are deliberately narrow: a new connector comes from a fixed preset, and only
//! `enabled`, the allowlist, groups and the Telegram bot token can change. A connector of your
//! own (a command line) is added only with the session token of the discovery file, which only
//! programs of the relay's own user on its own machine can read; never with the admin token.

use std::path::Path;

use relay_connector::manifest::{IdFormat, Manifest, SettingKind};
use serde::Deserialize;
use serde_json::{Value, json};
use toml_edit::{Array, DocumentMut, Item, Table, value};

use crate::config::{self, Config, ConnectorConfig};

/// A connector the API can add: what it writes to `relay.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Preset {
    pub name: &'static str,
    pub kind: &'static str,
    pub channel: &'static str,
    pub command: &'static [&'static str],
}

pub const PRESETS: [Preset; 3] = [
    Preset { name: "telegram", kind: "telegram", channel: "telegram", command: &[] },
    Preset { name: "whatsmeow", kind: "external", channel: "whatsapp", command: &["whatsmeow-connector"] },
    Preset { name: "whatsapp-rust", kind: "whatsapp-rust", channel: "whatsapp", command: &[] },
];

/// The preset a configured connector matches, if any (`None`: a custom external connector).
pub fn preset_of(c: &ConnectorConfig) -> Option<&'static str> {
    match c.kind.as_str() {
        "telegram" => Some("telegram"),
        "whatsapp-rust" => Some("whatsapp-rust"),
        "external" if c.platform() == "whatsapp" => c.runs_whatsmeow().then_some("whatsmeow"),
        _ => None,
    }
}

/// Settings keys that hold a secret, per connector kind. The API says whether each is set and
/// never shows it.
fn secret_keys(kind: &str) -> &'static [&'static str] {
    match kind {
        "telegram" => &["token"],
        _ => &[],
    }
}

/// The body of `PUT /v1/connectors/{id}`. Every field is optional; what is left out stays.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Edit {
    /// Needed to add a connector: `telegram`, `whatsmeow` or `whatsapp-rust`.
    pub preset: Option<String>,
    pub enabled: Option<bool>,
    /// Who may talk: Telegram user ids, WhatsApp phone numbers (digits with country code).
    pub allowed: Option<Vec<String>>,
    /// People to add to or take out of `allowed` as it is when the edit is written, so an
    /// invite used meanwhile is not lost.
    pub add_allowed: Option<Vec<String>>,
    pub remove_allowed: Option<Vec<String>>,
    /// Telegram only: the bot token from @BotFather.
    pub token: Option<String>,
    /// Group chats: `off`, `mentions` (only messages that mention the bot or reply to it) or
    /// `all`.
    pub groups: Option<String>,
    /// Group chat ids the bot takes part in.
    pub allowed_groups: Option<Vec<String>>,
    /// Like `addAllowed` and `removeAllowed`, for `allowedGroups`.
    pub add_groups: Option<Vec<String>>,
    pub remove_groups: Option<Vec<String>>,
    /// Who may talk in those groups: `allowed` (the senders in `allowed`) or `anyone`.
    pub group_senders: Option<String>,
    /// Leave groups the owner has not allowed after a while (`autoLeave`), and after how many
    /// minutes (`autoLeaveMinutes`, 1 to 10080).
    pub auto_leave: Option<bool>,
    pub auto_leave_minutes: Option<u64>,
    /// Adding a connector of your own (instead of `preset`): the channel it serves...
    pub channel: Option<String>,
    /// ...and the program that runs it, with its arguments. The API takes these two only with
    /// the session token of the discovery file (a program on the relay's own machine).
    pub command: Option<Vec<String>>,
    /// The digest of the review the owner approved (`POST /v1/custom/review`): adds that
    /// connector, or approves it again after it changed. Session token only.
    pub review: Option<String>,
    /// The connector's own settings, as its manifest declares them; `null` or `""` clears one.
    /// Session token only.
    pub settings: Option<serde_json::Map<String, Value>>,
    /// A relay with several bots: who answers the private chats (an id; `""`: nobody).
    pub bot: Option<String>,
    /// A relay with several bots: its groups, each set by itself. Groups not named stay.
    pub routes: Option<Vec<RouteEdit>>,
    /// The review named by `review`, found and checked again by the API.
    #[serde(skip)]
    pub reviewed: Option<crate::custom::Review>,
    /// The approved manifest of the connector being edited.
    #[serde(skip)]
    pub manifest: Option<Manifest>,
}

/// One group of a connection in a relay with several bots. What is left out stays; a group that
/// is new goes to the bot of the private chats, which reads what mentions it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RouteEdit {
    pub id: String,
    /// `""`: nobody answers there.
    pub bot: Option<String>,
    /// `mentions` or `all`.
    pub read: Option<String>,
    /// `allowed` or `anyone`.
    pub senders: Option<String>,
    /// Forget the group.
    #[serde(default)]
    pub remove: bool,
}

impl Edit {
    /// Whether the edit sets the groups of a connection as a whole.
    fn groups_as_one(&self) -> bool {
        self.groups.is_some()
            || self.group_senders.is_some()
            || [&self.allowed_groups, &self.add_groups, &self.remove_groups].iter().any(|l| l.is_some())
    }

    /// Whether the edit adds a connector of its own (a command line).
    pub fn custom(&self) -> bool {
        self.channel.is_some() || self.command.is_some()
    }

    fn adds_or_removes(&self) -> bool {
        [&self.add_allowed, &self.remove_allowed, &self.add_groups, &self.remove_groups]
            .iter()
            .any(|l| l.is_some())
    }

    /// The same edit with whole lists, from what the connector has now.
    fn resolved(&self, now: Option<&ConnectorConfig>) -> Self {
        let allowed = now.map(|c| c.allowed()).unwrap_or_default();
        let groups = now.map(|c| c.groups().allowed).unwrap_or_default();
        Self {
            allowed: with_changes(
                self.allowed.as_ref(),
                allowed,
                self.add_allowed.as_ref(),
                self.remove_allowed.as_ref(),
            ),
            allowed_groups: with_changes(
                self.allowed_groups.as_ref(),
                groups,
                self.add_groups.as_ref(),
                self.remove_groups.as_ref(),
            ),
            ..self.clone()
        }
    }
}

const MAX_ARGS: usize = 64;

/// Checks a custom connector's channel and command line.
fn custom_connector(
    channel: Option<&str>,
    command: Option<&[String]>,
) -> Result<(String, Vec<String>), EditError> {
    let channel = channel_name(channel)?;
    let command = command.unwrap_or_default();
    if command.is_empty() || command[0].trim().is_empty() {
        return Err(invalid("command: the program that runs the connector, then its arguments"));
    }
    if command.len() > MAX_ARGS || command.iter().any(|a| a.len() > 4096 || a.contains('\0')) {
        return Err(invalid(format!("command: at most {MAX_ARGS} arguments of 4096 characters")));
    }
    Ok((channel, command.to_vec()))
}

fn channel_name(channel: Option<&str>) -> Result<String, EditError> {
    let channel = channel.map(str::trim).unwrap_or_default().to_ascii_lowercase();
    if channel.is_empty()
        || channel.len() > 40
        || !channel.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err(invalid("channel: lowercase letters, digits, - or _ (up to 40)"));
    }
    Ok(channel)
}

/// Why an edit was refused: a bad request (400) or a conflict with how the relay is set up (409).
#[derive(Debug, PartialEq, Eq)]
pub enum EditError {
    Invalid(String),
    Conflict(String),
}

impl EditError {
    pub fn message(&self) -> &str {
        match self {
            EditError::Invalid(m) | EditError::Conflict(m) => m,
        }
    }
}

pub(crate) fn invalid(m: impl Into<String>) -> EditError {
    EditError::Invalid(m.into())
}

const MAX_ALLOWED: usize = 200;

/// Checks and normalizes an allowlist for a channel.
fn allowed_list(channel: &str, format: IdFormat, list: &[String]) -> Result<Vec<String>, EditError> {
    if list.len() > MAX_ALLOWED {
        return Err(invalid(format!("allowed: at most {MAX_ALLOWED} entries")));
    }
    let mut out: Vec<String> = Vec::new();
    for raw in list {
        let entry = raw.trim();
        if entry.is_empty() {
            continue;
        }
        let normalized = match channel {
            "telegram" => {
                if !(entry.bytes().all(|b| b.is_ascii_digit()) && entry.len() <= 20) {
                    return Err(invalid("allowed: Telegram user ids are digits only"));
                }
                entry.to_string()
            }
            "whatsapp" => {
                let digits: String = entry.chars().filter(char::is_ascii_digit).collect();
                let other = entry.chars().any(|c| !(c.is_ascii_digit() || " +-().".contains(c)));
                if other || !(6..=20).contains(&digits.len()) {
                    return Err(invalid("allowed: WhatsApp numbers are digits with the country code"));
                }
                digits
            }
            _ if format == IdFormat::Digits => {
                let digits: String = entry.chars().filter(char::is_ascii_digit).collect();
                let other = entry.chars().any(|c| !(c.is_ascii_digit() || " +-().".contains(c)));
                if other || digits.is_empty() || digits.len() > 40 {
                    return Err(invalid("allowed: this connector's people are digits only"));
                }
                digits
            }
            _ => {
                if entry.chars().count() > 64 || entry.chars().any(char::is_control) {
                    return Err(invalid("allowed: entries are 1-64 printable characters"));
                }
                entry.to_string()
            }
        };
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    Ok(out)
}

const MAX_GROUPS: usize = 100;

/// Checks and normalizes a list of group chat ids for a channel.
pub(crate) fn group_list(channel: &str, list: &[String]) -> Result<Vec<String>, EditError> {
    if list.len() > MAX_GROUPS {
        return Err(invalid(format!("allowedGroups: at most {MAX_GROUPS} groups")));
    }
    let mut out: Vec<String> = Vec::new();
    for raw in list {
        let id = raw.trim();
        if id.is_empty() {
            continue;
        }
        let ok = match channel {
            // Group and supergroup ids are negative.
            "telegram" => id
                .strip_prefix('-')
                .is_some_and(|d| !d.is_empty() && d.len() <= 20 && d.bytes().all(|b| b.is_ascii_digit())),
            "whatsapp" => id.strip_suffix("@g.us").is_some_and(|u| {
                !u.is_empty() && u.len() <= 40 && u.bytes().all(|b| b.is_ascii_digit() || b == b'-')
            }),
            _ => id.chars().count() <= 128 && !id.chars().any(char::is_control),
        };
        if !ok {
            return Err(invalid(match channel {
                "telegram" => "allowedGroups: Telegram group ids are negative numbers",
                "whatsapp" => "allowedGroups: WhatsApp group ids end in @g.us",
                _ => "allowedGroups: ids are 1-128 printable characters",
            }));
        }
        if !out.iter().any(|g| g == id) {
            out.push(id.to_string());
        }
    }
    Ok(out)
}

/// A Telegram bot token as @BotFather gives it: `<digits>:<letters, digits, - and _>`.
fn telegram_token(token: &str) -> Result<String, EditError> {
    let token = token.trim();
    let ok = token.split_once(':').is_some_and(|(id, secret)| {
        (3..=20).contains(&id.len())
            && id.bytes().all(|b| b.is_ascii_digit())
            && (20..=100).contains(&secret.len())
            && secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    if ok {
        Ok(token.to_string())
    } else {
        Err(invalid("token: not a Telegram bot token (<digits>:<secret>)"))
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub(crate) fn string_array(items: &[String]) -> Array {
    let mut a = Array::new();
    for i in items {
        a.push(i.as_str());
    }
    a
}

/// Whether the file is one for several bots (`central.rs`).
fn several(doc: &DocumentMut) -> bool {
    doc.get("version").and_then(Item::as_integer) == Some(2)
}

/// What the file calls its connections.
fn section(doc: &DocumentMut) -> &'static str {
    if several(doc) { "connection" } else { "connector" }
}

/// The `[[<section>]]` entry with this id, if the file has one.
pub(crate) fn entry<'a>(doc: &'a mut DocumentMut, section: &str, id: &str) -> Option<&'a mut Table> {
    doc.get_mut(section)?
        .as_array_of_tables_mut()?
        .iter_mut()
        .find(|t| t.get("id").and_then(Item::as_str).map(str::trim) == Some(id))
}

/// The entry of a connection, if the file has one.
fn find<'a>(doc: &'a mut DocumentMut, id: &str) -> Option<&'a mut Table> {
    let section = section(doc);
    entry(doc, section, id)
}

/// Sets `key` in a table: an existing key keeps its comments and the spacing around its value.
pub(crate) fn put(t: &mut dyn toml_edit::TableLike, key: &str, mut v: toml_edit::Value) {
    match t.get_mut(key).and_then(Item::as_value_mut) {
        Some(old) => {
            *v.decor_mut() = old.decor().clone();
            *old = v;
        }
        None => {
            t.insert(key, Item::Value(v));
        }
    }
}

/// Writes one setting into a connector's `settings`, which may be a `[connector.settings]`
/// table or an inline table.
pub(crate) fn set_setting(table: &mut Table, key: &str, v: toml_edit::Value) -> Result<(), EditError> {
    let settings = table.entry("settings").or_insert_with(|| {
        let mut t = Table::new();
        t.set_implicit(false);
        Item::Table(t)
    });
    let settings = settings
        .as_table_like_mut()
        .ok_or_else(|| EditError::Conflict("relay.toml: this connector's settings are not a table".into()))?;
    put(settings, key, v);
    Ok(())
}

/// Writes the settings a manifest declares. A key that was ever a secret stays one: a later
/// manifest cannot make the relay show it.
fn own_settings(
    table: &mut Table,
    manifest: Option<&Manifest>,
    settings: &serde_json::Map<String, Value>,
) -> Result<(), EditError> {
    let mut secrets: Vec<String> = table
        .get("secrets")
        .and_then(Item::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    for (key, v) in settings {
        let setting = manifest
            .and_then(|m| m.setting(key))
            .ok_or_else(|| invalid("settings: this connector has no such setting"))?;
        if v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty()) {
            if let Some(t) = table.get_mut("settings").and_then(Item::as_table_like_mut) {
                t.remove(key);
            }
            continue;
        }
        let v = setting.value(v).map_err(|e| invalid(format!("{}: {e}", setting.label)))?;
        let v: toml_edit::Value = match &v {
            Value::Bool(b) => (*b).into(),
            Value::Number(n) => match n.as_i64() {
                Some(i) => i.into(),
                None => n.as_f64().unwrap_or_default().into(),
            },
            other => other.as_str().unwrap_or_default().into(),
        };
        if setting.kind == SettingKind::Secret && !secrets.contains(key) {
            secrets.push(key.clone());
        }
        set_setting(table, key, v)?;
    }
    if !secrets.is_empty() {
        put(table, "secrets", toml_edit::Value::Array(string_array(&secrets)));
    }
    Ok(())
}

/// The new text of `relay.toml` with the edit applied. `existing` is the connector as the relay
/// runs it (absent when it is added).
pub fn apply(
    text: &str,
    id: &str,
    edit: &Edit,
    existing: Option<&ConnectorConfig>,
) -> Result<String, EditError> {
    if !valid_id(id) {
        return Err(invalid("id: letters, digits, - or _"));
    }
    let mut doc: DocumentMut =
        text.parse().map_err(|_| EditError::Conflict("relay.toml could not be read as TOML".into()))?;
    let (kind, channel) = match existing {
        Some(c) => {
            if edit.preset.as_deref().is_some_and(|p| Some(p) != preset_of(c)) {
                return Err(invalid("preset: a connector's kind cannot change; add a new one instead"));
            }
            if edit.custom() {
                return Err(invalid("command: a connector's command cannot change; add a new one instead"));
            }
            if edit.reviewed.is_some() && (c.kind != "external" || preset_of(c).is_some()) {
                return Err(invalid("review: this connector is one of the relay's own"));
            }
            (c.kind.clone(), c.platform().to_string())
        }
        None if edit.reviewed.is_some() => {
            if edit.preset.is_some() || edit.command.is_some() {
                return Err(invalid("review: not together with preset or command"));
            }
            ("external".to_string(), channel_name(edit.channel.as_deref())?)
        }
        None if edit.custom() => {
            if edit.preset.is_some() {
                return Err(invalid("preset or command, not both"));
            }
            let (channel, _) = custom_connector(edit.channel.as_deref(), edit.command.as_deref())?;
            ("external".to_string(), channel)
        }
        None => {
            let name = edit.preset.as_deref().ok_or_else(|| invalid("preset: needed to add a connector"))?;
            let p = PRESETS
                .iter()
                .find(|p| p.name == name)
                .ok_or_else(|| invalid("preset: telegram, whatsmeow or whatsapp-rust"))?;
            (p.kind.to_string(), p.channel.to_string())
        }
    };
    let central = several(&doc);
    if central && edit.groups_as_one() {
        return Err(invalid(
            "groups: this relay serves several bots, so each group is set by itself (routes)",
        ));
    }
    if !central && (edit.bot.is_some() || edit.routes.is_some()) {
        return Err(EditError::Conflict("bot: this relay serves one bot".into()));
    }
    if edit.token.is_some() && !secret_keys(&kind).contains(&"token") {
        return Err(invalid(format!("token: the {kind} connector takes no token")));
    }
    let manifest = edit.reviewed.as_ref().and_then(|r| r.manifest.as_ref()).or(edit.manifest.as_ref());
    let format = manifest.and_then(|m| m.people.as_ref()).map(|p| p.format).unwrap_or_default();
    let allowed = edit.allowed.as_deref().map(|l| allowed_list(&channel, format, l)).transpose()?;
    let token = edit.token.as_deref().map(telegram_token).transpose()?;
    if edit.groups.as_deref().is_some_and(|g| config::GroupMode::parse(g).is_none()) {
        return Err(invalid("groups: off, mentions or all"));
    }
    if edit.group_senders.as_deref().is_some_and(|g| !matches!(g, "allowed" | "anyone")) {
        return Err(invalid("groupSenders: allowed or anyone"));
    }
    let allowed_groups = edit.allowed_groups.as_deref().map(|l| group_list(&channel, l)).transpose()?;

    if find(&mut doc, id).is_none() {
        // Another connection of the same kind needs a name of its own.
        let own_name = central.then(|| free_name(&channel, &channel_names(&doc)));
        let section = section(&doc);
        if existing.is_some() {
            return Err(EditError::Conflict(format!("connector {id} is not in relay.toml")));
        }
        let mut t = Table::new();
        t.insert("id", value(id));
        if edit.reviewed.is_some() {
            t.insert("kind", value("external"));
            t.insert("channel", value(channel.as_str()));
        } else if edit.custom() {
            let (channel, command) = custom_connector(edit.channel.as_deref(), edit.command.as_deref())?;
            t.insert("kind", value("external"));
            t.insert("channel", value(channel));
            t.insert("command", value(string_array(&command)));
        } else {
            let preset = PRESETS.iter().find(|p| p.kind == kind && p.channel == channel).expect("preset");
            t.insert("kind", value(preset.kind));
            if preset.kind == "external" {
                t.insert("channel", value(preset.channel));
                t.insert(
                    "command",
                    value(string_array(&preset.command.iter().map(|s| s.to_string()).collect::<Vec<_>>())),
                );
            }
        }
        if let Some(name) = own_name {
            t.insert("channel", value(name));
        }
        let tables = doc
            .entry(section)
            .or_insert_with(|| Item::ArrayOfTables(toml_edit::ArrayOfTables::new()))
            .as_array_of_tables_mut()
            .ok_or_else(|| EditError::Conflict(format!("relay.toml: `{section}` is not a list of tables")))?;
        tables.push(t);
    }
    let table = find(&mut doc, id).expect("present");
    if let Some(r) = &edit.reviewed {
        put(table, "command", toml_edit::Value::Array(string_array(&r.command)));
        put(table, "approved", r.digest.as_str().into());
        match r.folder.as_ref().and_then(|f| f.to_str()) {
            Some(f) => put(table, "folder", f.into()),
            None => {
                table.remove("folder");
            }
        }
        match &r.manifest {
            Some(m) => put(table, "name", m.name.as_str().into()),
            None => {
                table.remove("name");
            }
        }
    }
    if let Some(settings) = &edit.settings {
        own_settings(table, manifest, settings)?;
    }
    if let Some(enabled) = edit.enabled {
        put(table, "enabled", enabled.into());
    }
    if let Some(list) = allowed.or_else(|| existing.is_none().then(Vec::new)) {
        let list = toml_edit::Value::Array(string_array(&list));
        if central {
            put(table, "people", list);
        } else {
            set_setting(table, "allowed", list)?;
        }
    }
    if let Some(bot) = &edit.bot {
        put_bot(table, bot);
    }
    for route in edit.routes.iter().flatten() {
        edit_route(table, &channel, route)?;
    }
    if let Some(t) = token {
        set_setting(table, "token", t.into())?;
    }
    if let Some(g) = &edit.groups {
        set_setting(table, "groups", g.as_str().into())?;
    }
    if let Some(list) = allowed_groups {
        set_setting(table, "allowedGroups", toml_edit::Value::Array(string_array(&list)))?;
    }
    if let Some(g) = &edit.group_senders {
        set_setting(table, "groupSenders", g.as_str().into())?;
    }
    if let Some(on) = edit.auto_leave {
        set_setting(table, "autoLeave", on.into())?;
    }
    if let Some(m) = edit.auto_leave_minutes {
        if !(1..=7 * 24 * 60).contains(&m) {
            return Err(invalid("autoLeaveMinutes: 1 to 10080"));
        }
        set_setting(table, "autoLeaveMinutes", (m as i64).into())?;
    }
    if central {
        name_apart(&mut doc, id)?;
    }
    Ok(doc.to_string())
}

fn put_bot(t: &mut Table, bot: &str) {
    match bot.trim() {
        "" => {
            t.remove("bot");
        }
        bot => put(t, "bot", bot.into()),
    }
}

/// Changes, adds or removes one group of a connection.
fn edit_route(connection: &mut Table, platform: &str, edit: &RouteEdit) -> Result<(), EditError> {
    let ids = group_list(platform, std::slice::from_ref(&edit.id))?;
    let id = ids.first().ok_or_else(|| invalid("routes: each group needs its id"))?;
    if edit.read.as_deref().is_some_and(|r| !matches!(r, "mentions" | "all")) {
        return Err(invalid("routes: read is mentions or all"));
    }
    if edit.senders.as_deref().is_some_and(|s| !matches!(s, "allowed" | "anyone")) {
        return Err(invalid("routes: senders is allowed or anyone"));
    }
    let private = connection.get("bot").and_then(Item::as_str).map(String::from);
    let unreadable = || EditError::Conflict("relay.toml: `group` is not a list of tables".into());
    // A list written on one line becomes sections, which is what is edited here.
    if let Some(Item::Value(_)) = connection.get("group") {
        let groups = connection.remove("group").and_then(|g| g.into_array_of_tables().ok());
        connection.insert("group", Item::ArrayOfTables(groups.ok_or_else(unreadable)?));
    }
    let groups = connection
        .entry("group")
        .or_insert_with(|| Item::ArrayOfTables(toml_edit::ArrayOfTables::new()))
        .as_array_of_tables_mut()
        .ok_or_else(unreadable)?;
    let is_it = |t: &Table| match t.get("id") {
        Some(Item::Value(toml_edit::Value::Integer(n))) => n.value().to_string() == *id,
        other => other.and_then(Item::as_str).map(str::trim) == Some(id),
    };
    if edit.remove {
        groups.retain(|t| !is_it(t));
        if groups.is_empty() {
            connection.remove("group");
        }
        return Ok(());
    }
    if !groups.iter().any(is_it) {
        if groups.len() >= MAX_GROUPS {
            return Err(invalid(format!("routes: at most {MAX_GROUPS} groups")));
        }
        let mut t = Table::new();
        t.insert("id", value(id.as_str()));
        if let Some(bot) = private {
            t.insert("bot", value(bot));
        }
        groups.push(t);
    }
    // An edit that says everything leaves nothing of an entry with a mistake: not a second entry of
    // the group, nor a key that is not known. Otherwise a closed group could not be opened again.
    if edit.bot.is_some() && edit.read.is_some() && edit.senders.is_some() {
        let mut kept = false;
        groups.retain(|t| !is_it(t) || !std::mem::replace(&mut kept, true));
        let group = groups.iter_mut().find(|t| is_it(t)).expect("present");
        group.retain(|key, _| matches!(key, "id" | "bot" | "read" | "senders"));
        put(group, "id", id.as_str().into());
    }
    let group = groups.iter_mut().find(|t| is_it(t)).expect("present");
    if let Some(bot) = &edit.bot {
        put_bot(group, bot);
    }
    if let Some(read) = &edit.read {
        put(group, "read", read.as_str().into());
    }
    if let Some(senders) = &edit.senders {
        put(group, "senders", senders.as_str().into());
    }
    Ok(())
}

/// A connection as the names are worked out: its id, its channel and the bots it has.
struct Named {
    id: String,
    channel: String,
    bots: Vec<String>,
}

fn named(doc: &DocumentMut) -> Vec<Named> {
    let text = |t: &Table, key: &str| t.get(key).and_then(Item::as_str).map(|s| s.trim().to_string());
    let connections = doc.get("connection").and_then(Item::as_array_of_tables);
    connections
        .into_iter()
        .flatten()
        .map(|t| {
            let groups: Vec<String> = match t.get("group") {
                Some(Item::ArrayOfTables(a)) => a.iter().filter_map(|g| text(g, "bot")).collect(),
                Some(Item::Value(toml_edit::Value::Array(a))) => a
                    .iter()
                    .filter_map(|g| g.as_inline_table()?.get("bot")?.as_str().map(|s| s.trim().to_string()))
                    .collect(),
                _ => Vec::new(),
            };
            let kind = text(t, "kind").unwrap_or_default();
            let default = if kind == "whatsapp-rust" { "whatsapp".to_string() } else { kind };
            Named {
                id: text(t, "id").unwrap_or_default(),
                channel: text(t, "channel").unwrap_or(default),
                bots: text(t, "bot").into_iter().chain(groups).collect(),
            }
        })
        .collect()
}

/// The name a bot's section gives a connection.
fn alias(doc: &DocumentMut, bot: &str, connection: &str) -> Option<String> {
    let bots = doc.get("bot")?.as_array_of_tables()?;
    let bot = bots.iter().find(|t| t.get("id").and_then(Item::as_str).map(str::trim) == Some(bot))?;
    Some(bot.get("channels")?.as_table_like()?.get(connection)?.as_str()?.to_string())
}

/// Every channel name the file uses.
pub(crate) fn channel_names(doc: &DocumentMut) -> Vec<String> {
    let bots = doc.get("bot").and_then(Item::as_array_of_tables);
    let aliases = bots.into_iter().flatten().filter_map(|t| t.get("channels")?.as_table_like());
    let aliases = aliases.flat_map(|t| t.iter().filter_map(|(_, v)| v.as_str().map(String::from)));
    named(doc).into_iter().map(|c| c.channel).chain(aliases).collect()
}

/// `name`, or the first of `name-2`, `name-3`… that is free.
pub(crate) fn free_name(name: &str, taken: &[String]) -> String {
    let base: String = name.chars().take(36).collect();
    std::iter::once(name.to_string())
        .chain((2..).map(|n| format!("{base}-{n}")))
        .find(|n| !taken.contains(n))
        .unwrap_or_default()
}

/// A bot tells its connections apart by their names. Where this one has the name of another
/// that one of its bots already has, that bot gets a second name for it.
pub(crate) fn name_apart(doc: &mut DocumentMut, id: &str) -> Result<(), EditError> {
    let all = named(doc);
    let Some(this) = all.iter().find(|c| c.id == id) else { return Ok(()) };
    let mut bots = this.bots.clone();
    bots.sort();
    bots.dedup();
    for bot in bots {
        let name = |c: &Named| alias(doc, &bot, &c.id).unwrap_or_else(|| c.channel.clone());
        let others: Vec<String> =
            all.iter().filter(|c| c.id != id && c.bots.contains(&bot)).map(&name).collect();
        let now = name(this);
        if !others.contains(&now) {
            continue;
        }
        let free = free_name(&now, &[others, channel_names(doc)].concat());
        let Some(section) = entry(doc, "bot", &bot) else { continue };
        let names = section
            .entry("channels")
            .or_insert_with(|| Item::Table(Table::new()))
            .as_table_like_mut()
            .ok_or_else(|| EditError::Conflict("relay.toml: `channels` of a bot is not a table".into()))?;
        put(names, id, free.into());
    }
    Ok(())
}

/// Applies an edit to the relay's `relay.toml`: refused for connectors the environment sets,
/// checked as the relay would load it, then written (atomically, private). `connectors` are the
/// configured ones now. The caller applies the new file.
pub fn write(
    config: &Config,
    connectors: &[ConnectorConfig],
    id: &str,
    edit: &Edit,
) -> Result<(), EditError> {
    write_connector(config, connectors, id, |text, file, existing| {
        if !edit.adds_or_removes() {
            return apply(text, id, edit, existing);
        }
        let current = config::parse(text, file, &config.managed_env.0, &config.base_dir)
            .map_err(|_| EditError::Conflict("the current relay.toml could not be loaded".into()))?;
        let connector = current.connectors.iter().find(|c| c.id == id);
        apply(text, id, &edit.resolved(connector), existing)
    })
}

/// `list` (or `now`, when the edit replaces nothing) with some entries added and others gone.
fn with_changes(
    list: Option<&Vec<String>>,
    now: Vec<String>,
    add: Option<&Vec<String>>,
    remove: Option<&Vec<String>>,
) -> Option<Vec<String>> {
    if add.is_none() && remove.is_none() {
        return list.cloned();
    }
    let mut out = list.cloned().unwrap_or(now);
    out.retain(|x| !remove.is_some_and(|r| r.contains(x)));
    for x in add.into_iter().flatten() {
        if !out.contains(x) {
            out.push(x.clone());
        }
    }
    Some(out)
}

/// Adds an invited sender to the allowlist from disk, under the caller's edit lock.
pub(crate) fn allow_invited_sender(
    config: &Config,
    connectors: &[ConnectorConfig],
    id: &str,
    sender: &str,
) -> Result<(), EditError> {
    write_connector(config, connectors, id, |text, file, _| {
        let current = config::parse(text, file, &config.managed_env.0, &config.base_dir)
            .map_err(|_| EditError::Conflict("the current relay.toml could not be loaded".into()))?;
        let connector = current
            .connectors
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| EditError::Conflict("the connector is no longer configured".into()))?;
        let mut allowed = connector.allowed();
        if !allowed.iter().any(|id| id == sender) {
            allowed.push(sender.to_string());
        }
        apply(text, id, &Edit { allowed: Some(allowed), ..Edit::default() }, Some(connector))
    })
}

fn write_connector(
    config: &Config,
    connectors: &[ConnectorConfig],
    id: &str,
    update: impl FnOnce(&str, &Path, Option<&ConnectorConfig>) -> Result<String, EditError>,
) -> Result<(), EditError> {
    let file = config.file.as_deref().ok_or_else(|| {
        EditError::Conflict(
            "this relay runs without a relay.toml; its connectors come from RELAY_* variables".into(),
        )
    })?;
    let existing = connectors.iter().find(|c| c.id.eq_ignore_ascii_case(id));
    if let Some(c) = existing
        && c.id != id
    {
        return Err(EditError::Conflict(format!("a connector is already called {}", c.id)));
    }
    if config.env_managed.iter().any(|m| m == id) {
        return Err(EditError::Conflict(format!(
            "connector {id} is set by RELAY_* variables (environment or .env); change it there"
        )));
    }
    // A linked relay.toml stays a link: its target is what gets replaced.
    let file = &std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    let text = std::fs::read_to_string(file)
        .map_err(|e| EditError::Conflict(format!("cannot read {}: {e}", file.display())))?;
    let next = update(&text, file, existing)?;
    checked(config, file, &text, &next)?;
    write_private(file, &next)
        .map_err(|e| EditError::Conflict(format!("cannot write {}: {e}", file.display())))
}

/// The edited file as the relay would load it, with the same checks as at start and the
/// connector variables the relay runs with. With several bots a mistake switches off only its
/// part, so an edit that brings one is refused here.
pub(crate) fn checked(config: &Config, file: &Path, before: &str, next: &str) -> Result<Config, EditError> {
    let parse = |text: &str| config::parse(text, file, &config.managed_env.0, &config.base_dir);
    let parsed = parse(next).map_err(|e| {
        let e = e.strip_prefix("Invalid configuration:").unwrap_or(&e).trim().replace("\n  ", "; ");
        EditError::Invalid(e)
    })?;
    if let Some(central) = &parsed.central {
        let old = parse(before).ok().and_then(|c| c.central).map(|c| c.problems).unwrap_or_default();
        let new = central.problems.iter().find(|p| {
            !old.iter().any(|o| o.id == p.id && o.section == p.section && (o.off || o.message == p.message))
        });
        if let Some(p) = new {
            return Err(EditError::Invalid(p.message.clone()));
        }
    }
    Ok(parsed)
}

/// The new text of `relay.toml` without the connector `id`.
pub fn apply_remove(text: &str, id: &str) -> Result<String, EditError> {
    let mut doc: DocumentMut =
        text.parse().map_err(|_| EditError::Conflict("relay.toml could not be read as TOML".into()))?;
    let section = section(&doc);
    let tables = doc
        .get_mut(section)
        .and_then(Item::as_array_of_tables_mut)
        .ok_or_else(|| EditError::Conflict(format!("connector {id} is not in relay.toml")))?;
    let at = tables
        .iter()
        .position(|t| t.get("id").and_then(Item::as_str) == Some(id))
        .ok_or_else(|| EditError::Conflict(format!("connector {id} is not in relay.toml")))?;
    tables.remove(at);
    if tables.is_empty() {
        doc.remove(section);
    }
    // The names bots gave it go too.
    let bots = doc.get_mut("bot").filter(|_| section == "connection");
    for bot in bots.and_then(Item::as_array_of_tables_mut).into_iter().flat_map(|b| b.iter_mut()) {
        if let Some(names) = bot.get_mut("channels").and_then(Item::as_table_like_mut) {
            names.remove(id);
        }
    }
    Ok(doc.to_string())
}

/// Removes a connector from the relay's `relay.toml` (refused for connectors the environment
/// sets), checked and written like an edit. Its saved state (a WhatsApp session) stays in the
/// state folder. The caller applies the new file.
pub fn remove(config: &Config, connectors: &[ConnectorConfig], id: &str) -> Result<(), EditError> {
    let file = config.file.as_deref().ok_or_else(|| {
        EditError::Conflict(
            "this relay runs without a relay.toml; its connectors come from RELAY_* variables".into(),
        )
    })?;
    if !connectors.iter().any(|c| c.id == id) {
        return Err(EditError::Conflict(format!("unknown connector {id}")));
    }
    if config.env_managed.iter().any(|m| m == id) {
        return Err(EditError::Conflict(format!(
            "connector {id} is set by RELAY_* variables (environment or .env); change it there"
        )));
    }
    let file = &std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    let text = std::fs::read_to_string(file)
        .map_err(|e| EditError::Conflict(format!("cannot read {}: {e}", file.display())))?;
    let next = apply_remove(&text, id)?;
    checked(config, file, &text, &next)?;
    write_private(file, &next)
        .map_err(|e| EditError::Conflict(format!("cannot write {}: {e}", file.display())))
}

/// The body of `PUT /v1/settings`: relay-wide behavior. What is left out stays.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SettingsEdit {
    /// Reply to each voice note with its transcript (`[transcription] echo`).
    pub echo: Option<bool>,
    /// How long a chat stays quiet before its messages go to the bot (`[debounce] quiet_ms`).
    pub quiet_ms: Option<u64>,
    /// The Orca bot this relay serves (`orca_bot_id`); `""` removes it.
    pub orca_bot_id: Option<String>,
    /// The name the relay's own notices use for the bot (`bot_name`).
    pub bot_name: Option<String>,
    /// The bot's webhook URL (`[webhook] url`), copied from its automation's card in Orca.
    pub webhook_url: Option<String>,
    /// Replaces the URL's bearer credential. An empty string removes it.
    pub webhook_token: Option<String>,
    /// The webhook's Standard Webhooks secret (`[webhook] signing_key`, `whsec_...`).
    pub webhook_signing_key: Option<String>,
    /// Clears a bound Orca webhook only if its ID still matches the confirmation.
    pub clear_orca_hook: Option<String>,
    pub transcription: Option<TranscriptionEdit>,
}

impl SettingsEdit {
    /// Whether it sets something each bot has for itself, in a relay with several.
    fn of_a_bot(&self) -> bool {
        self.echo.is_some()
            || self.quiet_ms.is_some()
            || self.orca_bot_id.is_some()
            || self.bot_name.is_some()
            || self.webhook_url.is_some()
            || self.webhook_token.is_some()
            || self.webhook_signing_key.is_some()
            || self.clear_orca_hook.is_some()
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TranscriptionEdit {
    pub enabled: Option<bool>,
    pub ffmpeg: Option<String>,
    pub whisper: Option<String>,
    pub model: Option<String>,
    pub language: Option<String>,
}

impl TranscriptionEdit {
    pub fn changes_paths(&self) -> bool {
        self.ffmpeg.is_some() || self.whisper.is_some() || self.model.is_some()
    }
}

/// The public ID in the URL of an Orca webhook, as Orca itself reads it: the part after `hooks` at
/// the end of the path, with the private key behind it, or without when the key goes in a header.
/// Orca's service gives the address, so its host is not for us to know. The plugin has the same
/// rule (`webhooks.ts`).
pub(crate) fn orca_hook_id(url: &str) -> Option<String> {
    let url = reqwest::Url::parse(url).ok()?;
    let parts: Vec<&str> = url.path_segments()?.filter(|part| !part.is_empty()).collect();
    let id = match parts.as_slice() {
        [.., "hooks", id, _] | [.., "hooks", id] => *id,
        _ => return None,
    };
    let suffix = id.strip_prefix("wh_")?;
    (suffix.len() == 16 && suffix.bytes().all(|b| b.is_ascii_alphanumeric())).then(|| id.to_owned())
}

#[cfg(test)]
#[test]
fn clearing_webhook_checks_the_bound_orca_hook_without_disclosing_the_key() {
    let id = "wh_A1b2C3d4E5f6G7h8";
    let source = format!(
        "[webhook]\nurl = \"https://connector.orca.dev/hooks/{id}/fixture-key\"\n signing_key_file = \"fixture.txt\"\n"
    );
    assert_eq!(orca_hook_id(&format!("https://connector.orca.dev/hooks/{id}/key")).as_deref(), Some(id));
    // Orca's service chooses the host, and the key can go in a header instead.
    for url in [
        "https://hooks.example.invalid/hooks/{id}/key",
        "https://example.invalid/v1/hooks/{id}/key?x=1",
        "https://example.invalid/hooks/{id}/",
        "https://example.invalid/hooks/{id}",
    ] {
        assert_eq!(orca_hook_id(&url.replace("{id}", id)).as_deref(), Some(id), "{url}");
    }
    for url in [
        "https://example.invalid/{id}/key",
        "https://example.invalid/hooks/{id}/key/more",
        "https://example.invalid/hooks/wh_short/key",
        "https://example.invalid/?u=/hooks/{id}/key",
    ] {
        assert_eq!(orca_hook_id(&url.replace("{id}", id)), None, "{url}");
    }
    let edit = |id: &str| SettingsEdit { clear_orca_hook: Some(id.into()), ..SettingsEdit::default() };
    assert!(matches!(apply_settings(&source, &edit("wh_stale")), Err(EditError::Conflict(_))));
    let cleared = apply_settings(&source, &edit(id)).unwrap();
    assert!(!cleared.contains("fixture"));
    assert!(!cleared.contains("signing_key"));
}

#[cfg(test)]
#[test]
fn pasted_quoted_paths_are_unquoted() {
    assert_eq!(unquote("  \"C:\\tools\\whisper-cli.exe\" "), "C:\\tools\\whisper-cli.exe");
    assert_eq!(unquote("/opt/whisper-cli"), "/opt/whisper-cli");
    assert_eq!(unquote("\"half"), "\"half");
    let source = "[transcription]\nlanguage = \"auto\"\n";
    let quoted = if cfg!(windows) { "\"C:\\tools\\whisper-cli.exe\"" } else { "\"/opt/whisper-cli\"" };
    let edit = SettingsEdit {
        transcription: Some(TranscriptionEdit {
            whisper: Some(quoted.into()),
            ..TranscriptionEdit::default()
        }),
        ..SettingsEdit::default()
    };
    let next: toml::Table = toml::from_str(&apply_settings(source, &edit).unwrap()).unwrap();
    assert_eq!(next["transcription"]["whisper"].as_str(), Some(unquote(quoted)));
}

#[test]
fn opting_out_preserves_existing_transcription_files_and_language() {
    let source = "[transcription]\nmodel = \"models/current.bin\"\nlanguage = \"pt\"\necho = false\n";
    let edit = SettingsEdit {
        transcription: Some(TranscriptionEdit { enabled: Some(false), ..TranscriptionEdit::default() }),
        ..SettingsEdit::default()
    };
    let next: toml::Table = toml::from_str(&apply_settings(source, &edit).unwrap()).unwrap();
    assert_eq!(next["transcription"]["enabled"].as_bool(), Some(false));
    assert_eq!(next["transcription"]["model"].as_str(), Some("models/current.bin"));
    assert_eq!(next["transcription"]["language"].as_str(), Some("pt"));
    assert_eq!(next["transcription"]["echo"].as_bool(), Some(false));
}

/// Longest quiet time the API sets (the cap, `max_wait_ms`, is raised to it when lower).
pub const MAX_QUIET_MS: u64 = 120_000;

/// Sets a key of a table in `doc`, creating the table when the file has none.
fn set_in(doc: &mut Table, table: &str, key: &str, v: toml_edit::Value) -> Result<(), EditError> {
    let t = doc
        .entry(table)
        .or_insert_with(|| {
            let mut t = Table::new();
            t.set_implicit(false);
            Item::Table(t)
        })
        .as_table_like_mut()
        .ok_or_else(|| EditError::Conflict(format!("relay.toml: `{table}` is not a table")))?;
    put(t, key, v);
    Ok(())
}

/// The new text of `relay.toml` with relay-wide settings changed.
pub fn apply_settings(text: &str, edit: &SettingsEdit) -> Result<String, EditError> {
    let mut doc: DocumentMut =
        text.parse().map_err(|_| EditError::Conflict("relay.toml could not be read as TOML".into()))?;
    if several(&doc) && edit.of_a_bot() {
        return Err(invalid(
            "this relay serves several bots: change a bot's settings by its id (/v1/bots/<id>)",
        ));
    }
    settings_in(doc.as_table_mut(), edit, "bot_name")?;
    Ok(doc.to_string())
}

/// The new text of `relay.toml` with one bot's settings changed, in a relay with several.
pub fn apply_bot(text: &str, id: &str, edit: &SettingsEdit) -> Result<String, EditError> {
    let mut doc: DocumentMut =
        text.parse().map_err(|_| EditError::Conflict("relay.toml could not be read as TOML".into()))?;
    if !several(&doc) {
        return Err(EditError::Conflict(
            "this relay serves one bot: change its settings in /v1/settings".into(),
        ));
    }
    if edit.orca_bot_id.is_some() {
        return Err(invalid("orcaBotId: a bot's id does not change; add another bot instead"));
    }
    if edit.transcription.as_ref().is_some_and(TranscriptionEdit::changes_paths) {
        return Err(invalid(
            "transcription: its programs and model are set for the whole relay (/v1/settings)",
        ));
    }
    let bot = entry(&mut doc, "bot", id)
        .ok_or_else(|| EditError::Conflict("that bot is not in relay.toml".into()))?;
    settings_in(bot, edit, "name")?;
    Ok(doc.to_string())
}

/// The body of `POST /v1/bots`: a bot added to a relay with several.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NewBot {
    /// The bot's id in Orca.
    pub id: String,
    pub name: Option<String>,
    /// Folders it may send files from, besides received files and uploads. Only from this
    /// computer: they open files here.
    pub send_dirs: Option<Vec<String>>,
}

pub(crate) fn central_doc(text: &str) -> Result<DocumentMut, EditError> {
    let doc: DocumentMut =
        text.parse().map_err(|_| EditError::Conflict("relay.toml could not be read as TOML".into()))?;
    if !several(&doc) {
        return Err(EditError::Conflict("this relay serves one bot only".into()));
    }
    Ok(doc)
}

/// The new text of `relay.toml` with one more bot, which has no connection yet.
pub fn apply_add_bot(text: &str, bot: &NewBot) -> Result<String, EditError> {
    let mut doc = central_doc(text)?;
    let id = bot.id.trim();
    if id.is_empty() {
        return Err(invalid("id: missing"));
    }
    if entry(&mut doc, "bot", id).is_some() {
        return Err(EditError::Conflict("this relay has that bot already".into()));
    }
    let mut table = Table::new();
    table.insert("id", value(id));
    if let Some(name) = bot.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        table.insert("name", value(name));
    }
    if let Some(dirs) = bot.send_dirs.as_ref().filter(|d| !d.is_empty()) {
        if !dirs.iter().all(|d| Path::new(d).is_absolute()) {
            return Err(invalid("sendDirs: write whole paths"));
        }
        table.insert("send_dirs", value(dirs.iter().collect::<toml_edit::Array>()));
    }
    doc.entry("bot")
        .or_insert_with(|| Item::ArrayOfTables(toml_edit::ArrayOfTables::new()))
        .as_array_of_tables_mut()
        .ok_or_else(|| EditError::Conflict("relay.toml: `bot` is not a list of tables".into()))?
        .push(table);
    Ok(doc.to_string())
}

/// The new text of `relay.toml` without a bot. Its connections stay, with nobody who answers
/// there, and so do its groups: they are not given to another bot by leaving them out.
pub fn apply_remove_bot(text: &str, id: &str) -> Result<String, EditError> {
    let mut doc = central_doc(text)?;
    let is_it = |t: &dyn toml_edit::TableLike, key: &str| {
        t.get(key).and_then(Item::as_str).map(str::trim) == Some(id)
    };
    let gone = || EditError::Conflict("that bot is not in relay.toml".into());
    let bots = doc.get_mut("bot").and_then(Item::as_array_of_tables_mut).ok_or_else(gone)?;
    let before = bots.len();
    bots.retain(|t| !is_it(t, "id"));
    if bots.len() == before {
        return Err(gone());
    }
    if bots.is_empty() {
        doc.remove("bot");
    }
    let connections = doc.get_mut("connection").and_then(Item::as_array_of_tables_mut);
    for connection in connections.into_iter().flat_map(|c| c.iter_mut()) {
        if is_it(connection, "bot") {
            connection.remove("bot");
        }
        match connection.get_mut("group") {
            Some(Item::ArrayOfTables(groups)) => {
                for group in groups.iter_mut().filter(|g| is_it(*g, "bot")) {
                    group.remove("bot");
                }
            }
            Some(Item::Value(toml_edit::Value::Array(groups))) => {
                for group in groups.iter_mut().filter_map(toml_edit::Value::as_inline_table_mut) {
                    if is_it(group, "bot") {
                        group.remove("bot");
                    }
                }
            }
            _ => {}
        }
    }
    Ok(doc.to_string())
}

/// Writes `relay.toml` with a bot more. The caller applies the file.
pub fn add_bot(config: &Config, bot: &NewBot) -> Result<(), EditError> {
    write_bots(config, |text| apply_add_bot(text, bot))
}

/// Writes `relay.toml` with a bot less. The caller applies the file.
pub fn remove_bot(config: &Config, id: &str) -> Result<(), EditError> {
    write_bots(config, |text| apply_remove_bot(text, id))
}

pub(crate) fn write_bots(
    config: &Config,
    update: impl FnOnce(&str) -> Result<String, EditError>,
) -> Result<(), EditError> {
    let file = config
        .file
        .as_deref()
        .ok_or_else(|| EditError::Conflict("this relay runs without a relay.toml".into()))?;
    let file = &std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    let text = std::fs::read_to_string(file)
        .map_err(|e| EditError::Conflict(format!("cannot read {}: {e}", file.display())))?;
    let next = update(&text)?;
    checked(config, file, &text, &next)?;
    write_private(file, &next)
        .map_err(|e| EditError::Conflict(format!("cannot write {}: {e}", file.display())))
}

/// Changes settings in the table that holds them: the whole file, or a bot's section.
fn settings_in(doc: &mut Table, edit: &SettingsEdit, name_key: &str) -> Result<(), EditError> {
    if let Some(expected) = &edit.clear_orca_hook {
        if edit.webhook_url.is_some() || edit.webhook_signing_key.is_some() || edit.webhook_token.is_some() {
            return Err(invalid("clearOrcaHook cannot be combined with other webhook edits"));
        }
        let webhook = doc
            .get_mut("webhook")
            .and_then(Item::as_table_like_mut)
            .ok_or_else(|| EditError::Conflict("The bound webhook changed. Refresh and try again.".into()))?;
        let actual = webhook.get("url").and_then(Item::as_str).and_then(orca_hook_id);
        if actual.as_ref() != Some(expected) {
            return Err(EditError::Conflict("The bound webhook changed. Refresh and try again.".into()));
        }
        webhook.remove("url");
        webhook.remove("signing_key");
        webhook.remove("signing_key_file");
        webhook.remove("token");
        webhook.remove("token_file");
    }
    if let Some(echo) = edit.echo {
        set_in(doc, "transcription", "echo", echo.into())?;
    }
    if let Some(t) = &edit.transcription {
        if let Some(enabled) = t.enabled {
            set_in(doc, "transcription", "enabled", enabled.into())?;
        }
        for (key, path) in [("ffmpeg", &t.ffmpeg), ("whisper", &t.whisper), ("model", &t.model)] {
            if let Some(path) = path {
                // Windows' "Copy as path" wraps the path in quotes.
                let path = unquote(path);
                if !Path::new(path).is_absolute() || path.chars().any(char::is_control) {
                    return Err(invalid(format!("transcription {key}: enter an absolute file path")));
                }
                set_in(doc, "transcription", key, path.into())?;
            }
        }
        if let Some(language) = &t.language {
            let language = language.trim().to_ascii_lowercase();
            if !(language == "auto"
                || ((2..=3).contains(&language.len()) && language.bytes().all(|b| b.is_ascii_lowercase())))
            {
                return Err(invalid(
                    "transcription language: use auto or a two- or three-letter language code",
                ));
            }
            set_in(doc, "transcription", "language", language.into())?;
        }
    }
    if let Some(id) = &edit.orca_bot_id {
        let id = id.trim();
        if id.is_empty() {
            doc.remove("orca_bot_id");
        } else if id.len() > 128 || id.chars().any(char::is_control) {
            return Err(invalid("orcaBotId: 1-128 printable characters"));
        } else {
            // Top-level keys go before the first table.
            put(doc, "orca_bot_id", id.into());
        }
    }
    if let Some(url) = &edit.webhook_url {
        let url = url.trim();
        let ok = reqwest::Url::parse(url).is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.host().is_some()
                && u.username().is_empty()
                && u.password().is_none()
        });
        if !ok {
            return Err(invalid("webhookUrl: an http(s) URL"));
        }
        if let Some(webhook) = doc.get("webhook").and_then(Item::as_table_like) {
            let old = webhook.get("url").and_then(Item::as_str);
            if origin_changed(old, url)
                && edit.webhook_token.is_none()
                && (webhook.contains_key("token") || webhook.contains_key("token_file"))
            {
                return Err(invalid(
                    "changing the webhook origin requires explicitly replacing or removing its bearer token",
                ));
            }
            if old != Some(url)
                && edit.webhook_signing_key.is_none()
                && (webhook.contains_key("signing_key") || webhook.contains_key("signing_key_file"))
            {
                return Err(invalid(
                    "changing a signed webhook URL requires explicitly setting its signing mode",
                ));
            }
        }
        set_in(doc, "webhook", "url", url.into())?;
    }
    if let Some(token) = &edit.webhook_token {
        if !token.is_empty() {
            reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| invalid("webhookToken: invalid bearer token"))?;
            set_in(doc, "webhook", "token", token.as_str().into())?;
        }
        if let Some(webhook) = doc.get_mut("webhook").and_then(Item::as_table_like_mut) {
            webhook.remove("token_file");
            if token.is_empty() {
                webhook.remove("token");
            }
        }
    }
    if let Some(key) = &edit.webhook_signing_key {
        let key = key.trim();
        if key.is_empty() {
            // Unsigned from now on: both ways of giving the key go.
            if let Some(t) = doc.get_mut("webhook").and_then(Item::as_table_like_mut) {
                t.remove("signing_key");
                t.remove("signing_key_file");
            }
        } else if crate::signing::SigningKey::parse(key).is_err() {
            return Err(invalid(
                "webhookSigningKey: a Standard Webhooks secret (whsec_...), or \"\" to remove it",
            ));
        } else {
            set_in(doc, "webhook", "signing_key", key.into())?;
            // A key given here replaces one read from a file.
            if let Some(t) = doc.get_mut("webhook").and_then(Item::as_table_like_mut) {
                t.remove("signing_key_file");
            }
        }
    }
    if let Some(name) = &edit.bot_name {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 64 {
            return Err(invalid("botName: 1-64 characters"));
        }
        put(doc, name_key, name.into());
    }
    if let Some(ms) = edit.quiet_ms {
        if ms > MAX_QUIET_MS {
            return Err(invalid(format!("quietMs: at most {MAX_QUIET_MS}")));
        }
        let ms = i64::try_from(ms).unwrap_or(i64::MAX);
        set_in(doc, "debounce", "quiet_ms", ms.into())?;
    }
    Ok(())
}

/// A path as typed or pasted: trimmed, without one pair of surrounding quotes.
pub fn unquote(path: &str) -> &str {
    let p = path.trim();
    p.strip_prefix('"').and_then(|p| p.strip_suffix('"')).map(str::trim).unwrap_or(p)
}

fn origin_changed(old: Option<&str>, new: &str) -> bool {
    let origin = |url: &str| reqwest::Url::parse(url).ok().map(|u| u.origin());
    old.and_then(origin) != origin(new)
}

/// Applies a relay-wide settings edit to `relay.toml` (refused where a `RELAY_*` variable
/// decides), checked and written like a connector edit. The caller restarts the relay.
pub fn write_settings(config: &Config, edit: &SettingsEdit) -> Result<(), EditError> {
    write_settings_of(config, None, edit)
}

/// Applies an edit of one bot's settings, in a relay with several. The caller applies the file.
pub fn write_bot(config: &Config, id: &str, edit: &SettingsEdit) -> Result<(), EditError> {
    write_settings_of(config, Some(id), edit)
}

fn write_settings_of(config: &Config, bot: Option<&str>, edit: &SettingsEdit) -> Result<(), EditError> {
    let file = config.file.as_deref().ok_or_else(|| {
        EditError::Conflict(
            "this relay runs without a relay.toml; its settings come from RELAY_* variables".into(),
        )
    })?;
    let trans = edit.transcription.as_ref();
    let replaces_url =
        edit.webhook_url.as_deref().is_some_and(|url| config.webhook.url.as_deref() != Some(url.trim()));
    let changes_origin = edit
        .webhook_url
        .as_deref()
        .is_some_and(|url| origin_changed(config.webhook.url.as_deref(), url.trim()));
    for (key, asked) in [
        ("RELAY_TRANSCRIPT_ECHO", edit.echo.is_some()),
        ("RELAY_TRANSCRIPTION_ENABLED", trans.is_some_and(|t| t.enabled.is_some())),
        ("RELAY_FFMPEG_BIN", trans.is_some_and(|t| t.ffmpeg.is_some())),
        ("RELAY_WHISPER_BIN", trans.is_some_and(|t| t.whisper.is_some())),
        ("RELAY_WHISPER_MODEL", trans.is_some_and(|t| t.model.is_some())),
        ("RELAY_WHISPER_LANG", trans.is_some_and(|t| t.language.is_some())),
        ("RELAY_DEBOUNCE_MS", edit.quiet_ms.is_some()),
        ("RELAY_BOT_NAME", edit.bot_name.is_some()),
        ("RELAY_WEBHOOK_URL", edit.webhook_url.is_some() || edit.clear_orca_hook.is_some()),
        (
            "RELAY_WEBHOOK_TOKEN",
            changes_origin || edit.webhook_token.is_some() || edit.clear_orca_hook.is_some(),
        ),
        (
            "RELAY_WEBHOOK_TOKEN_FILE",
            changes_origin || edit.webhook_token.is_some() || edit.clear_orca_hook.is_some(),
        ),
        (
            "RELAY_WEBHOOK_SIGNING_KEY",
            replaces_url || edit.webhook_signing_key.is_some() || edit.clear_orca_hook.is_some(),
        ),
        (
            "RELAY_WEBHOOK_SIGNING_KEY_FILE",
            replaces_url || edit.webhook_signing_key.is_some() || edit.clear_orca_hook.is_some(),
        ),
    ] {
        if asked && config.managed_env.0.contains_key(key) {
            return Err(EditError::Conflict(format!(
                "{key} is set in the environment or .env; change it there"
            )));
        }
    }
    let file = &std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    let text = std::fs::read_to_string(file)
        .map_err(|e| EditError::Conflict(format!("cannot read {}: {e}", file.display())))?;
    let next = match bot {
        None => apply_settings(&text, edit)?,
        Some(id) => apply_bot(&text, id, edit)?,
    };
    let parsed = checked(config, file, &text, &next)?;
    if let Some(t) = trans {
        if t.changes_paths()
            && [&t.ffmpeg, &t.whisper, &t.model]
                .into_iter()
                .flatten()
                .any(|path| !Path::new(unquote(path)).is_file())
        {
            return Err(invalid("A selected transcription file does not exist on the relay host"));
        }
        if let Some(model) = &t.model {
            crate::transcriber::validate_model(Path::new(unquote(model))).map_err(invalid)?;
        }
        if t.enabled == Some(true) {
            let one = parsed.bots().into_iter().find(|b| Some(b.id.as_str()) == bot).map(|b| b.transcription);
            let settings = one.unwrap_or(parsed.transcription);
            let check = crate::transcriber::Transcriber::new(settings, parsed.inbox_dir);
            if check.unavailable().is_some() {
                return Err(invalid("Transcription needs FFmpeg, whisper-cli, and a readable Whisper model"));
            }
        }
    }
    write_private(file, &next)
        .map_err(|e| EditError::Conflict(format!("cannot write {}: {e}", file.display())))
}

/// A bot's settings as `GET /v1/connectors` shows them.
pub fn describe_settings(config: &Config, bot: &config::BotConfig) -> Value {
    let env: Vec<&str> =
        config::BEHAVIOR_ENV.iter().copied().filter(|k| config.managed_env.0.contains_key(*k)).collect();
    json!({
        "echo": bot.transcription.echo,
        "quietMs": bot.debounce.quiet_ms,
        "envManaged": env,
        // Whether they are set; never their value.
        "webhookUrl": bot.webhook.url.is_some(),
        "webhookSigned": bot.webhook.signing_key.is_some(),
    })
}

/// Replaces a file through a private temporary file next to it, so a crash never leaves half a
/// configuration.
fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    crate::private_file::replace(path, text.as_bytes())
}

/// One connector as `GET /v1/connectors` shows it (without its runtime state).
pub fn describe(config: &Config, c: &ConnectorConfig) -> Value {
    let secrets: serde_json::Map<String, Value> = secret_keys(&c.kind)
        .iter()
        .copied()
        .chain(c.secrets.iter().map(String::as_str))
        .map(|k| {
            let set = c.settings.get(k).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
            (k.to_string(), json!(set))
        })
        .collect();
    let groups = c.groups();
    let mut out = json!({
        "id": c.id,
        "kind": c.kind,
        "channel": c.channel,
        "preset": preset_of(c),
        "name": c.name,
        "enabled": c.enabled,
        "allowed": c.allowed(),
        "secrets": secrets,
        "envManaged": config.env_managed.contains(&c.id),
        "groups": {
            "mode": groups.mode.as_str(),
            "allowed": groups.allowed,
            "senders": if groups.anyone { "anyone" } else { "allowed" },
        },
    });
    if let Some(route) = &c.route {
        out["bot"] = json!(route.bot);
        let routes = route.groups.iter().map(|g| {
            let mut out = json!({
                "id": g.id,
                "bot": g.bot,
                "read": g.mode.as_str(),
                "senders": if g.anyone { "anyone" } else { "allowed" },
            });
            if g.closed {
                out["closed"] = json!(true);
            }
            out
        });
        out["routes"] = routes.collect();
    }
    out
}

/// What the panel shows of a connector of the owner's own: its manifest's texts and the values
/// of its settings, never a secret's. `local` adds what it runs.
pub fn describe_custom(c: &ConnectorConfig, manifest: Option<&Manifest>, local: bool) -> Value {
    let settings: Vec<Value> = manifest
        .iter()
        .flat_map(|m| m.settings.iter())
        .map(|s| {
            let mut v = json!(s);
            let kept = c.settings.get(&s.key);
            if s.kind == SettingKind::Secret || c.secrets.contains(&s.key) {
                v["type"] = json!("secret");
                v["set"] = json!(kept.is_some());
            } else {
                v["value"] = json!(kept);
            }
            v
        })
        .collect();
    let mut out = json!({
        "approved": c.approved.is_some(),
        "description": manifest.and_then(|m| m.description.as_ref()),
        "version": manifest.and_then(|m| m.version.as_ref()),
        "homepage": manifest.and_then(|m| m.homepage.as_ref()),
        "icon": manifest.and_then(|m| m.icon.as_ref()),
        "loginSteps": manifest.map(|m| m.login_steps.as_slice()).unwrap_or_default(),
        "people": manifest.and_then(|m| m.people.as_ref()),
        "groupIds": manifest.and_then(|m| m.groups.as_ref()),
        "settings": settings,
    });
    if local {
        out["command"] = json!(c.command);
        out["folder"] = json!(c.folder);
    }
    out
}

/// Why the connectors cannot be edited through the API, if they cannot.
pub fn read_only(config: &Config) -> Option<&'static str> {
    config.file.is_none().then_some("this relay runs without a relay.toml")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Env;

    const TOKEN: &str = "123456:ABCdefGHIjklMNOpqrSTUvwxYZ012345";

    fn conn(id: &str, kind: &str, channel: &str, command: &[&str]) -> ConnectorConfig {
        ConnectorConfig {
            id: id.into(),
            kind: kind.into(),
            channel: channel.into(),
            command: command.iter().map(|s| s.to_string()).collect(),
            settings: json!({}),
            enabled: true,
            ..Default::default()
        }
    }

    #[test]
    fn adding_and_removing_keep_what_changed_meanwhile() {
        let mut c = conn("signal", "external", "signal", &["signal"]);
        c.settings = json!({"allowed": ["ana", "invited"], "allowedGroups": ["g1"]});
        let list = |l: &[&str]| Some(l.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        let edit = Edit {
            add_allowed: list(&["bo", "ana"]),
            remove_allowed: list(&["gone"]),
            remove_groups: list(&["g1"]),
            ..Edit::default()
        };
        let whole = edit.resolved(Some(&c));
        assert_eq!(whole.allowed, list(&["ana", "invited", "bo"]));
        assert_eq!(whole.allowed_groups, list(&[]));
        assert_eq!(Edit::default().resolved(Some(&c)).allowed, None);
    }

    const FILE: &str = r#"# My relay. Keep this comment.
bot_name = "Nova"

[api]
token = "0123456789abcdef0123456789abcdef"

# Telegram, built in.
[[connector]]
id = "telegram"
kind = "telegram"
[connector.settings]
token = "111:old-secret-old-secret-old-secret"
allowed = ["42"] # me

[[connector]]
id = "whatsapp"
kind = "external"
channel = "whatsapp"
command = ["whatsmeow-connector"]
settings = { allowed = ["15550100"] }
"#;

    #[test]
    fn adds_a_connector_of_your_own() {
        let edit = Edit {
            channel: Some("Signal".into()),
            command: Some(vec!["node".into(), "C:\\bridges\\signal main.js".into()]),
            allowed: Some(vec!["+15550100".into()]),
            ..Edit::default()
        };
        let out = apply(FILE, "signal", &edit, None).unwrap();
        assert!(out.contains("kind = \"external\""), "{out}");
        assert!(out.contains("channel = \"signal\""), "{out}");
        assert!(out.contains(r#"command = ["node", 'C:\bridges\signal main.js']"#), "{out}");
        let bad = |e: Edit| apply(FILE, "x", &e, None).is_err();
        assert!(bad(Edit {
            channel: Some("sig nal".into()),
            command: Some(vec!["a".into()]),
            ..Edit::default()
        }));
        assert!(bad(Edit { channel: Some("signal".into()), command: Some(vec![]), ..Edit::default() }));
        assert!(bad(Edit { channel: Some("signal".into()), ..Edit::default() }));
        assert!(bad(Edit {
            preset: Some("telegram".into()),
            channel: Some("signal".into()),
            command: Some(vec!["a".into()]),
            ..Edit::default()
        }));
        // The command of an existing connector does not change.
        let tg = conn("telegram", "telegram", "telegram", &[]);
        assert!(
            apply(FILE, "telegram", &Edit { command: Some(vec!["sh".into()]), ..Edit::default() }, Some(&tg))
                .is_err()
        );
    }

    #[test]
    fn removes_a_connector_and_keeps_the_rest() {
        let out = apply_remove(FILE, "whatsapp").unwrap();
        assert!(!out.contains("whatsmeow-connector"), "{out}");
        assert!(out.contains("# My relay. Keep this comment."));
        assert!(out.contains("allowed = [\"42\"] # me"));
        let none = apply_remove(&out, "telegram").unwrap();
        assert!(!none.contains("[[connector]]"), "{none}");
        assert!(none.contains("bot_name = \"Nova\""));
        assert!(matches!(apply_remove(FILE, "nope"), Err(EditError::Conflict(_))));
    }

    #[test]
    fn edits_in_place_and_keeps_comments() {
        let tg = conn("telegram", "telegram", "telegram", &[]);
        let edit = Edit {
            enabled: Some(false),
            allowed: Some(vec!["42".into(), " 7 ".into(), "42".into()]),
            ..Edit::default()
        };
        let out = apply(FILE, "telegram", &edit, Some(&tg)).unwrap();
        assert!(out.contains("# My relay. Keep this comment."));
        assert!(out.contains("# Telegram, built in."));
        assert!(out.contains("enabled = false"));
        assert!(out.contains(r#"allowed = ["42", "7"]"#));
        // The token was left out, so it stays.
        assert!(out.contains("111:old-secret-old-secret-old-secret"));
    }

    #[test]
    fn replaces_the_token_and_edits_inline_settings() {
        let tg = conn("telegram", "telegram", "telegram", &[]);
        let edit = Edit { token: Some(format!(" {TOKEN} ")), ..Edit::default() };
        let out = apply(FILE, "telegram", &edit, Some(&tg)).unwrap();
        assert!(out.contains(TOKEN) && !out.contains("old-secret"));

        let wa = conn("whatsapp", "external", "whatsapp", &["whatsmeow-connector"]);
        let edit = Edit { allowed: Some(vec!["+1 (555) 0199".into()]), ..Edit::default() };
        let out = apply(FILE, "whatsapp", &edit, Some(&wa)).unwrap();
        assert!(out.contains(r#"settings = { allowed = ["15550199"] }"#), "{out}");
    }

    #[test]
    fn adds_a_connector_from_a_preset_only() {
        let edit = Edit {
            preset: Some("whatsapp-rust".into()),
            allowed: Some(vec!["15550100".into()]),
            enabled: Some(false),
            ..Edit::default()
        };
        let out = apply("bot_name = \"Nova\"\n", "wa2", &edit, None).unwrap();
        let parsed: toml::Table = toml::from_str(&out).unwrap();
        let c = &parsed["connector"].as_array().unwrap()[0];
        assert_eq!(c["id"].as_str(), Some("wa2"));
        assert_eq!(c["kind"].as_str(), Some("whatsapp-rust"));
        assert_eq!(c["enabled"].as_bool(), Some(false));
        assert_eq!(c["settings"]["allowed"].as_array().unwrap().len(), 1);

        let out = apply("", "whatsapp", &Edit { preset: Some("whatsmeow".into()), ..Edit::default() }, None)
            .unwrap();
        assert!(out.contains(r#"command = ["whatsmeow-connector"]"#), "{out}");

        assert_eq!(
            apply("", "x", &Edit::default(), None),
            Err(EditError::Invalid("preset: needed to add a connector".into()))
        );
        assert!(apply("", "x", &Edit { preset: Some("sh".into()), ..Edit::default() }, None).is_err());
    }

    #[test]
    fn a_new_connector_does_not_swallow_later_tables() {
        let text = "[[connector]]\nid = \"telegram\"\nkind = \"telegram\"\n\n[transcription]\necho = false\n";
        let edit = Edit {
            preset: Some("whatsmeow".into()),
            allowed: Some(vec!["15550100".into()]),
            ..Edit::default()
        };
        let out = apply(text, "whatsapp", &edit, None).unwrap();
        let parsed: toml::Table = toml::from_str(&out).unwrap();
        assert_eq!(parsed["transcription"]["echo"].as_bool(), Some(false));
        let list = parsed["connector"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[1]["settings"]["allowed"].as_array().unwrap().len(), 1);
        assert!(list[0].get("settings").is_none());
    }

    #[test]
    fn edits_group_settings() {
        let tg = conn("telegram", "telegram", "telegram", &[]);
        let edit = Edit {
            groups: Some("mentions".into()),
            allowed_groups: Some(vec!["-1001234567890".into(), " -42 ".into()]),
            group_senders: Some("anyone".into()),
            ..Edit::default()
        };
        let out = apply(FILE, "telegram", &edit, Some(&tg)).unwrap();
        assert!(out.contains(r#"groups = "mentions""#), "{out}");
        assert!(out.contains(r#"allowedGroups = ["-1001234567890", "-42"]"#), "{out}");
        assert!(out.contains(r#"groupSenders = "anyone""#), "{out}");

        let wa = conn("whatsapp", "external", "whatsapp", &["whatsmeow-connector"]);
        let edit = Edit { allowed_groups: Some(vec!["120363000000000000@g.us".into()]), ..Edit::default() };
        assert!(apply(FILE, "whatsapp", &edit, Some(&wa)).is_ok());

        let bad = |c: &ConnectorConfig, e: Edit| apply(FILE, &c.id, &e, Some(c)).is_err();
        assert!(bad(&tg, Edit { groups: Some("sometimes".into()), ..Edit::default() }));
        assert!(bad(&tg, Edit { group_senders: Some("everyone".into()), ..Edit::default() }));
        assert!(bad(&tg, Edit { allowed_groups: Some(vec!["42".into()]), ..Edit::default() }));
        assert!(bad(&wa, Edit { allowed_groups: Some(vec!["15550100".into()]), ..Edit::default() }));
    }

    #[test]
    fn webhook_credentials_cannot_follow_a_new_origin_implicitly() {
        let text = "[webhook]\nurl = 'https://old.example/hook'\ntoken_file = 'fixture.txt'\nsigning_key_file = 'sign.txt'\n";
        let mut edit =
            SettingsEdit { webhook_url: Some("https://new.example/hook".into()), ..SettingsEdit::default() };
        assert!(apply_settings(text, &edit).is_err());
        edit.webhook_token = Some(String::new());
        assert!(apply_settings(text, &edit).is_err());
        edit.webhook_signing_key = Some(String::new());
        let changed = apply_settings(text, &edit).unwrap();
        let parsed: toml::Table = toml::from_str(&changed).unwrap();
        assert!(parsed["webhook"].get("token_file").is_none());
        assert!(parsed["webhook"].get("signing_key_file").is_none());
        assert_eq!(parsed["webhook"]["url"].as_str(), Some("https://new.example/hook"));
        edit.webhook_url = Some("https://old.example/different-path".into());
        edit.webhook_token = None;
        let changed = apply_settings(text, &edit).unwrap();
        let parsed: toml::Table = toml::from_str(&changed).unwrap();
        assert_eq!(parsed["webhook"]["token_file"].as_str(), Some("fixture.txt"));
    }

    #[test]
    fn edits_relay_wide_settings() {
        let edit = SettingsEdit {
            echo: Some(false),
            quiet_ms: Some(3000),
            orca_bot_id: Some("bot-1".into()),
            bot_name: Some("Lumen".into()),
            webhook_url: Some("https://hooks.example.invalid/abc".into()),
            ..SettingsEdit::default()
        };
        let out = apply_settings(FILE, &edit).unwrap();
        let parsed: toml::Table = toml::from_str(&out).unwrap();
        assert_eq!(parsed["transcription"]["echo"].as_bool(), Some(false));
        assert_eq!(parsed["debounce"]["quiet_ms"].as_integer(), Some(3000));
        assert_eq!(parsed["orca_bot_id"].as_str(), Some("bot-1"));
        assert_eq!(parsed["bot_name"].as_str(), Some("Lumen"));
        assert_eq!(parsed["webhook"]["url"].as_str(), Some("https://hooks.example.invalid/abc"));
        let bad = SettingsEdit { webhook_signing_key: Some("nope".into()), ..SettingsEdit::default() };
        assert!(apply_settings(FILE, &bad).is_err());
        let bad = SettingsEdit { webhook_url: Some("ftp://x".into()), ..SettingsEdit::default() };
        assert!(apply_settings(FILE, &bad).is_err());
        let cleared = apply_settings(
            &out,
            &SettingsEdit { orca_bot_id: Some(String::new()), ..SettingsEdit::default() },
        )
        .unwrap();
        assert!(!cleared.contains("orca_bot_id"));
        let key = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
        let signed = apply_settings(
            &out,
            &SettingsEdit { webhook_signing_key: Some(key.into()), ..SettingsEdit::default() },
        )
        .unwrap();
        assert!(signed.contains(key));
        let unsigned = apply_settings(
            &signed,
            &SettingsEdit { webhook_signing_key: Some(String::new()), ..SettingsEdit::default() },
        )
        .unwrap();
        assert!(!unsigned.contains("signing_key"));
        assert!(unsigned.contains("https://hooks.example.invalid/abc"));
        assert!(out.contains("# My relay. Keep this comment."));
        assert!(
            apply_settings(
                FILE,
                &SettingsEdit { quiet_ms: Some(MAX_QUIET_MS + 1), ..SettingsEdit::default() }
            )
            .is_err()
        );

        let dir = std::env::temp_dir().join(format!("relay-manage-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("relay.toml");
        std::fs::write(&file, FILE.replace("111:old-secret-old-secret-old-secret", TOKEN)).unwrap();
        let env: Env = [("RELAY_DEBOUNCE_MS".to_string(), "100".to_string())].into();
        let config = config::load(Some(&file), &env, &dir).unwrap();
        assert_eq!(describe_settings(&config, &config.bot())["envManaged"], json!(["RELAY_DEBOUNCE_MS"]));
        let refused = write_settings(&config, &SettingsEdit { quiet_ms: Some(1), ..SettingsEdit::default() });
        assert!(matches!(refused, Err(EditError::Conflict(_))));
        write_settings(&config, &SettingsEdit { echo: Some(false), ..SettingsEdit::default() }).unwrap();
        let after = config::load(Some(&file), &Env::new(), &dir).unwrap();
        assert!(!after.transcription.echo);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_bad_values() {
        let tg = conn("telegram", "telegram", "telegram", &[]);
        let wa = conn("whatsapp", "external", "whatsapp", &["whatsmeow-connector"]);
        let bad = |id: &str, e: Edit, c: &ConnectorConfig| apply(FILE, id, &e, Some(c)).is_err();
        assert!(bad("telegram", Edit { allowed: Some(vec!["@someone".into()]), ..Edit::default() }, &tg));
        assert!(bad("telegram", Edit { token: Some("nope".into()), ..Edit::default() }, &tg));
        assert!(bad("telegram", Edit { token: Some(String::new()), ..Edit::default() }, &tg));
        assert!(bad("whatsapp", Edit { token: Some(TOKEN.into()), ..Edit::default() }, &wa));
        assert!(bad("whatsapp", Edit { allowed: Some(vec!["12".into()]), ..Edit::default() }, &wa));
        assert!(bad("whatsapp", Edit { preset: Some("whatsapp-rust".into()), ..Edit::default() }, &wa));
        assert!(apply(FILE, "bad id", &Edit::default(), None).is_err());
        let many =
            Edit { allowed: Some((0..=MAX_ALLOWED).map(|n| n.to_string()).collect()), ..Edit::default() };
        assert!(bad("telegram", many, &tg));
    }

    #[test]
    fn knows_the_presets_of_configured_connectors() {
        assert_eq!(preset_of(&conn("t", "telegram", "telegram", &[])), Some("telegram"));
        assert_eq!(
            preset_of(&conn("w", "external", "whatsapp", &["/opt/relay/whatsmeow-connector.exe"])),
            Some("whatsmeow")
        );
        assert_eq!(preset_of(&conn("w", "external", "whatsapp", &["node", "main.js"])), None);
    }

    #[test]
    fn describes_without_secrets() {
        let dir = std::env::temp_dir().join(format!("relay-manage-describe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("relay.toml");
        std::fs::write(&file, FILE.replace("111:old-secret-old-secret-old-secret", TOKEN)).unwrap();
        let config = config::load(Some(&file), &Env::new(), &dir).unwrap();
        let shown = describe(&config, &config.connectors[0]);
        assert_eq!(shown["secrets"]["token"], true);
        assert_eq!(shown["allowed"], json!(["42"]));
        assert!(!shown.to_string().contains(TOKEN));
        assert_eq!(read_only(&config), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_a_checked_file_and_refuses_environment_connectors() {
        let dir = std::env::temp_dir().join(format!("relay-manage-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("relay.toml");
        std::fs::write(&file, FILE.replace("111:old-secret-old-secret-old-secret", TOKEN)).unwrap();
        let config = config::load(Some(&file), &Env::new(), &dir).unwrap();

        // Two enabled connectors for one channel: refused, and the file is unchanged.
        let before = std::fs::read_to_string(&file).unwrap();
        let edit = Edit { preset: Some("whatsapp-rust".into()), ..Edit::default() };
        let err = write(&config, &config.connectors, "wa2", &edit).unwrap_err();
        assert!(err.message().contains("two enabled connectors serve the channel whatsapp"), "{err:?}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);

        write(&config, &config.connectors, "whatsapp", &Edit { enabled: Some(false), ..Edit::default() })
            .unwrap();
        let after = config::load(Some(&file), &Env::new(), &dir).unwrap();
        assert!(!after.connectors[1].enabled);
        assert!(std::fs::read_to_string(&file).unwrap().contains("# My relay. Keep this comment."));

        let env: Env = [("RELAY_TELEGRAM_ALLOWED_USERS".to_string(), "42".to_string())].into();
        let config = config::load(Some(&file), &env, &dir).unwrap();
        assert_eq!(config.env_managed, vec!["telegram".to_string()]);
        assert!(matches!(
            write(&config, &config.connectors, "telegram", &Edit::default()),
            Err(EditError::Conflict(_))
        ));
        assert!(matches!(
            write(&config, &config.connectors, "TELEGRAM", &Edit::default()),
            Err(EditError::Conflict(_))
        ));

        let no_file = config::load(None, &Env::new(), &dir).unwrap();
        assert!(matches!(
            write(&no_file, &no_file.connectors, "telegram", &Edit::default()),
            Err(EditError::Conflict(_))
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A relay with several bots: one has a WhatsApp number, the other a group on it.
    const SEVERAL: &str = r#"version = 2

[[bot]]
id = "nova"
name = "Nova"

[[bot]]
id = "atlas" # the second one

[[connection]]
id = "whatsapp"
kind = "external"
channel = "whatsapp"
command = ["whatsmeow-connector"]
bot = "nova"
people = ["15550100100"]
group = [{ id = "1203001@g.us", bot = "atlas" }]
"#;

    fn central_of(text: &str) -> Config {
        let dir = std::env::temp_dir().join("relay-manage-several");
        config::parse(text, &dir.join("relay.toml"), &Env::new(), &dir).unwrap()
    }

    #[test]
    fn a_second_number_gets_its_own_name() {
        let add = |bot: &str| Edit {
            preset: Some("whatsmeow".into()),
            allowed: Some(vec!["+1 555 010 0101".into()]),
            bot: Some(bot.into()),
            ..Edit::default()
        };
        let text = apply(SEVERAL, "second", &add("nova"), None).unwrap();
        assert!(text.contains("# the second one"), "comments stay: {text}");
        let c = central_of(&text);
        assert_eq!(c.central.as_ref().unwrap().problems, []);
        assert_eq!(c.connectors[1].channel, "whatsapp-2");
        assert_eq!(c.connectors[1].allowed(), ["15550100101"], "cleaned like any WhatsApp number");
        let third = central_of(&apply(&text, "third", &add("atlas"), None).unwrap());
        assert_eq!(third.connectors[2].channel, "whatsapp-3");
        // Removing it leaves the first.
        let back = central_of(&apply_remove(&text, "second").unwrap());
        assert_eq!(back.connectors.len(), 1);
    }

    #[test]
    fn a_bot_with_two_connections_of_one_name_gets_a_second_name() {
        // Written by hand, or moved here from a relay of its own: both are called whatsapp.
        let text = format!(
            "{SEVERAL}\n[[connection]]\nid = \"second\"\nkind = \"whatsapp-rust\"\nbot = \"atlas\"\npeople = []\n"
        );
        // Atlas has a group on the first one, so there the second is without a bot until named.
        assert!(!central_of(&text).central.unwrap().problems.is_empty());
        let existing = central_of(&text).connectors[1].clone();
        let edit = Edit { bot: Some("atlas".into()), ..Edit::default() };
        let named = apply(&text, "second", &edit, Some(&existing)).unwrap();
        let c = central_of(&named);
        assert_eq!(c.central.as_ref().unwrap().problems, [], "{named}");
        assert_eq!(c.central.unwrap().bots[1].channels["second"], "whatsapp-2");
        // The bot's section keeps it apart from the relay's: nothing else changed.
        assert!(!apply_remove(&named, "second").unwrap().contains("whatsapp-2"));
    }

    #[test]
    fn one_bots_settings_change_in_its_own_section() {
        let edit = SettingsEdit {
            webhook_url: Some("https://example.com/hooks/atlas".into()),
            quiet_ms: Some(2_000),
            bot_name: Some("Atlas".into()),
            transcription: Some(TranscriptionEdit { language: Some("pt".into()), ..Default::default() }),
            ..SettingsEdit::default()
        };
        let text = apply_bot(SEVERAL, "atlas", &edit).unwrap();
        let bots = central_of(&text).central.unwrap().bots;
        assert_eq!((bots[1].name.as_str(), bots[1].debounce.quiet_ms), ("Atlas", 2_000));
        assert_eq!(bots[1].webhook.url.as_deref(), Some("https://example.com/hooks/atlas"));
        assert_eq!(bots[1].transcription.language, "pt");
        assert_eq!((bots[0].name.as_str(), &bots[0].webhook.url), ("Nova", &None));
        assert!(apply_bot(SEVERAL, "comet", &edit).is_err());
        assert!(apply_settings(SEVERAL, &edit).is_err());
        assert!(apply_bot(FILE, "atlas", &edit).is_err());
        // Bots and single groups are for a relay with several.
        let route = Edit { bot: Some("nova".into()), ..Edit::default() };
        assert!(matches!(
            apply(FILE, "telegram", &route, None),
            Err(EditError::Conflict(_) | EditError::Invalid(_))
        ));
    }
}
