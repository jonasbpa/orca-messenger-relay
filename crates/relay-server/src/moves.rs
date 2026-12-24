//! Moves a relay for one bot into this one, and back. The bot's data stays where it is and is
//! opened here; its settings are copied; the login of a connection moves with its folder, never
//! as a copy, because two programs with one login break it.
//!
//! What a move did is written down first, in `moves/<id>.json`. One that fails goes back by
//! itself, and one that was interrupted does so at the next start. After it a move can be undone
//! until another bot answers on one of its connections. The plugin stops the old relay before and
//! starts it after going back; nothing here runs or ends another program.
//!
//! Each record has a copy next to it, so that one damaged file does not hide where a login is. When
//! both are damaged the move is not known here; the plugin, which refuses to remove anything then,
//! lets the owner set them aside (`orca-plugin/src/moves.ts`).
//!
//! Chats that are already open and scripts keep the old address: the relay listens there too,
//! for that one bot (`Door`).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use relay_connector::ConnectorState;
use relay_store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tracing::{info, warn};

use crate::bot::Bot;
use crate::config::{Config, ConnectorConfig};
use crate::connectors::account_key;
use crate::core::Core;
use crate::manage::{EditError, invalid};
use crate::transfer::{self, Carried, For, Old};

/// How long the connections have to connect here before the move goes back.
const CONNECT: Duration = Duration::from_secs(60);
/// How long an old relay that closed its port may take to end.
const ENDS: Duration = Duration::from_secs(10);
/// How long a part that was taken out may take to end.
const END: Duration = Duration::from_secs(45);
const FOLDER: &str = "moves";
/// The settings file of the old relay, kept for going back under this name.
const RETIRED: &str = "moved";
/// Where the plugin puts records nobody can read, and logins nobody knows the connection of.
const SET_ASIDE: &str = "moves-set-aside";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Stage {
    /// Under way. One found at a start did not finish, and goes back.
    Going,
    Here,
    /// Going back.
    Back,
}

/// The old address, kept for one bot.
#[derive(Clone, Serialize, Deserialize)]
struct Door {
    address: SocketAddr,
    /// The API token of the old relay, for scripts that have it.
    token: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    id: String,
    stage: Stage,
    bot: For,
    /// The settings file of the old relay.
    config: PathBuf,
    connections: Vec<Carried>,
    /// What is stored about the connections was copied here, so going back copies it back.
    copied: bool,
    door: Option<Door>,
    /// The settings file the old relay goes back with, once an undo began.
    #[serde(default)]
    settings: Option<String>,
    /// The settings file as it was, until the move is through: going back works without the file.
    #[serde(default)]
    original: Option<String>,
}

/// The body of `POST /v1/moves`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Ask {
    /// The settings file of the relay that moves.
    config: PathBuf,
    /// Its bot, for a relay that names none.
    bot: Option<AskBot>,
    /// Only tell whether it can move.
    #[serde(default)]
    check: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AskBot {
    id: String,
    name: Option<String>,
    /// Folders it may send files from, when its relay names none.
    #[serde(default)]
    send_dirs: Vec<PathBuf>,
}

fn conflict(m: impl Into<String>) -> EditError {
    EditError::Conflict(m.into())
}

fn stored(e: relay_store::StoreError) -> EditError {
    conflict(format!("The data of the relay could not be read or written: {e}"))
}

fn retired(config: &Path) -> PathBuf {
    let mut name = config.as_os_str().to_owned();
    name.push(format!(".{RETIRED}"));
    name.into()
}

impl Record {
    fn file(&self, relay_dir: &Path) -> PathBuf {
        relay_dir.join(FOLDER).join(format!("{}.json", self.id))
    }

    fn save(&self, relay_dir: &Path) -> Result<(), EditError> {
        let file = self.file(relay_dir);
        let write = || {
            std::fs::create_dir_all(relay_dir.join(FOLDER))?;
            let text = serde_json::to_vec_pretty(self)?;
            // The copy first: it is never older than the record it stands in for.
            crate::private_file::replace(&copy_of(&file), &text)?;
            crate::private_file::replace(&file, &text)
        };
        write().map_err(|e: std::io::Error| conflict(format!("The move could not be written down: {e}")))
    }

    fn forget(&self, relay_dir: &Path) {
        let file = self.file(relay_dir);
        // The copy first: it says nothing without its record.
        let gone = match std::fs::remove_file(copy_of(&file)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => std::fs::remove_file(&file),
        };
        if let Err(e) = gone {
            warn!("the record of a move could not be deleted: {e}");
        }
    }
}

fn copy_of(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(".copy");
    name.into()
}

/// A record, when the text is one. The plugin decides the same way (`moveRecord` in its `local.ts`;
/// both are tested with `tests/move-records.json`).
fn parse(text: &[u8], id: &str) -> Option<Record> {
    serde_json::from_slice(text).ok().filter(|r: &Record| r.id == id)
}

/// Every move, from its record or else from the copy of it.
fn records(relay_dir: &Path) -> Vec<Record> {
    let Ok(files) = std::fs::read_dir(relay_dir.join(FOLDER)) else { return Vec::new() };
    let mut list: Vec<Record> = files
        .flatten()
        .map(|f| f.path())
        .filter(|f| f.extension().is_some_and(|e| e == "json"))
        .filter_map(|file| {
            let id = file.file_stem()?.to_str()?;
            let read = |f: &Path| std::fs::read(f).ok().and_then(|text| parse(&text, id));
            let record = read(&file).or_else(|| read(&copy_of(&file)));
            if record.is_none() && file.exists() {
                warn!("{} cannot be read, so what became of that move is not known", file.display());
            }
            record
        })
        .collect();
    list.sort_by(|a, b| a.id.cmp(&b.id));
    list
}

fn connector_folder(relay_dir: &Path, id: &str) -> PathBuf {
    relay_dir.join("connectors").join(id)
}

/// Moves a folder. A program that just ended may hold it for a moment.
fn move_folder(from: &Path, to: &Path) -> Result<(), EditError> {
    if !from.exists() {
        return Ok(());
    }
    if to.exists() && std::fs::remove_dir(to).is_err() {
        return Err(conflict(format!("{} is in the way.", to.display())));
    }
    if let Some(parent) = to.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut tries = 0;
    loop {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(_) if tries < 40 => tries += 1,
            Err(e) => {
                return Err(conflict(format!(
                    "The login in {} could not be moved: {e}. It has to be on the same drive, and no program may use it.",
                    from.display()
                )));
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// The old relay as it goes back.
fn old_of(record: &Record) -> Result<Old, EditError> {
    let text = match &record.settings {
        Some(text) => text.clone(),
        None => {
            let kept = retired(&record.config);
            let file = if record.config.exists() { &record.config } else { &kept };
            match (std::fs::read_to_string(file), &record.original) {
                (Ok(text), _) => text,
                (Err(_), Some(text)) => text.clone(),
                (Err(e), None) => {
                    return Err(conflict(format!("The settings of the old relay cannot be read: {e}")));
                }
            }
        }
    };
    Old::parse(&text, &record.config)
}

/// Waits until no program has the data of the old relay open. Its port says less: a relay that
/// stops closes that first, and uses its logins until it has ended.
async fn released(database: &Path, until: tokio::time::Instant) -> Result<bool, EditError> {
    while Store::in_use(database).map_err(stored)? {
        if tokio::time::Instant::now() >= until {
            return Ok(false);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Ok(true)
}

/// Puts the files of a move back. Every step may have been done already.
fn files_back(relay_dir: &Path, store: &Store, record: &mut Record) -> Result<(), EditError> {
    let kept = retired(&record.config);
    let old = old_of(record)?;
    for c in &record.connections {
        let (here, there) = (connector_folder(relay_dir, &c.new), old.folder(&c.old));
        // An empty one here was only made for the start.
        if std::fs::remove_dir(&here).is_err() {
            move_folder(&here, &there)?;
        }
        let _ = std::fs::remove_dir_all(relay_dir.join("media").join(&c.new));
    }
    if record.copied {
        let theirs = Store::open(&old.config.database).map_err(stored)?;
        for c in &record.connections {
            transfer::copy_stored(store, &c.new, &theirs, &c.old).map_err(stored)?;
        }
        drop(theirs);
        // Before it is deleted here: another try would copy nothing over it.
        record.copied = false;
        record.save(relay_dir)?;
    }
    for c in &record.connections {
        transfer::forget_stored(store, &c.new).map_err(stored)?;
        store.set_kv(&account_key(&c.new), "").map_err(stored)?;
    }
    let settings = match &record.settings {
        Some(text) => crate::private_file::replace(&record.config, text.as_bytes()).map(|()| {
            let _ = std::fs::remove_file(&kept);
        }),
        None if record.config.exists() => Ok(()),
        None if kept.exists() => std::fs::rename(&kept, &record.config),
        None => {
            let text = record.original.as_deref().unwrap_or_default();
            record
                .config
                .parent()
                .map_or(Ok(()), std::fs::create_dir_all)
                .and_then(|()| crate::private_file::replace(&record.config, text.as_bytes()))
        }
    };
    settings.map_err(|e| conflict(format!("The settings of the old relay could not be put back: {e}")))
}

/// At a start: takes back the moves that did not finish. Answers whether the settings file changed,
/// so it has to be read again.
pub(crate) async fn settle(config: &Config, store: &Store) -> bool {
    let Some(file) = &config.file else { return false };
    let file = std::fs::canonicalize(file).unwrap_or_else(|_| file.clone());
    let mut changed = false;
    let all = records(&config.state_dir);
    for r in &all {
        // Known by its copy only: written again, so that there are two of it.
        if !std::fs::read(r.file(&config.state_dir)).is_ok_and(|text| parse(&text, &r.id).is_some())
            && let Err(e) = r.save(&config.state_dir)
        {
            warn!("{}", e.message());
        }
    }
    for mut record in all.into_iter().filter(|r| r.stage != Stage::Here) {
        let back = || -> Result<bool, EditError> {
            let now = std::fs::read_to_string(&file).map_err(|e| conflict(e.to_string()))?;
            let next = transfer::take_out(&now, &record.bot, &record.connections)?;
            let differs = next != now;
            if differs {
                crate::private_file::replace(&file, next.as_bytes()).map_err(|e| conflict(e.to_string()))?;
            }
            Ok(differs)
        };
        match back() {
            Ok(differs) => changed |= differs,
            Err(e) => {
                tracing::error!("a move that did not finish could not be taken back: {}", e.message());
                continue;
            }
        }
        // Somebody may have started the old relay meanwhile.
        let ended = match old_of(&record) {
            Ok(old) => released(&old.config.database, tokio::time::Instant::now() + ENDS).await,
            Err(e) => Err(e),
        };
        let done = match ended {
            Ok(false) => Err(conflict("The old relay runs. Stop it, then go back again.")),
            Ok(true) => files_back(&config.state_dir, store, &mut record),
            Err(e) => Err(e),
        };
        match done {
            Ok(()) => {
                info!("the move of bot {} did not finish and was taken back", record.bot.id);
                record.forget(&config.state_dir);
            }
            Err(e) => tracing::error!("a move that did not finish could not be taken back: {}", e.message()),
        }
    }
    changed
}

/// What a move would do, after everything that can refuse it was looked at.
struct Plan {
    old: Old,
    record: Record,
}

impl Plan {
    fn make(core: &Core, ask: &Ask) -> Result<Self, EditError> {
        if !core.central() {
            return Err(conflict("This relay serves one bot only."));
        }
        if core.trial.waiting() {
            return Err(conflict("An update of the shared relay is being checked. Try again in a moment."));
        }
        if !ask.config.is_absolute() {
            return Err(invalid("config: write the whole path"));
        }
        let relay_dir = &core.config.state_dir;
        let old = Old::read(&ask.config)?;
        let c = &old.config;
        let folder = ask.config.parent().unwrap_or(Path::new("."));
        if std::fs::read_to_string(folder.join(".env")).is_ok_and(|t| {
            t.lines().any(|l| l.trim_start().trim_start_matches("export ").starts_with("RELAY_"))
        }) {
            return Err(conflict(
                "Settings of that relay are in an .env file next to its relay.toml. Use `orca-relay import --shared` for it.",
            ));
        }
        if !c.api.listen.ip().is_loopback() || c.api.public_url.is_some() || c.api.tls_cert.is_some() {
            return Err(conflict("That relay is reached from other computers, so it stays as it is."));
        }
        let named = ask.bot.as_ref().map(|b| b.id.trim()).filter(|id| !id.is_empty());
        let id = match (c.orca_bot_id.as_deref(), named) {
            (Some(own), Some(asked)) if own != asked => {
                return Err(conflict("That relay serves another bot."));
            }
            (Some(id), _) | (None, Some(id)) => id.to_string(),
            (None, None) => return Err(invalid("bot: that relay names no bot, so say which one it serves")),
        };
        let here = core.bots.get(&id);
        let asked = ask.bot.as_ref();
        let name = asked.and_then(|b| b.name.clone()).unwrap_or_else(|| c.bot_name.clone());
        let bot = For {
            name: here.as_ref().map_or(name, |b| b.name.clone()),
            comes: here.is_none(),
            send_dirs: asked.map(|b| b.send_dirs.clone()).unwrap_or_default(),
            id,
        };
        if Store::version_of(&c.database).map_err(stored)?.is_some_and(|v| v > relay_store::SCHEMA_VERSION) {
            return Err(conflict("That relay is newer than the shared one: update the shared relay first."));
        }
        let mut taken: Vec<String> = core.connectors().iter().map(|c| c.id.to_lowercase()).collect();
        let connections = c
            .connectors
            .iter()
            .map(|c| {
                let id = (1..)
                    .map(|n| if n == 1 { c.id.clone() } else { format!("{}-{n}", c.id) })
                    // A folder that is left belongs to another connection's login.
                    .find(|id| {
                        !taken.contains(&id.to_lowercase()) && !connector_folder(relay_dir, id).exists()
                    })
                    .unwrap_or_default();
                taken.push(id.to_lowercase());
                Carried { old: c.id.clone(), new: id, account: None }
            })
            .collect();
        let address = c.api.listen;
        let own = core.config.api.listen;
        let door = (address.port() != 0 && address.port() != own.port())
            .then(|| Door { address, token: c.api.token.clone() });
        let id = format!("{:013x}", relay_core::time::now_ms());
        let record = Record {
            id,
            stage: Stage::Going,
            bot,
            config: ask.config.clone(),
            connections,
            copied: false,
            door,
            settings: None,
            original: Some(old.text()),
        };
        // The whole file as it will be, checked like any other edit.
        let file = core.config.file.as_deref().ok_or_else(|| conflict("this relay has no relay.toml"))?;
        let now =
            std::fs::read_to_string(file).map_err(|e| conflict(format!("cannot read relay.toml: {e}")))?;
        let next = transfer::add(&now, &old, &record.bot, &record.connections, |id| {
            connector_folder(relay_dir, id)
        })?;
        let next = transfer::switch_on(&next, &old, &record.connections)?;
        crate::manage::checked(&core.config, file, &now, &next)?;
        Ok(Self { old, record })
    }

    fn view(&self) -> Value {
        json!({
            "ok": true,
            "bot": {"id": self.record.bot.id, "name": self.record.bot.name, "comes": self.record.bot.comes},
            "connections": self.record.connections.iter().map(|c| &c.new).collect::<Vec<_>>(),
            "notes": self.old.notes(),
        })
    }
}

/// `POST /v1/moves`. The caller holds the edit lock, and has stopped the old relay.
pub(crate) async fn bring(core: &Arc<Core>, ask: &Ask) -> Result<Value, EditError> {
    let dir = &core.config.state_dir;
    if records(dir).iter().any(|r| r.stage == Stage::Here && r.config == ask.config) {
        return Err(conflict("That relay is in the shared one already."));
    }
    // One that could not go back completely does so first.
    let halfway = records(dir).into_iter().find(|r| r.stage != Stage::Here && r.config == ask.config);
    if let Some(mut record) = halfway.filter(|_| !ask.check) {
        go_back(core, &mut record).await?;
    }
    let Plan { old, mut record } = {
        let plan = Plan::make(core, ask)?;
        if ask.check {
            return Ok(plan.view());
        }
        plan
    };
    // The port of the old relay says that it is gone, whoever ran it.
    let listener = match &record.door {
        Some(door) => Some(TcpListener::bind(door.address).await.map_err(|_| {
            conflict(format!(
                "The old relay still runs, or another program uses its port {}.",
                door.address.port()
            ))
        })?),
        None => None,
    };
    if !released(&old.config.database, tokio::time::Instant::now() + ENDS).await? {
        return Err(conflict(
            "The old relay is still ending what it was doing, and uses its logins until then. Try again in a moment.",
        ));
    }
    {
        let theirs = Store::open(&old.config.database).map_err(stored)?;
        let waits = theirs.buffered().map_err(stored)?.len();
        if !record.bot.comes && waits > 0 {
            return Err(conflict(format!(
                "{waits} messages wait in that relay. Start it so that it delivers them, then move it."
            )));
        }
        if !theirs.legacy_telegram_pending().map_err(stored)?.is_empty() {
            return Err(conflict(
                "Messages of an earlier version wait in that relay. Start it once more, then move it.",
            ));
        }
        for c in &mut record.connections {
            c.account = theirs.get_kv(&account_key(&c.old)).map_err(stored)?.filter(|a| !a.is_empty());
        }
    }
    for c in &record.connections {
        let Some(account) = &c.account else { continue };
        if let Some(other) = core
            .connectors()
            .iter()
            .find(|x| core.store.get_kv(&account_key(&x.id)).ok().flatten().as_ref() == Some(account))
        {
            return Err(conflict(format!(
                "The account of {} is in the shared relay already, as {}.",
                c.old,
                other.name.as_deref().unwrap_or(&other.id)
            )));
        }
    }
    record.save(dir)?;
    if let Err(e) = carry(core, &old, &mut record).await {
        warn!("the move of bot {} failed and goes back: {}", record.bot.id, e.message());
        return Err(match go_back(core, &mut record).await {
            Ok(()) => conflict(e.message()),
            Err(back) => conflict(format!("{} Going back failed too: {}", e.message(), back.message())),
        });
    }
    if let (Some(door), Some(listener)) = (&record.door, listener) {
        open_door(core, &record, door, listener);
    }
    core.audit.write("bot-moved-here", json!({"bot": record.bot.id}));
    info!("bot {} moved here", record.bot.id);
    let mut out = json!({"ok": true, "id": record.id, "notes": old.notes()});
    out["bot"] = json!({"id": record.bot.id, "name": record.bot.name});
    Ok(out)
}

async fn carry(core: &Arc<Core>, old: &Old, record: &mut Record) -> Result<(), EditError> {
    let dir = &core.config.state_dir;
    crate::manage::write_bots(&core.config, |now| {
        transfer::add(now, old, &record.bot, &record.connections, |id| connector_folder(dir, id))
    })?;
    core.reload_connectors()?;
    if let Some(why) = core.bots.get(&record.bot.id).and_then(|b| b.problem().map(String::from))
        && record.bot.comes
    {
        return Err(conflict(why));
    }
    let theirs = Store::open(&old.config.database).map_err(stored)?;
    for c in &record.connections {
        move_folder(&old.folder(&c.old), &connector_folder(dir, &c.new))?;
        transfer::copy_stored(&theirs, &c.old, &core.store, &c.new).map_err(stored)?;
    }
    drop(theirs);
    record.copied = true;
    record.save(dir)?;
    crate::manage::write_bots(&core.config, |now| transfer::switch_on(now, old, &record.connections))?;
    core.reload_connectors()?;
    for c in &record.connections {
        if old.config.connectors.iter().any(|x| x.id == c.old && x.enabled) {
            connected(core, c).await?;
        }
    }
    std::fs::rename(&record.config, retired(&record.config))
        .map_err(|e| conflict(format!("The settings file of the old relay could not be renamed: {e}.")))?;
    record.stage = Stage::Here;
    record.original = None;
    record.save(dir)
}

/// Waits until a connection is back with the account it had.
async fn connected(core: &Core, c: &Carried) -> Result<(), EditError> {
    let until = tokio::time::Instant::now() + CONNECT;
    loop {
        let handle =
            core.by_id(&c.new).ok_or_else(|| conflict(format!("Its connection {} did not start.", c.old)))?;
        let s = handle.snapshot();
        if handle.duplicate() {
            let why = s.problem.map(|p| p.message).unwrap_or_default();
            return Err(conflict(format!("Its connection {}: {why}", c.old)));
        }
        let known = c.account.is_some();
        match s.status.state {
            ConnectorState::Connected => {
                let now = s.info.as_ref().zip(s.account());
                let now = now.map(|(info, account)| crate::connectors::account_id(&info.platform, account));
                if known && now.is_some() && now != c.account {
                    return Err(conflict(format!(
                        "Its connection {} connected with another account.",
                        c.old
                    )));
                }
                return Ok(());
            }
            // One that was not linked before is no worse here.
            ConnectorState::Pairing | ConnectorState::LoggedOut | ConnectorState::Error if !known => {
                return Ok(());
            }
            ConnectorState::Pairing | ConnectorState::LoggedOut => {
                return Err(conflict(format!("Its connection {} asked to be linked again.", c.old)));
            }
            ConnectorState::Error => {
                let why = s.status.detail.unwrap_or_else(|| "it reports an error".into());
                return Err(conflict(format!("Its connection {} did not connect: {why}", c.old)));
            }
            _ => {}
        }
        if tokio::time::Instant::now() >= until {
            if known {
                return Err(conflict(format!("Its connection {} did not connect in time.", c.old)));
            }
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Takes out what a move brought and puts its files back.
async fn go_back(core: &Arc<Core>, record: &mut Record) -> Result<(), EditError> {
    let dir = &core.config.state_dir;
    record.stage = Stage::Back;
    record.save(dir)?;
    close_door(core, &record.id);
    let slot = core.bots.get(&record.bot.id).filter(|_| record.bot.comes);
    let bot: Option<Arc<Bot>> = slot.as_ref().and_then(|s| s.running().cloned());
    drop(slot);
    crate::manage::write_bots(&core.config, |now| transfer::take_out(now, &record.bot, &record.connections))?;
    core.reload_connectors()?;
    let until = tokio::time::Instant::now() + END;
    for c in &record.connections {
        let slot = core.slots.slot(&c.new);
        while slot.running.read().await.is_some() {
            if tokio::time::Instant::now() >= until {
                return Err(conflict(format!("Its connection {} did not stop.", c.old)));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    // The bot ends what it is doing before another program opens its data.
    while bot.as_ref().is_some_and(|b| Arc::strong_count(b) > 1) {
        if tokio::time::Instant::now() >= until {
            return Err(conflict("The bot did not end what it was doing."));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    drop(bot);
    if !released(&old_of(record)?.config.database, until).await? {
        return Err(conflict("The data of the bot is still in use."));
    }
    files_back(dir, &core.store, record)?;
    record.forget(dir);
    Ok(())
}

/// The connections that go back with a bot: those of the move, and those it got here.
fn returning(core: &Core, record: &Record, all: &[Record]) -> Vec<(Option<String>, ConnectorConfig)> {
    let moved = |id: &str| all.iter().flat_map(|r| &r.connections).any(|c| c.new == id);
    core.connectors()
        .into_iter()
        .filter_map(|c| {
            let of_move = record.connections.iter().find(|x| x.new == c.id).map(|x| x.old.clone());
            let bots = c.route.as_ref().map(|r| r.bots()).unwrap_or_default();
            let only = record.bot.comes && !moved(&c.id) && bots == [record.bot.id.as_str()];
            (of_move.is_some() || only).then_some((of_move, c))
        })
        .collect()
}

/// Why a move cannot be undone now.
fn blocked(core: &Core, record: &Record, all: &[Record]) -> Option<String> {
    let name = |id: &str| core.bots.name(Some(id)).unwrap_or_else(|| id.to_string());
    let bot = record.bot.id.as_str();
    if record.stage != Stage::Here {
        return None;
    }
    if !retired(&record.config).is_file() {
        return Some("The settings file of the old relay is gone.".into());
    }
    if record.bot.comes && all.iter().any(|r| r.id != record.id && r.bot.id == bot) {
        return Some(format!("Another relay of {} moved here later. Undo that move first.", name(bot)));
    }
    if core.bots.get(bot).is_some_and(|b| b.problem().is_some()) {
        return Some(format!("{} does not run here. Correct that first.", name(bot)));
    }
    for (_, c) in returning(core, record, all) {
        let shown = c.name.clone().unwrap_or_else(|| c.id.clone());
        let bots = c.route.as_ref().map(|r| r.bots()).unwrap_or_default();
        if let Some(other) = bots.iter().find(|b| **b != bot) {
            return Some(format!(
                "{} also answers on {shown}. Set it back to {} alone first.",
                name(other),
                name(bot)
            ));
        }
        if let Some(why) = transfer::cannot_go_back(&c, bot) {
            return Some(format!("{shown} {why}. Correct that first."));
        }
    }
    // Where the bot is only one of several, it would lose its part.
    if record.bot.comes {
        let elsewhere = core.connectors().into_iter().find(|c| {
            let bots = c.route.as_ref().map(|r| r.bots()).unwrap_or_default();
            bots.len() > 1 && bots.contains(&bot)
        });
        if let Some(c) = elsewhere {
            let shown = c.name.as_deref().unwrap_or(&c.id);
            return Some(format!("{} shares {shown} with another bot. Take it out there first.", name(bot)));
        }
    }
    None
}

/// The moves, for the owner on this computer.
pub(crate) fn describe(core: &Core) -> Value {
    let all = records(&core.config.state_dir);
    all.iter()
        .map(|r| {
            json!({
                "id": r.id,
                "bot": r.bot.id,
                "config": r.config,
                "connections": r.connections.iter().map(|c| &c.new).collect::<Vec<_>>(),
                "unfinished": r.stage != Stage::Here,
                "oldPort": r.door.as_ref().map(|d| d.address.port()),
                "undoBlocked": blocked(core, r, &all),
            })
        })
        .collect()
}

fn find(core: &Core, id: &str) -> Result<(Record, Vec<Record>), EditError> {
    let all = records(&core.config.state_dir);
    let record = all.iter().find(|r| r.id == id).cloned();
    record.map(|r| (r, all)).ok_or_else(|| conflict("That move is not here any more."))
}

/// `DELETE /v1/moves/{id}`: the bot and its connections go back to their own relay, which the
/// caller then starts. The caller holds the edit lock.
pub(crate) async fn undo(core: &Arc<Core>, id: &str) -> Result<Value, EditError> {
    let (mut record, all) = find(core, id)?;
    let mut notes = Vec::new();
    if record.stage == Stage::Here {
        if let Some(why) = blocked(core, &record, &all) {
            return Err(conflict(why));
        }
        let kept = retired(&record.config);
        let text = std::fs::read_to_string(&kept)
            .map_err(|e| conflict(format!("The settings of the old relay cannot be read: {e}.")))?;
        let old = Old::parse(&text, &record.config)?;
        let mut taken: Vec<String> = old.config.connectors.iter().map(|c| c.id.clone()).collect();
        let mut list = Vec::new();
        for (was, c) in returning(core, &record, &all) {
            let was = was.unwrap_or_else(|| crate::manage::free_name(&c.id, &taken));
            taken.push(was.clone());
            list.push(Carried { old: was, new: c.id, account: None });
        }
        let file = core.config.file.as_deref().ok_or_else(|| conflict("this relay has no relay.toml"))?;
        let now =
            std::fs::read_to_string(file).map_err(|e| conflict(format!("cannot read relay.toml: {e}")))?;
        let here = crate::config::parse(&now, file, &core.config.managed_env.0, &core.config.base_dir)
            .map_err(|_| conflict("relay.toml could not be loaded"))?;
        let dir = &core.config.state_dir;
        let (next, said) =
            transfer::back(&old, &record.bot, &list, &now, &here, |id| connector_folder(dir, id))?;
        Old::parse(&next, &record.config)?;
        notes = said;
        // Only what is still here has something to go back.
        record.connections = list;
        record.settings = Some(next);
    }
    go_back(core, &mut record).await?;
    core.audit.write("bot-moved-back", json!({"bot": record.bot.id}));
    info!("bot {} moved back to its own relay", record.bot.id);
    Ok(json!({"ok": true, "config": record.config, "notes": notes}))
}

/// The files and folders of relays that moved here which are out of this bot's reach: settings with
/// tokens for every bot, and the data for every bot but its own.
pub(crate) fn private(relay_dir: &Path, bot: &str) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let (mut files, mut data) = (Vec::new(), Vec::new());
    for record in records(relay_dir) {
        if let Ok(old) = old_of(&record) {
            files.extend(crate::central::secret_files(&old.text(), &old.config.base_dir));
            let c = old.config;
            if record.bot.id != bot {
                data.extend([c.state_dir, c.inbox_dir, c.database]);
            }
        }
        files.push(record.config);
    }
    (files, data)
}

/// Whether a file is the settings of a relay that moved, or was set aside with a record. They stay
/// when their bot leaves.
pub(crate) fn is_retired(file: &Path) -> bool {
    file.components().any(|c| c.as_os_str().eq_ignore_ascii_case(SET_ASIDE))
        || file.extension().is_some_and(|e| e.eq_ignore_ascii_case(RETIRED))
            && file.file_stem().is_some_and(|s| s.to_string_lossy().to_lowercase().ends_with(".toml"))
}

/// Forgets the moves of a bot that leaves the relay for good, and closes its old addresses.
pub(crate) fn forget_bot(core: &Core, bot: &str) {
    let dir = &core.config.state_dir;
    for record in records(dir).into_iter().filter(|r| r.bot.id == bot) {
        close_door(core, &record.id);
        record.forget(dir);
    }
}

// -- the old address --------------------------------------------------------------------------

/// An old address that is open, by the id of its move.
struct Open {
    bot: String,
    address: SocketAddr,
    stop: watch::Sender<bool>,
    file: Option<PathBuf>,
}

#[derive(Default)]
pub(crate) struct Doors(Mutex<HashMap<String, Open>>);

/// Listens on the old address of a bot. Only that bot's calls are answered there.
fn open_door(core: &Arc<Core>, record: &Record, door: &Door, listener: TcpListener) {
    let (stop, mut stopped) = watch::channel(false);
    let app = crate::api::door(core.clone(), record.bot.id.clone(), door.token.clone());
    let mut relay = core.stream_stop.subscribe();
    tokio::spawn(async move {
        let end = async move {
            tokio::select! {
                _ = stopped.wait_for(|s| *s) => {}
                _ = relay.wait_for(|s| *s) => {}
            }
        };
        let app = app.into_make_service_with_connect_info::<crate::api::Peer>();
        if let Err(e) = axum::serve(listener, app).with_graceful_shutdown(end).await {
            warn!("the old address of a bot ended: {e}");
        }
    });
    let open = Open { bot: record.bot.id.clone(), address: door.address, stop, file: None };
    core.doors.0.lock().unwrap_or_else(PoisonError::into_inner).insert(record.id.clone(), open);
    announce_doors(core);
}

/// Opens the old addresses at a start. One that is taken leaves the rest working.
pub(crate) async fn open_doors(core: &Arc<Core>) {
    for record in records(&core.config.state_dir) {
        let Some(door) = record.door.as_ref().filter(|_| record.stage == Stage::Here) else { continue };
        match TcpListener::bind(door.address).await {
            Ok(listener) => open_door(core, &record, door, listener),
            Err(e) => warn!("bot {}: its old address {} is not open: {e}", record.bot.id, door.address),
        }
    }
}

/// Writes the discovery files older tools find the bots by, each with that bot's key.
pub(crate) fn announce_doors(core: &Core) {
    let Some(dir) = core.discovery_dir() else { return };
    let mut doors = core.doors.0.lock().unwrap_or_else(PoisonError::into_inner);
    for open in doors.values_mut() {
        let Some(bot) = core.bots.get(&open.bot) else { continue };
        let value = crate::discovery::describe_door(core, &bot.id, &bot.name, &bot.key, open.address);
        match crate::discovery::write(&dir, open.address.port(), &value) {
            Ok(path) => open.file = Some(path),
            Err(e) => warn!("could not write the discovery file of an old address: {e}"),
        }
    }
}

fn close_door(core: &Core, id: &str) {
    let open = core.doors.0.lock().unwrap_or_else(PoisonError::into_inner).remove(id);
    if let Some(open) = open {
        if let Some(file) = &open.file {
            crate::discovery::remove(file);
        }
        open.stop.send_replace(true);
    }
}

pub(crate) fn close_doors(core: &Core) {
    let ids: Vec<String> =
        core.doors.0.lock().unwrap_or_else(PoisonError::into_inner).keys().cloned().collect();
    ids.iter().for_each(|id| close_door(core, id));
}

/// `DELETE /v1/moves/{id}/old-address`: from now on only the relay's own address works.
pub(crate) fn drop_door(core: &Core, id: &str) -> Result<Value, EditError> {
    let (mut record, _) = find(core, id)?;
    record.door = None;
    record.save(&core.config.state_dir)?;
    close_door(core, id);
    Ok(json!({"ok": true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_is_read_as_the_plugin_reads_it() {
        let all: Vec<Value> = serde_json::from_str(include_str!("../tests/move-records.json")).unwrap();
        assert!(all.len() > 10);
        for case in all {
            let text = case["text"].as_str().map_or_else(|| case["record"].to_string(), String::from);
            assert_eq!(parse(text.as_bytes(), "m1").is_some(), case["readable"] == true, "{}", case["name"]);
        }
    }
}
