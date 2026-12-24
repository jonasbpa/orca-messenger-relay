//! The bots of this relay, by id: which run, why one does not, and the key each one's tools use.
//! A bot whose settings change starts again by itself; its connections and the other bots do
//! not notice.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use relay_store::Store;
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use tracing::{error, info};

use crate::audit::Audit;
use crate::bot::Bot;
use crate::central::{Central, within};
use crate::config::BotConfig;
use crate::core::{Core, random_hex};
use crate::manage::EditError;
use crate::recovery::{HELD, Held, Kind};

/// How long a chat is not told again that its bot is off.
const TOLD_AGAIN_MS: i64 = 10 * 60 * 1000;

pub(crate) enum Part {
    Running(Arc<Bot>),
    /// Why this bot does not run. The others do.
    Off(String),
}

pub(crate) struct BotSlot {
    pub id: String,
    pub name: String,
    /// `None` when its section of the settings cannot be used.
    pub config: Option<BotConfig>,
    /// Opens this bot's own calls until the relay stops; written only to the discovery file.
    pub key: String,
    pub part: Part,
    told: Mutex<HashMap<String, i64>>,
}

impl BotSlot {
    pub fn running(&self) -> Option<&Arc<Bot>> {
        match &self.part {
            Part::Running(bot) => Some(bot),
            Part::Off(_) => None,
        }
    }

    pub fn problem(&self) -> Option<&str> {
        match &self.part {
            Part::Running(_) => None,
            Part::Off(why) => Some(why),
        }
    }

    /// Whether to tell a chat that this bot is off (not again for every message).
    pub fn may_notify(&self, chat: &str) -> bool {
        let now = relay_core::time::now_ms();
        let Ok(mut told) = self.told.lock() else { return false };
        told.retain(|_, at| now - *at < TOLD_AGAIN_MS);
        if told.contains_key(chat) {
            return false;
        }
        told.insert(chat.to_string(), now);
        true
    }
}

pub(crate) struct Bots {
    list: RwLock<Vec<Arc<BotSlot>>>,
    /// The one transcription the computer runs at a time. Each bot waits here with one voice
    /// note at most, so many from one bot do not hold back another's.
    queue: Arc<Semaphore>,
    /// Bots that start again hand over one at a time, in order.
    turnover: Arc<tokio::sync::Mutex<()>>,
    held: Arc<Held>,
    /// Every place a bot's data was in this run, with the bot's id; `None`: named by a section
    /// that cannot be used. A bot keeps its places while its section has a mistake.
    places: Mutex<Vec<(Option<String>, PathBuf)>>,
}

impl Bots {
    /// The only bot of a relay for one.
    pub fn one(bot: Arc<Bot>) -> Self {
        let slot = BotSlot {
            id: bot.config.id.clone(),
            name: bot.config.name.clone(),
            config: Some(bot.config.clone()),
            key: String::new(),
            part: Part::Running(bot),
            told: Mutex::default(),
        };
        Self {
            list: RwLock::new(vec![Arc::new(slot)]),
            queue: Arc::new(Semaphore::new(1)),
            turnover: Arc::default(),
            held: Arc::default(),
            places: Mutex::default(),
        }
    }

    pub fn several(
        central: &Central,
        events: &tokio::sync::broadcast::Sender<Value>,
        held: Arc<Held>,
    ) -> anyhow::Result<Self> {
        let bots = Self {
            list: RwLock::default(),
            queue: Arc::new(Semaphore::new(1)),
            turnover: Arc::default(),
            held,
            places: Mutex::default(),
        };
        let slots = bots.build(central, events)?;
        *bots.list.write().unwrap_or_else(|e| e.into_inner()) = slots.into_iter().map(|(s, _)| s).collect();
        Ok(bots)
    }

    /// The slots for these settings, each with whether it is new. One whose settings did not
    /// change stays as it is; one that is off is tried again.
    fn build(
        &self,
        central: &Central,
        events: &tokio::sync::broadcast::Sender<Value>,
    ) -> anyhow::Result<Vec<(Arc<BotSlot>, bool)>> {
        self.note_places(central);
        let mut out = Vec::new();
        for config in &central.bots {
            let old = self.get(&config.id);
            if let Some(old) = &old
                && old.config.as_ref() == Some(config)
                && old.running().is_some()
            {
                out.push((old.clone(), false));
                continue;
            }
            let part = match self.held.has(Kind::Bot, &config.id) {
                true => Part::Off(HELD.into()),
                false => match open(config, events, &self.queue) {
                    Ok(bot) => {
                        if self.held.was_released(&config.id) {
                            bot.go_carefully();
                        }
                        Part::Running(bot)
                    }
                    Err(e) => {
                        error!("bot {}: off: {e:#}", config.id);
                        Part::Off(format!("Its data could not be opened: {e:#}"))
                    }
                },
            };
            out.push((
                Arc::new(BotSlot {
                    id: config.id.clone(),
                    name: config.name.clone(),
                    config: Some(config.clone()),
                    key: old.map_or_else(random_hex, |o| Ok(o.key.clone()))?,
                    part,
                    told: Mutex::default(),
                }),
                true,
            ));
        }
        for p in central.problems.iter().filter(|p| p.off && p.section == "bot") {
            if out.iter().any(|(s, _)| s.id == p.id) {
                continue;
            }
            error!("bot {}: off: {}", p.id, p.message);
            let old = self.get(&p.id);
            out.push((
                Arc::new(BotSlot {
                    id: p.id.clone(),
                    name: old.as_ref().map_or_else(|| "The bot".into(), |o| o.name.clone()),
                    config: None,
                    key: old.map_or_else(random_hex, |o| Ok(o.key.clone()))?,
                    part: Part::Off(p.message.clone()),
                    told: Mutex::default(),
                }),
                true,
            ));
        }
        Ok(out)
    }

    fn note_places(&self, central: &Central) {
        let mut places = self.places.lock().unwrap_or_else(|e| e.into_inner());
        places.retain(|(bot, _)| bot.is_some());
        let named = central
            .bots
            .iter()
            .flat_map(|b| b.private_paths().map(|p| (Some(b.id.clone()), p.to_path_buf())));
        for place in named.chain(central.off_paths.iter().map(|p| (None, p.clone()))) {
            if !places.contains(&place) {
                places.push(place);
            }
        }
    }

    /// The places of the data of every bot but this one.
    fn places_of_others(&self, bot: &str) -> Vec<PathBuf> {
        let places = self.places.lock().unwrap_or_else(|e| e.into_inner());
        places.iter().filter(|(who, _)| who.as_deref() != Some(bot)).map(|(_, p)| p.clone()).collect()
    }

    pub fn all(&self) -> Vec<Arc<BotSlot>> {
        self.list.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn get(&self, id: &str) -> Option<Arc<BotSlot>> {
        self.all().into_iter().find(|b| b.id == id)
    }

    /// The bot of a relay for one (there it is always the first).
    pub fn only(&self) -> Arc<BotSlot> {
        self.all().swap_remove(0)
    }

    pub fn running(&self) -> Vec<Arc<Bot>> {
        self.all().iter().filter_map(|b| b.running().cloned()).collect()
    }

    /// A bot's name (`None` for the only one of a relay for one bot).
    pub fn name(&self, id: Option<&str>) -> Option<String> {
        match id {
            None => self.all().first().map(|b| b.name.clone()),
            Some(id) => self.get(id).map(|b| b.name.clone()),
        }
    }
}

type Before = Option<Arc<Bot>>;
type After = Option<Arc<Bot>>;

/// What a relay for several keeps in its `state_dir`, besides its database: logins, settings,
/// records, copies, what waits and what it received. No bot sends any of it.
const OF_THE_RELAY: [&str; 13] = [
    "bots",
    "connectors",
    "media",
    "moves",
    "imported",
    "programs",
    "before-update",
    "logs",
    "audit.jsonl",
    "starts.json",
    "panel.json",
    "checking-update",
    crate::trial::KEPT,
];

/// In a folder whose bot was taken out of the relay while something still used it. What is there
/// belongs to nobody: it goes at the next start, or before that bot is added again.
const REMOVED: &str = "removed";

/// Deletes the folders of bots that were taken out, as far as nothing uses them.
pub(crate) fn clear_removed(relay_dir: &Path) {
    let Ok(folders) = std::fs::read_dir(relay_dir.join("bots")) else { return };
    for dir in folders.flatten().map(|f| f.path()).filter(|p| p.join(REMOVED).is_file()) {
        if let Err(e) = delete_folder(&dir) {
            tracing::warn!("the data of a removed bot could not be deleted yet: {e}");
        }
    }
}

/// Deletes a folder marked with [`REMOVED`], the marker last.
fn delete_folder(dir: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)?.flatten().filter(|e| e.file_name() != REMOVED) {
        match entry.file_type()?.is_dir() {
            true => std::fs::remove_dir_all(entry.path())?,
            false => std::fs::remove_file(entry.path())?,
        }
    }
    std::fs::remove_dir_all(dir)
}

/// Opens a bot's data and builds its part.
fn open(
    config: &BotConfig,
    events: &tokio::sync::broadcast::Sender<Value>,
    queue: &Arc<Semaphore>,
) -> anyhow::Result<Arc<Bot>> {
    if config.state_dir.join(REMOVED).is_file() {
        delete_folder(&config.state_dir)?;
    }
    std::fs::create_dir_all(&config.state_dir)?;
    std::fs::create_dir_all(&config.inbox_dir)?;
    let store = Store::open(&config.database)?;
    Bot::new(config.clone(), store, Audit::new(&config.state_dir), events.clone(), Some(queue.clone()))
}

impl Core {
    /// Puts the bots of edited settings to work. Only a bot whose settings changed starts
    /// again: the new part takes messages at once, the old one ends with what it has, and what
    /// it could not deliver goes on in the new one.
    pub(crate) fn reconcile_bots(self: &Arc<Self>, central: &Central) -> anyhow::Result<()> {
        let old = self.bots.all();
        let next = self.bots.build(central, &self.events_out)?;
        for bot in next.iter().filter_map(|(s, new)| s.running().filter(|_| *new)) {
            bot.attach(self);
        }
        *self.bots.list.write().unwrap_or_else(|e| e.into_inner()) =
            next.iter().map(|(s, _)| s.clone()).collect();
        let mut changes: Vec<(Before, After)> = Vec::new();
        for (slot, _) in next.iter().filter(|(_, new)| *new) {
            info!("bot {}: started with its new settings", slot.id);
            let before = old.iter().find(|o| o.id == slot.id).and_then(|o| o.running().cloned());
            changes.push((before, slot.running().cloned()));
        }
        for gone in old.iter().filter(|o| !next.iter().any(|(n, _)| n.id == o.id)) {
            changes.push((gone.running().cloned(), None));
        }
        if changes.is_empty() {
            return Ok(());
        }
        for (before, _) in &changes {
            if let Some(b) = before {
                b.begin_stop();
            }
        }
        self.announce();
        self.publish(json!({"type": "bots"}));
        let core = self.clone();
        let turn = self.bots.turnover.clone();
        tokio::spawn(async move {
            let _turn = turn.lock_owned().await;
            for (before, after) in changes {
                if let Some(b) = &before {
                    b.flush().await;
                }
                // One that was replaced meanwhile leaves the rest to the part after it.
                if let Some(a) = after.filter(|a| !a.stopping() && !core.stopping()) {
                    if let Some(b) = &before {
                        a.continue_from(b);
                    }
                    a.replay();
                }
            }
        });
        Ok(())
    }

    /// Takes a bot out: what waits for it is dropped, not sent, and its folder goes. The
    /// connections and the other bots do not notice. Returns the folder when the relay did not
    /// make it (whoever set the bot up there deletes it). The caller holds the edit lock.
    pub(crate) async fn drop_bot(self: &Arc<Self>, id: &str) -> Result<Option<PathBuf>, EditError> {
        let slot = self.bots.get(id);
        crate::manage::remove_bot(&self.config, id)?;
        crate::moves::forget_bot(self, id);
        let dir = slot.as_ref().and_then(|s| s.config.as_ref()).map(|c| c.state_dir.clone());
        let made_here = dir.as_ref().is_some_and(|d| d.parent() == Some(&self.config.state_dir.join("bots")));
        if let Some(dir) = dir.as_ref().filter(|d| made_here && d.is_dir()) {
            let _ = std::fs::write(dir.join(REMOVED), "");
        }
        let bot = slot.as_ref().and_then(|s| s.running().cloned());
        if let Some(bot) = &bot {
            bot.discard();
        }
        self.reload_connectors()?;
        drop(slot);
        let Some(dir) = dir else { return Ok(None) };
        if !made_here {
            return Ok(Some(dir));
        }
        // What the bot was doing ends first: Windows deletes no open file.
        for _ in 0..50 {
            if bot.as_ref().is_none_or(|b| Arc::strong_count(b) == 1) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        drop(bot);
        if dir.is_dir()
            && let Err(e) = delete_folder(&dir)
        {
            tracing::warn!("bot {id}: its data goes at the next start: {e}");
        }
        Ok(None)
    }

    /// Whether a file is out of a bot's reach whatever its settings allow: another bot's data,
    /// the relay's own, or a file with keys.
    pub(crate) fn kept_from(&self, bot: &str, real: &Path) -> bool {
        let own = &self.config.state_dir;
        let slot = self.bots.get(bot);
        let mine: Vec<&Path> =
            slot.iter().filter_map(|s| s.config.as_ref()).flat_map(|c| c.private_paths()).collect();
        // The folder of all bots is closed as a whole: the relay may not know whose a folder in
        // it is. Of two places that hold the file, the inner one says whose it is.
        let mut closed = self.bots.places_of_others(bot);
        closed.extend(OF_THE_RELAY.map(|name| own.join(name)));
        let (settings, moved) = crate::moves::private(own, bot);
        closed.extend(moved);
        closed.retain(|p| !mine.iter().any(|m| within(real, m) && within(m, p)));
        closed.extend([self.config.inbox_dir.clone(), self.config.database.clone()]);
        closed.extend(self.discovery_dir());
        // Files with keys. One that is gone still has its copies.
        let mut keys = settings;
        if let Some(file) = &self.config.file {
            let text = std::fs::read_to_string(file).unwrap_or_default();
            keys.extend(crate::central::secret_files(&text, &self.config.base_dir));
            keys.push(file.clone());
        }
        // SQLite keeps the newest messages next to a database (`-wal`), and a copy of a file is
        // named after it.
        let beside = |path: &Path| {
            let (Some(name), Some(dir), Some(real_name)) =
                (path.file_name(), path.parent(), real.file_name())
            else {
                return false;
            };
            let name = name.to_string_lossy().to_lowercase();
            real_name.to_string_lossy().to_lowercase().starts_with(&name)
                && real.parent().is_some_and(|p| std::fs::canonicalize(dir).is_ok_and(|d| d == p))
        };
        crate::moves::is_retired(real)
            || keys.iter().any(|path| crate::central::overlap(path, real) || beside(path))
            || closed
                .iter()
                .any(|path| crate::central::overlap(path, real) || (path.is_file() && beside(path)))
    }

    /// The ids of the bots a connection has, for the ones that can only be found by asking all.
    pub(crate) fn bots_on(&self, handle: &crate::core::Handle) -> Vec<Arc<BotSlot>> {
        match &handle.config.route {
            None => vec![self.bots.only()],
            Some(route) => {
                let ids: HashSet<&str> = route.bots().into_iter().collect();
                self.bots.all().into_iter().filter(|s| ids.contains(s.id.as_str())).collect()
            }
        }
    }
}
