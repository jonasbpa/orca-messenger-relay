//! The relay hub: connector handles, the event loop that receives what connectors report, and
//! the shared state the forwarder, the sender and the API use.

use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use relay_connector::{
    Capabilities, Command, CommandResult, Connector, ConnectorContext, ConnectorError, ConnectorInfo,
    ConnectorState, Event, EventSink, Inbound, InboundResult, InitializeParams, Pairing, RelayInfo,
    SourcedEvent, Status,
};
use relay_core::debounce::{BatchTiming, DebounceOptions, Debouncer};
use relay_store::Store;
use serde_json::json;
use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::audit::Audit;
use crate::config::{Config, ConnectorConfig, GroupMode, GroupPolicy};
use crate::forward::Item;
use crate::transcriber::Transcriber;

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

/// Longest a message may wait for its media (download, transcription) before it goes without.
pub const PENDING_TIMEOUT: Duration = Duration::from_secs(7 * 60);
/// The same bound while stopping: a closing console leaves only a few seconds.
pub const SHUTDOWN_PENDING_TIMEOUT: Duration = Duration::from_secs(3);
/// Message ids already forwarded, so a redelivery is not sent twice.
const SEEN_LIMIT: usize = 1_000;
/// Attempts (counting ones a crash cut short) before a message is given up on.
pub const MAX_ATTEMPTS: i64 = 3;

#[derive(Debug, Clone, Default)]
pub struct HandleState {
    pub info: Option<ConnectorInfo>,
    pub caps: Capabilities,
    pub status: Status,
    pub pairing: Option<Pairing>,
    pub last_inbound: Option<i64>,
    pub started: bool,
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
    pub connector: Arc<dyn Connector>,
    pub allowed: Vec<String>,
    pub groups: GroupPolicy,
    pub state: RwLock<HandleState>,
    /// Groups messages came from (also ones not allowed), newest first; kept in the database.
    pub seen_groups: Mutex<Vec<SeenGroup>>,
    /// People and groups the bot does not talk to yet (see `requests.rs`); kept in the database.
    pub requests: Mutex<Vec<crate::requests::Request>>,
    /// Open invites (code hashes); kept in the database.
    pub invites: Mutex<Vec<crate::requests::Invite>>,
    /// Names and handles for allowed senders, kept in the database apart from relay.toml.
    pub contacts: Mutex<std::collections::BTreeMap<String, Contact>>,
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
    fn from_seen(name: Option<&str>, username: Option<&str>) -> Option<Self> {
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

fn seen_groups_key(id: &str) -> String {
    format!("relay:groups:{id}")
}

pub(crate) fn requests_key(id: &str) -> String {
    format!("relay:requests:{id}")
}

pub(crate) fn invites_key(id: &str) -> String {
    format!("relay:invites:{id}")
}

impl Handle {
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

    /// Runs a command; a connector that is not started answers `notConnected` itself.
    pub async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        self.connector.call(command).await
    }
}

/// 32 random bytes as hex.
fn random_hex() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no randomness for the session token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The installation id stored in the database, created on first use.
fn installation_id(store: &Store) -> anyhow::Result<String> {
    const KEY: &str = "relay:installation";
    if let Some(id) = store.get_kv(KEY)? {
        return Ok(id);
    }
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no randomness for the installation id: {e}"))?;
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    store.set_kv(KEY, &id)?;
    Ok(id)
}

pub struct Core {
    pub config: Config,
    pub store: Store,
    pub audit: Audit,
    pub transcriber: Transcriber,
    pub http: reqwest::Client,
    pub handles: Vec<Arc<Handle>>,
    pub(crate) debouncer: Debouncer<Item>,
    seen: Mutex<(VecDeque<String>, HashSet<String>)>,
    pub(crate) stopping: AtomicBool,
    pub(crate) last_webhook: Mutex<Option<(i64, crate::forward::Delivery)>>,
    /// Batches waiting for the Orca plugin while the bot has no webhook (see `outbox.rs`).
    pub outbox: crate::outbox::Outbox,
    pub(crate) uploads_dir: PathBuf,
    /// This installation's random id (kept in the database): webhook ids are scoped by it, so
    /// two relays never send the same id for different messages.
    pub(crate) installation: String,
    pub(crate) legacy_telegram: Option<LegacyTelegram>,
    events: Mutex<Option<mpsc::Sender<SourcedEvent>>>,
    /// Events received while starting, handled once `listen` runs (after the replay).
    pending_events: Mutex<Option<mpsc::Receiver<SourcedEvent>>>,
    /// A stop asked for through the API (`POST /v1/shutdown`).
    stop_request: tokio::sync::Notify,
    /// The stop was asked for to start again with an edited `relay.toml`.
    restart: AtomicBool,
    /// One connector edit at a time.
    pub(crate) edit_lock: tokio::sync::Mutex<()>,
    /// Ends the event loop once the connectors are stopped.
    closed: tokio::sync::Notify,
    /// Wakes the batches held for rejected credentials once the webhook accepts a call.
    pub(crate) webhook_accepted: tokio::sync::Notify,
    /// A random token made at each start, accepted for every endpoint, and written only to the
    /// private discovery file (see `discovery.rs`) so the Orca plugin on this machine and its
    /// tools pair with the relay without anyone typing a token.
    pub session_token: String,
    pub(crate) boot_id: String,
    /// What `GET /v1/events` streams: connector states, webhook results, new groups, stops.
    pub events_out: tokio::sync::broadcast::Sender<serde_json::Value>,
    pub(crate) stream_stop: tokio::sync::watch::Sender<bool>,
}

impl Core {
    /// Builds the hub; connectors are created but not started.
    pub fn new(
        config: Config,
        store: Store,
        factory: ConnectorFactory,
        legacy_telegram: Option<LegacyTelegram>,
    ) -> anyhow::Result<Arc<Self>> {
        let mut handles = Vec::new();
        let base_dir = config.base_dir.clone();
        for c in config.connectors.iter().filter(|c| c.enabled) {
            let connector: Arc<dyn Connector> = if c.kind == "external" {
                Arc::new(crate::stdio::StdioConnector::new(&c.id, c.command.clone(), base_dir.clone()))
            } else {
                factory(c).ok_or_else(|| {
                    anyhow::anyhow!(
                        "connector {} has kind {}, which this build does not include",
                        c.id,
                        c.kind
                    )
                })?
            };
            let load = |key: String| store.get_kv(&key).ok().flatten();
            let mut seen: Vec<SeenGroup> =
                load(seen_groups_key(&c.id)).and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();
            let mut contacts: std::collections::BTreeMap<String, Contact> =
                load(contacts_key(&c.id)).and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();
            let mut requests: Vec<crate::requests::Request> =
                load(requests_key(&c.id)).and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();
            // Carry names over before removing requests the owner has allowed.
            let (allowed, groups) = (c.allowed(), c.groups());
            contacts.retain(|id, _| allowed.contains(id));
            for request in &requests {
                match request.kind.as_str() {
                    "person" if allowed.contains(&request.id) => {
                        if let Some(contact) =
                            Contact::from_seen(request.name.as_deref(), request.username.as_deref())
                        {
                            contacts.entry(request.id.clone()).or_insert(contact);
                        }
                    }
                    "group" if groups.allowed.contains(&request.id) && request.name.is_some() => {
                        if let Some(group) = seen.iter_mut().find(|g| g.id == request.id) {
                            if group.name.is_none() {
                                group.name.clone_from(&request.name);
                            }
                        } else {
                            seen.push(SeenGroup {
                                id: request.id.clone(),
                                name: request.name.clone(),
                                last_seen: request.last_seen,
                            });
                        }
                    }
                    _ => {}
                }
            }
            if let Ok(value) = serde_json::to_string(&contacts) {
                let key = contacts_key(&c.id);
                if load(key.clone()).as_deref() != Some(&value) && !contacts.is_empty() {
                    store.set_kv(&key, &value)?;
                }
            }
            if let Ok(value) = serde_json::to_string(&seen) {
                let key = seen_groups_key(&c.id);
                if load(key.clone()).as_deref() != Some(&value) && !seen.is_empty() {
                    store.set_kv(&key, &value)?;
                }
            }
            requests.retain(|r| match r.kind.as_str() {
                "person" => !allowed.contains(&r.id),
                _ => !groups.allowed.contains(&r.id),
            });
            let invites =
                load(invites_key(&c.id)).and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();
            handles.push(Arc::new(Handle {
                allowed,
                groups,
                config: c.clone(),
                connector,
                state: RwLock::new(HandleState::default()),
                seen_groups: Mutex::new(seen),
                requests: Mutex::new(requests),
                invites: Mutex::new(invites),
                contacts: Mutex::new(contacts),
            }));
        }
        let audit = Audit::new(&config.state_dir);
        let transcriber = Transcriber::new(config.transcription.clone(), config.inbox_dir.clone());
        // The webhook client follows no redirect: a signed call (or its bearer token) must not
        // reach another address, and a 301/302 would turn the POST into a GET.
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let uploads_dir = config.state_dir.join("uploads");
        let installation = installation_id(&store)?;
        let session_token = random_hex()?;
        let boot_id = random_hex()?;
        let options = DebounceOptions {
            quiet: Duration::from_millis(config.debounce.quiet_ms),
            max_wait: Duration::from_millis(config.debounce.max_wait_ms),
            pending_timeout: PENDING_TIMEOUT,
            shutdown_pending_timeout: SHUTDOWN_PENDING_TIMEOUT,
        };
        Ok(Arc::new_cyclic(|weak: &Weak<Core>| {
            let weak = weak.clone();
            let debouncer = Debouncer::new(
                options,
                Arc::new(move |_key, items| {
                    let weak = weak.clone();
                    Box::pin(async move {
                        match weak.upgrade() {
                            Some(core) => core.deliver(items).await,
                            None => Err("relay stopped".into()),
                        }
                    })
                }),
            );
            Core {
                config,
                store,
                audit,
                transcriber,
                http,
                handles,
                debouncer,
                seen: Mutex::default(),
                stopping: AtomicBool::new(false),
                last_webhook: Mutex::default(),
                outbox: crate::outbox::Outbox::default(),
                uploads_dir,
                installation,
                legacy_telegram,
                events: Mutex::default(),
                pending_events: Mutex::default(),
                stop_request: tokio::sync::Notify::new(),
                restart: AtomicBool::new(false),
                edit_lock: tokio::sync::Mutex::new(()),
                closed: tokio::sync::Notify::new(),
                webhook_accepted: tokio::sync::Notify::new(),
                session_token,
                boot_id,
                events_out: tokio::sync::broadcast::channel(64).0,
                stream_stop: tokio::sync::watch::channel(false).0,
            }
        }))
    }

    /// Tells the `GET /v1/events` listeners (none listening is fine).
    pub fn publish(&self, event: serde_json::Value) {
        let _ = self.events_out.send(event);
    }

    fn publish_connector(&self, handle: &Handle) {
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

    pub fn answer_timing(&self) -> BatchTiming {
        BatchTiming {
            quiet: Duration::from_millis(self.config.debounce.answer_quiet_ms),
            max_wait: Duration::from_millis(self.config.debounce.answer_max_wait_ms),
        }
    }

    pub fn by_channel(&self, channel: &str) -> Option<Arc<Handle>> {
        self.handles.iter().find(|h| h.config.channel == channel).cloned()
    }

    pub fn by_id(&self, id: &str) -> Option<Arc<Handle>> {
        self.handles.iter().find(|h| h.config.id == id).cloned()
    }

    /// Why a channel cannot be used (the messages of the TypeScript relay for its two channels).
    pub fn channel_error(&self, channel: &str) -> String {
        let configured = self.config.connectors.iter().find(|c| c.channel == channel);
        match (channel, configured) {
            ("whatsapp", _) => "whatsapp is disabled on this relay (RELAY_WHATSAPP_ENABLED=false)".into(),
            ("telegram", None) => "telegram is not configured (RELAY_TELEGRAM_BOT_TOKEN is unset)".into(),
            (_, Some(_)) => format!("{channel} is disabled on this relay"),
            (_, None) => format!("unknown channel {channel}"),
        }
    }

    /// Whether a message key was seen (queued or done) in this run.
    pub(crate) fn seen(&self, key: &str) -> bool {
        self.seen.lock().map(|s| s.1.contains(key)).unwrap_or(false)
    }

    /// Remembers a message key; `false` when it was seen before.
    pub(crate) fn first_sight(&self, key: String) -> bool {
        let Ok(mut seen) = self.seen.lock() else { return true };
        if seen.1.contains(&key) {
            return false;
        }
        seen.1.insert(key.clone());
        seen.0.push_back(key);
        if seen.0.len() > SEEN_LIMIT
            && let Some(old) = seen.0.pop_front()
        {
            seen.1.remove(&old);
        }
        true
    }

    /// Starts every connector. Their events wait until [`Core::listen`], so messages left from
    /// a previous run (see [`Core::replay`]) join their batches before new ones.
    pub async fn start_connectors(self: &Arc<Self>) {
        let (tx, rx) = mpsc::channel::<SourcedEvent>(1024);
        if let Ok(mut slot) = self.events.lock() {
            *slot = Some(tx.clone());
        }
        if let Ok(mut slot) = self.pending_events.lock() {
            *slot = Some(rx);
        }
        for handle in &self.handles {
            let c = &handle.config;
            let state_dir = self.config.state_dir.join("connectors").join(&c.id);
            let _ = std::fs::create_dir_all(&state_dir);
            let _ = std::fs::create_dir_all(&self.config.inbox_dir);
            let mut params = InitializeParams::default();
            params.protocol = relay_connector::PROTOCOL_VERSION.into();
            params.relay = {
                let mut r = RelayInfo::default();
                r.version = VERSION.into();
                r
            };
            params.instance = c.id.clone();
            params.state_dir = state_dir.to_string_lossy().into_owned();
            params.inbox_dir = self.config.inbox_dir.to_string_lossy().into_owned();
            params.bot_name = self.config.bot_name.clone();
            params.settings = c.settings.clone();
            let ctx = ConnectorContext {
                params,
                events: EventSink::new(c.id.clone(), tx.clone()),
                state: self.store.connector_state(&c.id),
            };
            match handle.connector.start(ctx).await {
                Ok(result) => {
                    info!(
                        "connector {} ready: {} {} for {} (protocol {})",
                        c.id, result.connector.kind, result.connector.version, c.channel, result.protocol
                    );
                    if result.connector.platform != c.channel {
                        debug!(
                            "connector {} serves platform {} as channel {}",
                            c.id, result.connector.platform, c.channel
                        );
                    }
                    if handle.groups.mode != GroupMode::Off && result.capabilities.groups != Some(true) {
                        warn!(
                            "connector {} has groups = \"{}\" but {} does not support groups: group messages stay dropped",
                            c.id,
                            handle.groups.mode.as_str(),
                            result.connector.kind
                        );
                    }
                    if let Ok(mut s) = handle.state.write() {
                        s.info = Some(result.connector);
                        s.caps = result.capabilities;
                        s.started = true;
                    }
                    if c.kind == "telegram" {
                        self.look_up_telegram_contacts(handle);
                    }
                }
                Err(e) => {
                    error!("connector {} did not start: {e}", c.id);
                    if let Ok(mut s) = handle.state.write() {
                        s.status = Status::new(ConnectorState::Error, Some(e.message.clone()));
                    }
                }
            }
        }
    }

    /// Starts handling connector events (call after `start_connectors` and `replay`).
    pub fn listen(self: &Arc<Self>) {
        let Some(mut rx) = self.pending_events.lock().ok().and_then(|mut r| r.take()) else { return };
        let core = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    ev = rx.recv() => match ev {
                        Some(ev) => core.on_event(ev).await,
                        None => break,
                    },
                    // Connectors keep their event senders: without this the loop (and the hub
                    // it holds) would outlive a restart.
                    () = core.closed.notified() => break,
                }
            }
        });
    }

    async fn on_event(self: &Arc<Self>, ev: SourcedEvent) {
        let Some(handle) = self.by_id(&ev.instance) else { return };
        match ev.event {
            Event::Inbound { message, reply } => {
                let result = self.accept(&handle, message);
                let _ = reply.send(result);
            }
            Event::Stranger { stranger, reply } => {
                let core = self.clone();
                tokio::spawn(async move {
                    let result = core.stranger(&handle, stranger).await;
                    let _ = reply.send(Ok(result));
                });
            }
            Event::Answer { answer, reply } => {
                let result = self.answer(&handle, answer);
                let _ = reply.send(Ok(result));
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
                if let Ok(mut s) = handle.state.write() {
                    if status.state == ConnectorState::Connected {
                        s.pairing = None;
                    }
                    s.status = status;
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
                }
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

    /// An inbound message from a connector: checked, stored, then queued for its chat's batch.
    /// Runs on the event loop, so messages join their batches in arrival order.
    fn accept(
        self: &Arc<Self>,
        handle: &Arc<Handle>,
        message: Inbound,
    ) -> Result<InboundResult, ConnectorError> {
        let channel = handle.config.channel.clone();
        if handle.allowed.contains(&message.sender) {
            self.remember_contact(
                handle,
                &message.sender,
                message.sender_name.as_deref(),
                message.sender_username.as_deref(),
            );
        }
        if message.group.is_some() {
            if !self.group_message_allowed(handle, &message) {
                // Group chatter the bot does not take part in: nothing to forward, no error.
                return Ok(InboundResult::default());
            }
        } else if !handle.allowed.iter().any(|a| a == &message.sender) {
            // The connector already filters senders; check again so a connector bug cannot open
            // the relay up.
            self.audit.write("inbound-refused", json!({"channel": channel}));
            warn!("refused a {channel} message from a sender that is not allowed");
            return Err(ConnectorError::invalid("sender is not allowed"));
        }
        if let Ok(mut s) = handle.state.write() {
            s.last_inbound = Some(relay_core::time::now_ms());
        }
        let mut result = InboundResult::default();
        result.accepted = true;
        // A platform retry of a message this run already took: nothing to store again (storing
        // it would leave a row that a later start replays as a new message).
        if self.seen(&crate::forward::dedupe_key(&channel, &message)) {
            return Ok(result);
        }
        let fresh =
            self.store.buffer_add(&channel, &message).map_err(|e| ConnectorError::failed(e.to_string()))?;
        if fresh {
            self.start_processing(channel, message);
        }
        Ok(result)
    }

    /// Whether a group message goes to the bot: groups are on, the group is allowed, the sender
    /// may talk there and, with `mentions`, the bot was mentioned or replied to. Every group is
    /// remembered, so the owner can allow it from the panel.
    fn group_message_allowed(self: &Arc<Self>, handle: &Arc<Handle>, message: &Inbound) -> bool {
        let name = message.group.as_ref().and_then(|g| g.name.clone());
        self.remember_group(handle, &message.chat, name);
        let policy = &handle.groups;
        let ok = policy.mode != GroupMode::Off
            && policy.allowed.iter().any(|g| g == &message.chat)
            && (policy.anyone || handle.allowed.iter().any(|a| a == &message.sender))
            && (policy.mode == GroupMode::All || message.mentioned);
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
                    if handle.groups.allowed.contains(&g.id) {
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

    /// Counts an attempt and processes a buffered message (or gives up on it).
    pub(crate) fn start_processing(self: &Arc<Self>, channel: String, message: Inbound) {
        let awaiting_webhook = self.config.webhook.url.is_none() && self.config.orca_bot_id.is_some();
        let attempts = if awaiting_webhook {
            let _ = self.store.buffer_reset_attempts(&channel, &message);
            0
        } else {
            self.store.buffer_attempt(&channel, &message).unwrap_or(1)
        };
        if attempts > MAX_ATTEMPTS {
            let core = self.clone();
            tokio::spawn(async move { core.give_up(&channel, message).await });
            return;
        }
        let done = self.process(&channel, message);
        tokio::spawn(async move {
            if let Err(e) = done.await {
                warn!("forwarding failed: {e}");
            }
        });
    }

    /// A message that keeps failing (it crashed the relay before): dropped with a notice.
    async fn give_up(&self, channel: &str, message: Inbound) {
        let _ = self.store.buffer_done(channel, &message);
        error!("gave up on a {channel} message after {MAX_ATTEMPTS} attempts");
        self.audit.write(&format!("{channel}-gave-up"), json!({"attempts": MAX_ATTEMPTS}));
        let text = format!(
            "⚠️ {} could not process this message after {MAX_ATTEMPTS} attempts, so it was dropped. Please send it again.",
            self.config.bot_name
        );
        self.tell(channel, &message.chat, &text, Some(message.id.clone())).await;
    }

    /// Replays what a previous run left: buffered messages and the TypeScript relay's pending
    /// Telegram messages.
    pub fn replay(self: &Arc<Self>) {
        if let (Some(convert), Some(handle)) = (&self.legacy_telegram, self.by_channel("telegram")) {
            for (update_id, json) in self.store.legacy_telegram_pending().unwrap_or_default() {
                if let Some(message) = convert(&json, &handle.allowed) {
                    let _ = self.store.buffer_add("telegram", &message);
                }
                let _ = self.store.remove_legacy_telegram_pending(update_id);
            }
        }
        let left = self.store.buffered().unwrap_or_default();
        if !left.is_empty() {
            warn!("replaying {} buffered message(s)", left.len());
        }
        for b in left {
            if b.channel == crate::forward::TEST_BUFFER_CHANNEL {
                self.replay_test(b.message);
                continue;
            }
            if self.by_channel(&b.channel).is_none() {
                warn!("kept a buffered {} message: that channel is not configured", b.channel);
                continue;
            }
            self.start_processing(b.channel, b.message);
        }
    }

    /// Stop: flush every open batch (one short attempt each), then stop the connectors.
    pub async fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let open = self.debouncer.open_keys().await.len();
        if open > 0 {
            info!("shutdown: flushing {open} open batch(es)");
        }
        self.debouncer.flush_all().await;
        // Every connector, started or not: one whose first start failed may still be retrying.
        for h in &self.handles {
            if let Err(e) = h.connector.shutdown().await {
                warn!("connector {} did not stop cleanly: {e}", h.config.id);
            }
        }
        if let Ok(mut slot) = self.events.lock() {
            slot.take();
        }
        self.closed.notify_one();
    }

    /// Sends a short notice to the owner (best effort).
    pub(crate) async fn tell(&self, channel: &str, chat: &str, text: &str, reply_to: Option<String>) {
        let Some(handle) = self.by_channel(channel) else { return };
        let mut cmd = relay_connector::SendText::default();
        cmd.chat = chat.into();
        cmd.text = text.into();
        cmd.reply_to = reply_to.filter(|_| handle.caps().supports(relay_connector::Capability::Reply));
        if let Err(e) = handle.call(Command::SendText(cmd)).await {
            warn!("could not tell the owner: {e}");
        }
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
            if handle.groups.allowed.contains(&s.chat) {
                return result;
            }
        }
        if s.group.is_none() {
            // Telegram: `/start <code>`; WhatsApp: the code as the message.
            let code = s.start.as_deref().or(s.preview.as_deref()).map(str::trim);
            let code = code.map(|text| {
                if handle.config.channel == "whatsapp" {
                    text.strip_prefix(crate::requests::WHATSAPP_INVITE_PREFIX).unwrap_or(text)
                } else {
                    text
                }
            });
            if let Some(code) = code.filter(|c| (8..=64).contains(&c.len()) && !c.contains(' '))
                && self.redeem_invite(handle, code, &s.sender).await
            {
                self.remember_contact(handle, &s.sender, s.sender_name.as_deref(), s.username.as_deref());
                result.allowed = true;
                result.reply = Some(format!("Welcome! You can now write to {}.", self.config.bot_name));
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
    fn look_up_telegram_contacts(self: &Arc<Self>, handle: &Arc<Handle>) {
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
                    tokio::time::timeout(Duration::from_secs(5), handle.connector.private_chat_profile(id))
                        .await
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
        if let Err(err) = crate::manage::allow_invited_sender(&self.config, &handle.config.id, sender) {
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
            if !core.stopping() && !*core.stream_stop.borrow() {
                core.request_restart();
            }
        });
        true
    }

    /// After the grace time, leaves a group the owner has not allowed (if the connector can).
    fn arm_leave(self: &Arc<Self>, handle: &Arc<Handle>, chat: String, first_seen: i64) {
        let Some(grace) = auto_leave(&handle.config) else { return };
        let wait = (first_seen + grace.as_millis() as i64 - relay_core::time::now_ms()).max(0) as u64;
        let core = self.clone();
        let handle = handle.clone();
        tokio::spawn(async move {
            let until = tokio::time::Instant::now() + std::time::Duration::from_millis(wait);
            while tokio::time::Instant::now() < until {
                if core.stopping() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(wait.min(1000))).await;
            }
            loop {
                if core.stopping() || handle.groups.allowed.contains(&chat) {
                    return;
                }
                let pending = handle
                    .requests
                    .lock()
                    .map(|l| l.iter().any(|r| r.kind == "group" && r.id == chat && !r.left))
                    .unwrap_or(false);
                let state = handle.snapshot();
                if !pending || state.caps.leave_groups != Some(true) {
                    return;
                }
                if state.status.state == ConnectorState::Connected {
                    break;
                }
                // An overdue request can be restored while the connector is still reconnecting.
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            }
            let _edit = core.edit_lock.lock().await;
            if core.stopping() || core.restart_requested() || *core.stream_stop.borrow() {
                return;
            }
            match handle.call(Command::LeaveGroup(relay_connector::LeaveGroup::new(chat.clone()))).await {
                Ok(_) => {
                    info!("connector {}: left a group the owner has not allowed", handle.config.id);
                    if let Ok(mut l) = handle.requests.lock()
                        && let Some(r) = l.iter_mut().find(|r| r.kind == "group" && r.id == chat)
                    {
                        r.left = true;
                    }
                    core.save_requests(&handle);
                    core.audit.write("relay-group-left", json!({"connector": handle.config.id}));
                    core.publish(json!({"type": "request", "connector": handle.config.id, "kind": "group"}));
                }
                Err(e) => warn!("connector {}: could not leave a group: {e}", handle.config.id),
            }
        });
    }

    /// Arms auto-leave again for groups still waiting (a restart dropped their timers).
    pub fn rearm_leaves(self: &Arc<Self>) {
        for handle in &self.handles {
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
                if !handle.groups.allowed.iter().any(|g| g == &chat) {
                    self.arm_leave(handle, chat, first);
                }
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
