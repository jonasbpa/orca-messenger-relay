//! The relay hub: connector handles, the event loop that receives what connectors report, who
//! may talk to the bot, and the shared state the API uses. What happens to an accepted message
//! is the bot's part (`bot.rs`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use relay_connector::{
    Capabilities, Command, CommandResult, Connector, ConnectorError, ConnectorInfo, ConnectorState, Event,
    Inbound, InboundResult, Pairing, SourcedEvent, Status,
};
use relay_store::Store;
use serde_json::json;
use tracing::{debug, error, info, warn};

use crate::audit::Audit;
use crate::bot::Bot;
use crate::bots::{BotSlot, Bots, Part};
use crate::config::{Config, ConnectorConfig, GroupMode, GroupPolicy};
use crate::recovery::{Held, Kind};

/// Relay version, announced to connectors and in `/v1/status`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The release tag of an official build: the release workflows set `ORCA_RELAY_RELEASE` when
/// they compile the archives and images. Any other build (cargo build, a local or dev archive)
/// has none and reports itself as a local build.
pub fn release() -> Option<&'static str> {
    option_env!("ORCA_RELAY_RELEASE").map(str::trim).filter(|r| !r.is_empty())
}

/// What `GET /v1/connectors` and `orca-relay paths` say about this program. The executable's
/// path goes only to the relay's own session (a program of its user on its machine).
pub fn build_info(local: bool) -> serde_json::Value {
    let mut build = serde_json::json!({ "official": release().is_some(), "release": release() });
    if local {
        build["executable"] = serde_json::json!(std::env::current_exe().ok());
    }
    build
}

/// Builds built-in connectors by kind (`telegram`, `whatsapp-rust`); `None` for unknown kinds.
pub type ConnectorFactory = Arc<dyn Fn(&ConnectorConfig) -> Option<Arc<dyn Connector>> + Send + Sync>;

/// Turns a raw Telegram message stored by the TypeScript relay (`telegram_pending`) into an
/// inbound message, given the allowed user ids.
pub type LegacyTelegram = Arc<dyn Fn(&str, &[String]) -> Option<Inbound> + Send + Sync>;

#[derive(Debug, Clone, Default)]
pub struct HandleState {
    pub info: Option<ConnectorInfo>,
    pub caps: Capabilities,
    pub status: Status,
    pub pairing: Option<Pairing>,
    pub last_inbound: Option<i64>,
    pub started: bool,
    /// Why the relay could not run it, or stopped it.
    pub problem: Option<relay_connector::Problem>,
}

impl HandleState {
    pub fn account(&self) -> Option<&str> {
        self.status.account.as_deref().or_else(|| self.info.as_ref()?.account.as_deref())
    }
}

/// A group the bot received a message from: what the panel offers to allow.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeenGroup {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Epoch milliseconds of the last message seen.
    pub last_seen: i64,
}

/// Groups kept per connector (the most recent ones).
const SEEN_GROUPS: usize = 50;

/// One configured connector.
pub struct Handle {
    pub config: ConnectorConfig,
    /// Where the running connector is; shared by every handle of this id.
    pub(crate) slot: Arc<crate::connectors::Slot>,
    /// Which running connector this handle wants (see `connectors.rs`).
    pub(crate) generation: u64,
    pub allowed: Vec<String>,
    pub groups: GroupPolicy,
    /// Shared with the handle an edit replaces this one with, while the connector keeps running.
    pub state: Arc<RwLock<HandleState>>,
    /// Groups messages came from (also ones not allowed), newest first; kept in the database.
    pub seen_groups: Arc<Mutex<Vec<SeenGroup>>>,
    /// People and groups the bot does not talk to yet (see `requests.rs`); kept in the database.
    pub requests: Arc<Mutex<Vec<crate::requests::Request>>>,
    /// Open invites (code hashes); kept in the database.
    pub invites: Arc<Mutex<Vec<crate::requests::Invite>>>,
    /// Names and handles for allowed senders, kept in the database apart from relay.toml.
    pub contacts: Arc<Mutex<std::collections::BTreeMap<String, Contact>>>,
}

/// A sender's name as last seen.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contact {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
}

impl Contact {
    pub(crate) fn from_seen(name: Option<&str>, username: Option<&str>) -> Option<Self> {
        let clean =
            |value: &str| value.trim().chars().filter(|c| !c.is_control()).take(64).collect::<String>();
        let name = name.map(clean).filter(|value| !value.is_empty());
        let username = username.map(clean).filter(|value| !value.is_empty());
        (name.is_some() || username.is_some()).then_some(Self { name, username })
    }
}

pub(crate) fn contacts_key(id: &str) -> String {
    format!("relay:contacts:{id}")
}

pub(crate) fn seen_groups_key(id: &str) -> String {
    format!("relay:groups:{id}")
}

pub(crate) fn requests_key(id: &str) -> String {
    format!("relay:requests:{id}")
}

pub(crate) fn invites_key(id: &str) -> String {
    format!("relay:invites:{id}")
}

impl Handle {
    /// The bot that answers in a chat of a connection with several bots; `None`: nobody.
    /// `group` says that the chat is one, for a group this connection never saw.
    pub fn answers_in(&self, chat: &str, group: bool) -> Option<&str> {
        let route = self.config.route.as_ref()?;
        match route.group(chat) {
            Some(g) => g.bot.as_deref(),
            None if group || self.is_group(chat) => None,
            None => route.bot.as_deref(),
        }
    }

    fn is_group(&self, chat: &str) -> bool {
        match self.config.platform() {
            "whatsapp" => chat.ends_with("@g.us"),
            "telegram" => chat.starts_with('-'),
            _ => {
                self.seen_groups.lock().is_ok_and(|l| l.iter().any(|g| g.id == chat))
                    || self.requests.lock().is_ok_and(|l| l.iter().any(|r| r.kind == "group" && r.id == chat))
            }
        }
    }

    /// Whether the owner decided about a group: a bot takes part in it, or nobody on purpose.
    /// Any other is a request, and may be left after a while.
    pub fn knows_group(&self, chat: &str) -> bool {
        self.groups.allowed.iter().any(|g| g == chat)
            || self.config.route.as_ref().is_some_and(|r| r.group(chat).is_some())
    }

    /// Whether a bot answers anywhere on this connection.
    pub fn serves(&self, bot: &str) -> bool {
        self.config.route.as_ref().is_none_or(|r| r.bots().contains(&bot))
    }

    /// The channel name a bot knows this connection by.
    pub fn name_for(&self, bot: &crate::config::BotConfig) -> String {
        bot.channels.get(&self.config.id).unwrap_or(&self.config.channel).clone()
    }

    /// Whether a chat is certainly no group. Where the platform's ids do not tell, that is only
    /// known of the people in the settings.
    fn is_private(&self, chat: &str) -> bool {
        match self.config.platform() {
            "whatsapp" | "telegram" => !self.is_group(chat),
            _ => self.allowed.iter().any(|a| a == chat),
        }
    }

    /// The chat a bot may write to, as the connector gets it; `None` when it may not. A bot of
    /// some groups writes to those only. The bot of the private chats also writes first, as a
    /// relay's only bot always could, but never into another bot's group,
    /// nor into one the settings leave unclear.
    pub fn may_write(&self, bot: &str, chat: &str) -> Option<String> {
        let Some(route) = &self.config.route else { return Some(chat.into()) };
        let chat = chat.trim();
        let private = route.bot.as_deref() == Some(bot);
        if let Some(g) = route.group(chat) {
            let ok = !g.closed && (g.bot.as_deref() == Some(bot) || (g.bot.is_none() && private));
            return ok.then(|| chat.into());
        }
        if !private || (route.unclear && !self.is_private(chat)) {
            return None;
        }
        let others: Vec<&str> = route
            .groups
            .iter()
            .filter(|g| g.closed || g.bot.as_deref().is_some_and(|b| b != bot))
            .map(|g| g.id.as_str())
            .collect();
        // A platform may accept several spellings of one chat: only the plain one was compared
        // with the other bots' groups.
        let plain =
            (others.is_empty() && !route.unclear) || plain_chat(self.config.platform(), chat, &others);
        plain.then(|| chat.into())
    }

    pub fn caps(&self) -> Capabilities {
        self.state.read().map(|s| s.caps.clone()).unwrap_or_default()
    }

    pub fn snapshot(&self) -> HandleState {
        self.state.read().map(|s| s.clone()).unwrap_or_default()
    }

    /// The connector's name in error messages (`whatsapp (whatsmeow)`).
    pub fn label(&self) -> String {
        match self.snapshot().info {
            Some(info) => format!("{} ({})", self.config.channel, info.kind),
            None => self.config.channel.clone(),
        }
    }

    /// Runs a command; a connector that is not started answers `notConnected` itself. While an
    /// edit replaces the connector, the command waits for the new one.
    pub async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        self.slot.reached(self.generation).await;
        let slot = self.slot.running.read().await;
        match slot.as_ref() {
            Some(running) => running.connector.call(command).await,
            None => Err(ConnectorError::not_connected(format!("{} is not running", self.label()))),
        }
    }
}

/// Whether a chat id is written in the one form the platform itself uses, and is none of `others`.
fn plain_chat(platform: &str, chat: &str, others: &[&str]) -> bool {
    match platform {
        // `@name` can be a public group.
        "telegram" => chat.parse::<i64>().is_ok_and(|id| id.to_string() == chat),
        "whatsapp" => match chat.split_once('@') {
            Some((user, server)) => {
                !user.is_empty()
                    && user.bytes().all(|b| b.is_ascii_digit() || b == b'-')
                    && server.bytes().all(|b| b.is_ascii_lowercase() || b == b'.')
            }
            None => chat.bytes().all(|b| b.is_ascii_digit()),
        },
        _ => {
            !chat.chars().any(|c| c.is_control() || c.is_whitespace())
                && !others.iter().any(|o| o.to_lowercase() == chat.to_lowercase())
        }
    }
}

/// 32 random bytes as hex.
pub(crate) fn random_hex() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no randomness for the session token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub struct Core {
    pub config: Config,
    pub store: Store,
    pub audit: Audit,
    /// The bots' parts: what happens to a message once it is accepted (see `bot.rs`).
    pub(crate) bots: Bots,
    /// The enabled connectors. An edit replaces a handle; what runs behind it is in `slots`.
    pub(crate) handles: RwLock<Vec<Arc<Handle>>>,
    pub(crate) slots: crate::connectors::Slots,
    pub(crate) factory: ConnectorFactory,
    /// Every configured connector, disabled ones included, as relay.toml has them now.
    pub(crate) connectors: RwLock<Vec<ConnectorConfig>>,
    /// What the owner looked at while adding connectors, by digest.
    pub(crate) reviews: crate::custom::Reviews,
    pub(crate) jobs: crate::jobs::Jobs,
    pub(crate) stopping: AtomicBool,
    pub(crate) legacy_telegram: Option<LegacyTelegram>,
    /// One event loop per connection (see `events.rs`).
    pub(crate) events: crate::events::Loops,
    /// A stop asked for through the API (`POST /v1/shutdown`).
    stop_request: tokio::sync::Notify,
    /// The stop was asked for to start again with an edited `relay.toml`.
    restart: AtomicBool,
    /// One connector edit at a time.
    pub(crate) edit_lock: tokio::sync::Mutex<()>,
    /// A random token made at each start, accepted for every endpoint, and written only to the
    /// private discovery file (see `discovery.rs`) so the Orca plugin on this machine and its
    /// tools pair with the relay without anyone typing a token.
    pub session_token: String,
    pub(crate) boot_id: String,
    /// What `GET /v1/events` streams: connector states, webhook results, new groups, stops.
    pub events_out: tokio::sync::broadcast::Sender<serde_json::Value>,
    pub(crate) stream_stop: tokio::sync::watch::Sender<bool>,
    /// The discovery file this relay keeps, with what it needs to write it again.
    pub(crate) discovery: Mutex<Option<crate::discovery::Written>>,
    /// Parts of the settings that are switched off, as last loaded (several bots only).
    pub(crate) problems: RwLock<Vec<crate::central::SectionProblem>>,
    /// Bots and connections that wait for the owner after repeated crashes.
    pub(crate) held: Arc<Held>,
    /// Whether messages wait for an update to be checked (`trial.rs`).
    pub(crate) trial: crate::trial::Trial,
    /// Old addresses of bots that moved here (`moves.rs`).
    pub(crate) doors: crate::moves::Doors,
}

impl Core {
    /// Builds the hub; connectors are created but not started.
    pub fn new(
        config: Config,
        store: Store,
        factory: ConnectorFactory,
        legacy_telegram: Option<LegacyTelegram>,
    ) -> anyhow::Result<Arc<Self>> {
        let slots = crate::connectors::Slots::default();
        let mut handles = Vec::new();
        for c in config.connectors.iter().filter(|c| c.enabled) {
            // Checked here, so a relay whose build lacks a connector says so at start.
            // With several bots a connection this build cannot run is off by itself.
            if config.central.is_none() {
                crate::connectors::create(&factory, &config.base_dir, c)?;
            }
            handles.push(crate::connectors::build_handle(&store, c, &slots, None)?);
        }
        let connectors = RwLock::new(config.connectors.clone());
        let audit = Audit::new(&config.state_dir);
        let session_token = random_hex()?;
        let boot_id = random_hex()?;
        let events_out = tokio::sync::broadcast::channel(64).0;
        let held = Arc::new(Held::default());
        if config.central.is_some() && crate::recovery::keeps_crashing(&config.state_dir) {
            error!(
                "the relay stopped unexpectedly several times: its bots and connections wait to be turned on again, one by one, with `orca-relay turn-on`"
            );
            for c in &config.connectors {
                held.hold(Kind::Connection, &c.id);
            }
            for b in config.bots() {
                held.hold(Kind::Bot, &b.id);
            }
        }
        let bots = match &config.central {
            Some(central) => Bots::several(central, &events_out, held.clone())?,
            None => {
                Bots::one(Bot::new(config.bot(), store.clone(), audit.clone(), events_out.clone(), None)?)
            }
        };
        let problems = RwLock::new(config.central.as_ref().map(|c| c.problems.clone()).unwrap_or_default());
        let core = Arc::new(Core {
            config,
            store,
            audit,
            bots,
            handles: RwLock::new(handles),
            slots,
            factory,
            connectors,
            reviews: crate::custom::Reviews::default(),
            jobs: crate::jobs::Jobs::default(),
            stopping: AtomicBool::new(false),
            legacy_telegram,
            events: crate::events::Loops::default(),
            stop_request: tokio::sync::Notify::new(),
            restart: AtomicBool::new(false),
            edit_lock: tokio::sync::Mutex::new(()),
            session_token,
            boot_id,
            events_out,
            stream_stop: tokio::sync::watch::channel(false).0,
            discovery: Mutex::default(),
            problems,
            held,
            trial: crate::trial::Trial::default(),
            doors: crate::moves::Doors::default(),
        });
        for bot in core.bots.running() {
            bot.attach(&core);
        }
        Ok(core)
    }

    /// Tells the `GET /v1/events` listeners (none listening is fine).
    pub fn publish(&self, event: serde_json::Value) {
        let _ = self.events_out.send(event);
    }

    pub(crate) fn publish_connector(&self, handle: &Handle) {
        let s = handle.snapshot();
        self.publish(json!({
            "type": "connector",
            "id": handle.config.id,
            "state": s.status.state,
            "detail": s.status.detail,
            "pairing": s.pairing.is_some(),
            "started": s.started,
        }));
    }

    /// Asks the running relay to stop as on Ctrl+C (open batches flushed, connectors stopped).
    pub fn request_stop(&self) {
        self.stop_request.notify_one();
    }

    /// Asks the running relay to stop as on Ctrl+C and start again (its configuration changed).
    pub fn request_restart(&self) {
        self.restart.store(true, Ordering::SeqCst);
        self.stop_request.notify_one();
    }

    /// Whether the relay stops to start again.
    pub fn restart_requested(&self) -> bool {
        self.restart.load(Ordering::SeqCst)
    }

    /// Resolves once `request_stop` was called (also when it was called before).
    pub async fn stop_requested(&self) {
        self.stop_request.notified().await;
    }

    pub fn stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    /// The connection a bot knows by a channel name.
    pub fn connection_of(&self, bot: &crate::config::BotConfig, channel: &str) -> Option<Arc<Handle>> {
        self.handles().into_iter().find(|h| h.serves(&bot.id) && h.name_for(bot) == channel)
    }

    /// Whether this relay serves several bots (`central.rs`).
    pub fn central(&self) -> bool {
        self.config.central.is_some()
    }

    /// The name a connection uses for its bot: the one of its private chats.
    pub(crate) fn name_on(&self, c: &ConnectorConfig) -> String {
        let id = c.route.as_ref().map(|r| r.bot.as_deref().unwrap_or_default());
        self.bots.name(id).unwrap_or_else(|| self.config.bot_name.clone())
    }

    pub fn by_id(&self, id: &str) -> Option<Arc<Handle>> {
        self.handles().into_iter().find(|h| h.config.id == id)
    }

    pub fn handles(&self) -> Vec<Arc<Handle>> {
        self.handles.read().map(|h| h.clone()).unwrap_or_default()
    }

    /// Every configured connector, disabled ones included.
    pub fn connectors(&self) -> Vec<ConnectorConfig> {
        self.connectors.read().map(|c| c.clone()).unwrap_or_default()
    }

    /// Why a channel cannot be used (the messages of the TypeScript relay for its two channels).
    pub fn channel_error(&self, channel: &str) -> String {
        if self.central() {
            // Says the same whether or not another bot has such a channel.
            return format!("unknown channel {channel}");
        }
        let configured = self.connectors().into_iter().find(|c| c.channel == channel);
        match (channel, configured) {
            ("whatsapp", _) => "whatsapp is disabled on this relay (RELAY_WHATSAPP_ENABLED=false)".into(),
            ("telegram", None) => "telegram is not configured (RELAY_TELEGRAM_BOT_TOKEN is unset)".into(),
            (_, Some(_)) => format!("{channel} is disabled on this relay"),
            (_, None) => format!("unknown channel {channel}"),
        }
    }

    /// Starts every connector. Their events wait until [`Core::listen`], so messages left from
    /// a previous run (see [`Core::replay`]) join their batches before new ones.
    pub async fn start_connectors(self: &Arc<Self>) {
        self.events.open();
        for handle in self.handles() {
            self.converge(&handle.config.id).await;
        }
    }

    /// Starts handling connector events (call after `start_connectors` and `replay`).
    pub fn listen(&self) {
        self.events.listen();
    }

    pub(crate) async fn on_event(self: &Arc<Self>, ev: SourcedEvent) {
        let (id, generation) = crate::connectors::parse_source(&ev.instance);
        let Some(handle) = self.by_id(id) else { return };
        // One that is being replaced: its last messages count, its state does not.
        if generation != handle.generation
            && matches!(ev.event, Event::Status(_) | Event::Ready(_) | Event::Pairing(_) | Event::Problem(_))
        {
            return;
        }
        // Another connector already serves its account and has these messages too.
        if handle.duplicate() && !matches!(ev.event, Event::Log(_) | Event::Audit(_)) {
            return;
        }
        match ev.event {
            event @ (Event::Inbound { .. } | Event::Stranger { .. } | Event::Answer { .. }) => {
                if self.trial.over() {
                    return self.from_people(&handle, event);
                }
                if handle.config.platform() == "telegram" {
                    // Without an answer it is offered again to whoever runs next. Its loop goes
                    // on: how the connection does is part of what is being checked.
                    let core = self.clone();
                    tokio::spawn(async move {
                        if core.trial.passed().await {
                            core.from_people(&handle, event);
                        }
                    });
                    return;
                }
                self.keep_for_later(&handle, event);
            }
            Event::Status(status) => {
                match status.state {
                    ConnectorState::Connected => info!("connector {}: connected", handle.config.id),
                    ConnectorState::LoggedOut | ConnectorState::Error => error!(
                        "connector {}: {:?} {}",
                        handle.config.id,
                        status.state,
                        status.detail.as_deref().unwrap_or("")
                    ),
                    s => info!(
                        "connector {}: {:?} {}",
                        handle.config.id,
                        s,
                        status.detail.as_deref().unwrap_or("")
                    ),
                }
                let connected = status.state == ConnectorState::Connected;
                if let Ok(mut s) = handle.state.write() {
                    if connected {
                        s.pairing = None;
                    }
                    s.status = status;
                }
                if connected {
                    self.one_link_per_account(&handle);
                } else if handle.snapshot().status.state == ConnectorState::LoggedOut {
                    self.account_gone(&handle.config.id);
                }
                self.publish_connector(&handle);
            }
            Event::Ready(result) => {
                info!(
                    "connector {} (re)started: {} {} (protocol {})",
                    handle.config.id, result.connector.kind, result.connector.version, result.protocol
                );
                if let Ok(mut s) = handle.state.write() {
                    s.info = Some(result.connector);
                    s.caps = result.capabilities;
                    s.started = true;
                    s.problem = None;
                }
            }
            Event::Problem(problem) => {
                if let Ok(mut s) = handle.state.write() {
                    s.status = Status::new(ConnectorState::Error, Some(problem.message.clone()));
                    s.problem = Some(problem);
                }
                self.publish_connector(&handle);
            }
            Event::Pairing(pairing) => {
                info!(
                    "connector {} is waiting to be paired ({}); run `orca-relay pair {}` to see it",
                    handle.config.id, pairing.kind, handle.config.id
                );
                if let Ok(mut s) = handle.state.write() {
                    s.pairing = Some(pairing);
                }
                self.publish_connector(&handle);
            }
            Event::Log(line) => match line.level.as_str() {
                "error" => error!(target: "connector", "[{}] {}", handle.config.id, line.message),
                "warn" => warn!(target: "connector", "[{}] {}", handle.config.id, line.message),
                "debug" => debug!(target: "connector", "[{}] {}", handle.config.id, line.message),
                _ => info!(target: "connector", "[{}] {}", handle.config.id, line.message),
            },
            Event::Audit(a) => {
                let mut fields = a.fields.map(serde_json::Value::Object).unwrap_or_else(|| json!({}));
                fields["connector"] = json!(handle.config.id);
                self.audit.write(&a.event, fields);
            }
            _ => {}
        }
    }

    /// Something a person did: a message, a first contact or an answer.
    fn from_people(self: &Arc<Self>, handle: &Arc<Handle>, event: Event) {
        match event {
            Event::Inbound { message, reply } => {
                let _ = reply.send(self.accept(handle, message, None));
            }
            Event::Stranger { stranger, reply } => {
                let (core, handle) = (self.clone(), handle.clone());
                tokio::spawn(async move {
                    let _ = reply.send(Ok(core.stranger(&handle, stranger).await));
                });
            }
            Event::Answer { answer, reply } => {
                let _ = reply.send(Ok(self.answer(handle, answer)));
            }
            _ => {}
        }
    }

    /// Writes down what arrived while an update is checked, and answers as if it was taken. When
    /// that fails nothing is answered, and the connector does what it does for a relay that is off.
    fn keep_for_later(self: &Arc<Self>, handle: &Arc<Handle>, event: Event) {
        use crate::trial::{Kept, What};
        let what = match &event {
            Event::Inbound { message, .. } => What::Inbound(Box::new(message.clone())),
            Event::Stranger { stranger, .. } => What::Stranger(stranger.clone()),
            Event::Answer { answer, .. } => What::Answer(answer.clone()),
            _ => return,
        };
        let bot = match &what {
            What::Inbound(m) => handle.answers_in(&m.chat, m.group.is_some()).map(String::from),
            _ => None,
        };
        let kept = Kept { connection: handle.config.id.clone(), bot, event: what };
        match self.trial.keep(&self.config.state_dir, &kept) {
            Ok(true) => match event {
                Event::Inbound { reply, .. } => {
                    let mut result = InboundResult::default();
                    result.accepted = true;
                    let _ = reply.send(Ok(result));
                }
                Event::Stranger { reply, .. } => {
                    let _ = reply.send(Ok(relay_connector::StrangerResult::default()));
                }
                Event::Answer { reply, .. } => {
                    let _ = reply.send(Ok(relay_connector::AnswerResult::default()));
                }
                _ => {}
            },
            Ok(false) => self.from_people(handle, event),
            Err(e) => error!("connector {}: a message could not be kept: {e}", handle.config.id),
        }
    }

    /// Takes in what arrived while an update was checked, by this program or the one before it.
    /// From then on messages are taken as they come. What is for a bot or a connection that is off
    /// stays, so this runs again after every edit.
    pub(crate) fn take_kept(self: &Arc<Self>) {
        use crate::trial::What;
        self.trial.pass(&self.config.state_dir, |kept| {
            let Some(handle) = self.by_id(&kept.connection) else {
                // One that is off can come back; one that was removed cannot.
                return !self.connectors().iter().any(|c| c.id == kept.connection);
            };
            match &kept.event {
                What::Inbound(message) => {
                    let group = message.group.is_some();
                    let bot = kept.bot.as_deref().or_else(|| handle.answers_in(&message.chat, group));
                    if bot.and_then(|id| self.bots.get(id)).is_some_and(|s| s.running().is_none()) {
                        return false;
                    }
                    if let Err(e) = self.accept(&handle, (**message).clone(), bot) {
                        warn!("connector {}: a kept message was not taken: {}", kept.connection, e.message);
                    }
                }
                What::Stranger(stranger) => {
                    let (core, stranger) = (self.clone(), stranger.clone());
                    tokio::spawn(async move {
                        let chat = stranger.chat.clone();
                        // Whoever came with an invite was not welcomed yet.
                        if let Some(text) = core.stranger(&handle, stranger).await.reply {
                            let mut cmd = relay_connector::SendText::default();
                            (cmd.chat, cmd.text) = (chat, text);
                            let _ = handle.call(Command::SendText(cmd)).await;
                        }
                    });
                }
                What::Answer(answer) => {
                    let _ = self.answer(&handle, answer.clone());
                }
            }
            true
        });
    }

    /// An inbound message from a connector: checked, then taken by the bot of its chat, which
    /// stores it and queues it for the chat's batch. Runs on the connection's event loop, so
    /// messages join their batches in arrival order. `bot`: whose message it is, when that was
    /// settled before the chat may have gone to another one.
    fn accept(
        self: &Arc<Self>,
        handle: &Arc<Handle>,
        mut message: Inbound,
        bot: Option<&str>,
    ) -> Result<InboundResult, ConnectorError> {
        let channel = &handle.config.channel;
        if handle.allowed.contains(&message.sender) {
            self.remember_contact(
                handle,
                &message.sender,
                message.sender_name.as_deref(),
                message.sender_username.as_deref(),
            );
        }
        let listed = handle.config.route.as_ref().is_some_and(|r| r.group(&message.chat).is_some());
        let group = message.group.is_some() || listed;
        if group {
            if !self.group_message_allowed(handle, &message) {
                // Group chatter the bot does not take part in: nothing to forward, no error.
                self.discard_media(handle, &message);
                return Ok(InboundResult::default());
            }
        } else if !handle.allowed.iter().any(|a| a == &message.sender) {
            // The connector already filters senders; check again so a connector bug cannot open
            // the relay up.
            self.audit.write("inbound-refused", json!({"channel": channel}));
            warn!("refused a {channel} message from a sender that is not allowed");
            self.discard_media(handle, &message);
            return Err(ConnectorError::invalid("sender is not allowed"));
        }
        if let Ok(mut s) = handle.state.write() {
            s.last_inbound = Some(relay_core::time::now_ms());
        }
        let whose = bot.or_else(|| handle.answers_in(&message.chat, group));
        let slot = match &handle.config.route {
            None => self.bots.only(),
            Some(_) => match whose.and_then(|id| self.bots.get(id)) {
                Some(slot) => slot,
                None => {
                    debug!("connector {}: a message in a chat without a bot", handle.config.id);
                    self.discard_media(handle, &message);
                    return Ok(InboundResult::default());
                }
            },
        };
        let taken = match &slot.part {
            Part::Running(bot) => {
                let name = handle.name_for(&bot.config);
                if self.central() {
                    if bot.took(&name, &message) {
                        self.discard_media(handle, &message);
                    } else if let Some(path) = message.media.as_mut().and_then(|m| m.path.as_mut()) {
                        *path = bot.adopt_file(&self.media_dir(&handle.config.id), path);
                    }
                }
                bot.take(name, message.clone()).map_err(|e| e.to_string())
            }
            Part::Off(_) => Err("this bot is off".into()),
        };
        match taken {
            Ok(()) => {
                let mut result = InboundResult::default();
                result.accepted = true;
                Ok(result)
            }
            Err(e) => Err(self.not_taken(handle, &slot, &message, e)),
        }
    }

    /// A message its bot could not keep. Telegram delivers it again later, which holds back
    /// everything behind it: with other bots on the connection it is refused for good instead,
    /// and the chat is told. WhatsApp does not deliver it again, so there the chat is always
    /// told; so it is where the relay does not know what the platform does.
    fn not_taken(
        self: &Arc<Self>,
        handle: &Arc<Handle>,
        slot: &Arc<BotSlot>,
        message: &Inbound,
        error: String,
    ) -> ConnectorError {
        error!("connector {}: a message could not be kept: {error}", handle.config.id);
        let others = handle.config.route.as_ref().is_some_and(|r| {
            r.bots().iter().any(|id| {
                *id != slot.id && self.bots.get(id).is_some_and(|s| matches!(s.part, Part::Running(_)))
            })
        });
        let platform = handle.config.platform();
        // A relay for one bot answers as it always did.
        if !others && (handle.config.route.is_none() || platform == "telegram") {
            return ConnectorError::failed(error);
        }
        let comes_again = !others && platform != "whatsapp";
        if !comes_again {
            self.discard_media(handle, message);
        }
        // WhatsApp connectors tell a private chat themselves when a message is not taken.
        let tells = message.group.is_none() && platform == "whatsapp";
        if !tells && slot.may_notify(&message.chat) {
            let handle = handle.clone();
            let mut cmd = relay_connector::SendText::default();
            cmd.chat = message.chat.clone();
            cmd.text =
                format!("⚠️ {} cannot receive messages right now. Please send this again later.", slot.name);
            tokio::spawn(async move {
                if let Err(e) = handle.call(Command::SendText(cmd)).await {
                    warn!("could not tell a chat that its bot is off: {e}");
                }
            });
        }
        if comes_again {
            return ConnectorError::failed(error);
        }
        ConnectorError::invalid("the bot of this chat is not available")
    }

    /// Where a connection saves what it receives. With several bots that is a folder of its own,
    /// and each file moves to the inbox of the bot that gets the message.
    pub(crate) fn media_dir(&self, connection: &str) -> std::path::PathBuf {
        if self.central() { self.config.inbox_dir.join(connection) } else { self.config.inbox_dir.clone() }
    }

    /// Removes the file of a message no bot gets (several bots only: a file for one bot is kept
    /// as it always was).
    fn discard_media(&self, handle: &Handle, message: &Inbound) {
        let Some(path) = message.media.as_ref().and_then(|m| m.path.as_ref()) else { return };
        let path = std::path::Path::new(path);
        if self.central() && relay_core::mime::inside(&self.media_dir(&handle.config.id), path) {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Whether a group message goes to the bot: groups are on, the group is allowed, the sender
    /// may talk there and, with `mentions`, the bot was mentioned or replied to. Every group is
    /// remembered, so the owner can allow it from the panel.
    fn group_message_allowed(self: &Arc<Self>, handle: &Arc<Handle>, message: &Inbound) -> bool {
        let name = message.group.as_ref().and_then(|g| g.name.clone());
        self.remember_group(handle, &message.chat, name);
        let policy = &handle.groups;
        let (mode, anyone) = match &handle.config.route {
            None => (policy.mode, policy.anyone),
            // The connector was given the widest rule of all groups; this group has its own.
            Some(route) => match route.group(&message.chat).filter(|g| g.bot.is_some()) {
                Some(g) => (g.mode, g.anyone),
                None => (GroupMode::Off, false),
            },
        };
        let ok = mode != GroupMode::Off
            && policy.allowed.iter().any(|g| g == &message.chat)
            && (anyone || handle.allowed.iter().any(|a| a == &message.sender))
            && (mode == GroupMode::All || message.mentioned);
        if !ok {
            debug!("connector {}: a group message was not for the bot", handle.config.id);
        }
        if !policy.allowed.iter().any(|g| g == &message.chat) {
            // A group the owner has not allowed: a request (with its name, no message content).
            self.request(
                handle,
                crate::requests::Seen {
                    kind: "group",
                    id: message.chat.clone(),
                    name: message.group.as_ref().and_then(|g| g.name.clone()),
                    ..Default::default()
                },
            );
        }
        ok
    }

    fn remember_group(&self, handle: &Handle, id: &str, name: Option<String>) {
        let Ok(mut seen) = handle.seen_groups.lock() else { return };
        let now = relay_core::time::now_ms();
        let changed = match seen.iter().position(|g| g.id == id) {
            // Written again only when the name changed or an hour went by.
            Some(i) => {
                let g = seen.remove(i);
                let changed = (name.is_some() && name != g.name) || now - g.last_seen > 3_600_000;
                seen.insert(0, SeenGroup { name: name.or(g.name), last_seen: now, ..g });
                changed
            }
            None => {
                seen.insert(0, SeenGroup { id: id.to_string(), name, last_seen: now });
                let mut nearby = 0;
                seen.retain(|g| {
                    if handle.knows_group(&g.id) {
                        return true;
                    }
                    nearby += 1;
                    nearby <= SEEN_GROUPS
                });
                true
            }
        };
        if changed && let Ok(v) = serde_json::to_string(&*seen) {
            let _ = self.store.set_kv(&seen_groups_key(&handle.config.id), &v);
            self.publish(json!({"type": "group", "connector": handle.config.id, "id": id}));
        }
    }

    /// Replays what a previous run left: buffered messages and the TypeScript relay's pending
    /// Telegram messages.
    pub fn replay(self: &Arc<Self>) {
        if let (Some(convert), false) = (&self.legacy_telegram, self.central())
            && let Some(bot) = self.bots.running().first()
            && let Some(handle) = bot.connection("telegram")
        {
            for (update_id, json) in bot.store.legacy_telegram_pending().unwrap_or_default() {
                if let Some(message) = convert(&json, &handle.allowed) {
                    let _ = bot.store.buffer_add("telegram", &message);
                }
                let _ = bot.store.remove_legacy_telegram_pending(update_id);
            }
        }
        for bot in self.bots.running() {
            bot.replay();
        }
    }

    /// Stop: flush every open batch (one short attempt each), then stop the connectors.
    pub async fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let bots = self.bots.running();
        for bot in &bots {
            bot.begin_stop();
        }
        self.jobs.stop().await;
        futures_util::future::join_all(bots.iter().map(|b| b.flush())).await;
        // Every connector, started or not: one whose first start failed may still be retrying.
        self.stop_connectors().await;
        self.events.close();
    }
}

/// How long a group the owner has not allowed may keep the bot before it leaves, if at all:
/// `autoLeave` in the connector's settings (off by default for existing configurations) and
/// `autoLeaveMinutes` (10 by default).
pub fn auto_leave(c: &ConnectorConfig) -> Option<std::time::Duration> {
    let on = c.settings.get("autoLeave").and_then(serde_json::Value::as_bool) == Some(true);
    let minutes = c
        .settings
        .get("autoLeaveMinutes")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(10)
        .clamp(1, 7 * 24 * 60);
    // A group whose entry cannot be read looks like one nobody allowed.
    let on = on && !c.route.as_ref().is_some_and(|r| r.unclear);
    on.then(|| std::time::Duration::from_secs(minutes * 60))
}

impl Core {
    /// Someone a connector does not forward: an invite code lets them in, else a request.
    pub(crate) async fn stranger(
        self: &Arc<Self>,
        handle: &Arc<Handle>,
        s: relay_connector::Stranger,
    ) -> relay_connector::StrangerResult {
        use crate::requests::{Seen, preview};
        let mut result = relay_connector::StrangerResult::default();
        if let Some(group) = &s.group {
            self.remember_group(handle, &s.chat, group.name.clone());
            if handle.knows_group(&s.chat) {
                return result;
            }
        }
        if s.group.is_none() {
            // Telegram: `/start <code>`; WhatsApp: the code as the message.
            let code = s.start.as_deref().or(s.preview.as_deref()).map(str::trim);
            let code =
                code.map(|text| text.strip_prefix(crate::requests::WHATSAPP_INVITE_PREFIX).unwrap_or(text));
            if let Some(code) = code.filter(|c| (8..=64).contains(&c.len()) && !c.contains(' '))
                && self.redeem_invite(handle, code, &s.sender).await
            {
                self.remember_contact(handle, &s.sender, s.sender_name.as_deref(), s.username.as_deref());
                result.allowed = true;
                result.reply =
                    Some(format!("Welcome! You can now write to {}.", self.name_on(&handle.config)));
                return result;
            }
        }
        let seen = match &s.group {
            Some(g) => Seen { kind: "group", id: s.chat.clone(), name: g.name.clone(), ..Seen::default() },
            None => Seen {
                kind: "person",
                id: s.sender.clone(),
                name: s.sender_name.clone(),
                username: s.username.clone(),
                preview: s.preview.as_deref().and_then(preview),
            },
        };
        self.request(handle, seen);
        result
    }

    /// Keeps the name (and handle) a sender showed, when it changed. Writes only on a change.
    fn remember_contact(&self, handle: &Handle, id: &str, name: Option<&str>, username: Option<&str>) {
        let Some(next) = Contact::from_seen(name, username) else { return };
        let Ok(mut map) = handle.contacts.lock() else { return };
        let entry = map.get(id).cloned().unwrap_or_default();
        let merged = Contact {
            name: next.name.or(entry.name),
            // Telegram supplies a complete user profile on each message.
            username: if handle.config.kind == "telegram" {
                next.username
            } else {
                next.username.or(entry.username)
            },
        };
        self.save_contact(handle, id, &mut map, merged);
    }

    fn save_contact(
        &self,
        handle: &Handle,
        id: &str,
        map: &mut std::collections::BTreeMap<String, Contact>,
        merged: Contact,
    ) {
        if map.get(id) == Some(&merged) {
            return;
        }
        map.insert(id.to_string(), merged);
        if let Ok(v) = serde_json::to_string(map) {
            let _ = self.store.set_kv(&contacts_key(&handle.config.id), &v);
        }
        self.publish(json!({"type": "contact", "connector": handle.config.id}));
    }

    /// Backfills IDs already allowed before the relay learned to save names. Live profiles win
    /// if an inbound message arrives while a lookup is in flight.
    pub(crate) fn look_up_telegram_contacts(self: &Arc<Self>, handle: &Arc<Handle>) {
        let core = self.clone();
        let handle = handle.clone();
        tokio::spawn(async move {
            for id in &handle.allowed {
                if core.stopping() {
                    break;
                }
                if handle.contacts.lock().is_ok_and(|contacts| contacts.contains_key(id)) {
                    continue;
                }
                if let Ok(Some((name, username))) =
                    tokio::time::timeout(Duration::from_secs(5), handle.profile(id)).await
                    && let Some(contact) = Contact::from_seen(name.as_deref(), username.as_deref())
                    && let Ok(mut map) = handle.contacts.lock()
                    && !map.contains_key(id)
                {
                    core.save_contact(&handle, id, &mut map, contact);
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        });
    }

    /// Records a request (unless the owner ignored it) and arms auto-leave for a new group.
    pub(crate) fn request(self: &Arc<Self>, handle: &Arc<Handle>, seen: crate::requests::Seen) {
        let now = relay_core::time::now_ms();
        let (kind, id) = (seen.kind, seen.id.clone());
        let recorded = match handle.requests.lock() {
            Ok(mut list) => crate::requests::record(&mut list, seen, now),
            Err(_) => return,
        };
        if recorded.save {
            self.save_requests(handle);
        }
        if recorded.new {
            self.publish(json!({"type": "request", "connector": handle.config.id, "kind": kind}));
            self.audit.write("relay-request", json!({"connector": handle.config.id, "kind": kind}));
            if kind == "group" {
                self.arm_leave(handle, id, now);
            }
        }
    }

    pub(crate) fn save_requests(&self, handle: &Handle) {
        if let Ok(list) = handle.requests.lock()
            && let Ok(v) = serde_json::to_string(&*list)
        {
            let _ = self.store.set_kv(&requests_key(&handle.config.id), &v);
        }
    }

    pub(crate) fn save_invites(&self, handle: &Handle) {
        if let Ok(list) = handle.invites.lock()
            && let Ok(v) = serde_json::to_string(&*list)
        {
            let _ = self.store.set_kv(&invites_key(&handle.config.id), &v);
        }
    }

    async fn redeem_invite(self: &Arc<Self>, handle: &Arc<Handle>, code: &str, sender: &str) -> bool {
        let _edit = self.edit_lock.lock().await;
        if self.stopping() || self.restart_requested() || *self.stream_stop.borrow() {
            return false;
        }
        let Ok(mut invites) = handle.invites.lock() else { return false };
        let Some(at) = crate::requests::redemption(&invites, code, sender, relay_core::time::now_ms()) else {
            return false;
        };
        let key = invites_key(&handle.config.id);
        let store = |invites: &[crate::requests::Invite]| {
            serde_json::to_string(invites).ok().is_some_and(|value| self.store.set_kv(&key, &value).is_ok())
        };
        let mut reserved = invites.clone();
        reserved[at].redeeming = Some(sender.to_string());
        if !store(&reserved) {
            return false;
        }
        if let Err(err) =
            crate::manage::allow_invited_sender(&self.config, &self.connectors(), &handle.config.id, sender)
        {
            if !store(&invites) {
                *invites = reserved;
            }
            warn!("connector {}: could not add an invited sender: {}", handle.config.id, err.message());
            return false;
        }
        *invites = reserved;
        let mut consumed = invites.clone();
        consumed.remove(at);
        if store(&consumed) {
            *invites = consumed;
        }
        drop(invites);
        if let Ok(mut list) = handle.requests.lock() {
            list.retain(|r| !(r.kind == "person" && r.id == sender));
        }
        self.save_requests(handle);
        self.audit.write("relay-invite-used", json!({"connector": handle.config.id}));
        let core = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let _edit = core.edit_lock.lock().await;
            if !core.stopping()
                && !core.restart_requested()
                && !*core.stream_stop.borrow()
                && let Err(e) = core.reload_connectors()
            {
                warn!("could not apply the edited configuration: {}", e.message());
            }
        });
        true
    }

    /// After the grace time, leaves a group the owner has not allowed (if the connector can).
    /// The connector's settings are read again when the time comes: an edit may have allowed
    /// the group, or turned auto-leave off, meanwhile.
    fn arm_leave(self: &Arc<Self>, handle: &Arc<Handle>, chat: String, first_seen: i64) {
        if auto_leave(&handle.config).is_none() {
            return;
        }
        let core = self.clone();
        let id = handle.config.id.clone();
        tokio::spawn(async move {
            let waiting = |handle: &Handle| {
                auto_leave(&handle.config).is_some()
                    && !handle.knows_group(&chat)
                    && handle
                        .requests
                        .lock()
                        .map(|l| l.iter().any(|r| r.kind == "group" && r.id == chat && !r.left))
                        .unwrap_or(false)
            };
            loop {
                let Some(handle) = core.by_id(&id).filter(|h| !core.stopping() && waiting(h)) else { return };
                let Some(grace) = auto_leave(&handle.config) else { return };
                let wait = first_seen + grace.as_millis() as i64 - relay_core::time::now_ms();
                if wait > 0 {
                    tokio::time::sleep(Duration::from_millis((wait as u64).min(1000))).await;
                    continue;
                }
                let state = handle.snapshot();
                if state.started && state.caps.leave_groups != Some(true) {
                    return;
                }
                if state.status.state == ConnectorState::Connected {
                    break;
                }
                // An overdue request can be restored while the connector is still reconnecting.
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            let _edit = core.edit_lock.lock().await;
            if core.stopping() || core.restart_requested() || *core.stream_stop.borrow() {
                return;
            }
            let Some(handle) = core.by_id(&id).filter(|h| waiting(h)) else { return };
            match handle.call(Command::LeaveGroup(relay_connector::LeaveGroup::new(chat.clone()))).await {
                Ok(_) => {
                    info!("connector {id}: left a group the owner has not allowed");
                    if let Ok(mut l) = handle.requests.lock()
                        && let Some(r) = l.iter_mut().find(|r| r.kind == "group" && r.id == chat)
                    {
                        r.left = true;
                    }
                    core.save_requests(&handle);
                    core.audit.write("relay-group-left", json!({"connector": id}));
                    core.publish(json!({"type": "request", "connector": id, "kind": "group"}));
                }
                Err(e) => warn!("connector {id}: could not leave a group: {e}"),
            }
        });
    }

    /// Arms auto-leave again for groups still waiting (a restart dropped their timers).
    pub fn rearm_leaves(self: &Arc<Self>) {
        for handle in self.handles() {
            self.rearm(&handle);
        }
    }

    pub(crate) fn rearm(self: &Arc<Self>, handle: &Arc<Handle>) {
        let pending: Vec<(String, i64)> = handle
            .requests
            .lock()
            .map(|l| {
                l.iter()
                    .filter(|r| r.kind == "group" && !r.left)
                    .map(|r| (r.id.clone(), r.first_seen))
                    .collect()
            })
            .unwrap_or_default();
        for (chat, first) in pending {
            if !handle.knows_group(&chat) {
                self.arm_leave(handle, chat, first);
            }
        }
    }
}

#[cfg(test)]
mod build_tests {
    #[test]
    fn a_build_without_the_release_marker_is_local_and_names_its_program_only_locally() {
        let local = super::build_info(true);
        assert_eq!(local["official"], super::release().is_some());
        assert_eq!(local["release"].as_str(), super::release());
        assert!(
            local["executable"]
                .as_str()
                .is_some_and(|p| p.contains("relay_server") || p.contains("relay-server"))
        );
        assert!(super::build_info(false).get("executable").is_none());
    }
}

#[cfg(test)]
mod leave_tests {
    use super::*;

    fn conn(kind: &str, channel: &str, settings: serde_json::Value) -> ConnectorConfig {
        ConnectorConfig {
            id: "c".into(),
            kind: kind.into(),
            channel: channel.into(),
            command: vec![],
            settings,
            enabled: true,
            ..Default::default()
        }
    }

    #[test]
    fn auto_leave_requires_explicit_opt_in() {
        for (kind, channel) in
            [("telegram", "telegram"), ("whatsapp-rust", "whatsapp"), ("external", "whatsapp")]
        {
            assert_eq!(auto_leave(&conn(kind, channel, json!({}))), None);
            assert_eq!(auto_leave(&conn(kind, channel, json!({"autoLeave": false}))), None);
            assert_eq!(
                auto_leave(&conn(kind, channel, json!({"autoLeave": true}))),
                Some(Duration::from_secs(600))
            );
        }
        assert_eq!(auto_leave(&conn("external", "custom", json!({}))), None);
        assert_eq!(
            auto_leave(&conn("external", "custom", json!({"autoLeave": true, "autoLeaveMinutes": 3}))),
            Some(Duration::from_secs(180))
        );
    }
}
