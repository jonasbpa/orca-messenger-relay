//! One bot's part of the relay: everything that happens to a message once the hub (`core.rs`)
//! accepted it for this bot. Its database (waiting messages, history, questions, polls), its
//! files, its webhook with retries and outbox, its transcription and its notices are its own;
//! the connections it talks through belong to the hub.

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use relay_connector::{Command, Inbound};
use relay_core::debounce::{BatchTiming, DebounceOptions, Debouncer};
use relay_store::Store;
use serde_json::json;
use tracing::{error, info, warn};

use crate::audit::Audit;
use crate::config::BotConfig;
use crate::core::{Core, Handle};
use crate::forward::Item;
use crate::transcriber::Transcriber;

/// Longest a message may wait for its media (download, transcription) before it goes without.
pub const PENDING_TIMEOUT: Duration = Duration::from_secs(7 * 60);
/// The same bound while stopping: a closing console leaves only a few seconds.
pub const SHUTDOWN_PENDING_TIMEOUT: Duration = Duration::from_secs(3);
/// Message ids already forwarded, so a redelivery is not sent twice.
const SEEN_LIMIT: usize = 1_000;
/// Attempts (counting ones a crash cut short) before a message is given up on.
pub const MAX_ATTEMPTS: i64 = 3;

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

pub struct Bot {
    pub config: BotConfig,
    pub store: Store,
    pub audit: Audit,
    pub transcriber: Transcriber,
    pub http: reqwest::Client,
    pub(crate) debouncer: Debouncer<Item>,
    seen: Mutex<(VecDeque<String>, HashSet<String>)>,
    stopping: AtomicBool,
    /// Taken out of the relay: nothing is sent any more, not even what waits.
    discarded: AtomicBool,
    pub(crate) last_webhook: Mutex<Option<(i64, crate::forward::Delivery)>>,
    /// Batches waiting for the Orca plugin while the bot has no webhook (see `outbox.rs`).
    pub outbox: crate::outbox::Outbox,
    pub(crate) uploads_dir: PathBuf,
    /// This installation's random id (kept in the database): webhook ids are scoped by it, so
    /// two relays never send the same id for different messages.
    pub(crate) installation: String,
    /// Wakes the batches held for rejected credentials once the webhook accepts a call.
    pub(crate) webhook_accepted: tokio::sync::Notify,
    /// The hub, which owns the connections (set once it exists).
    hub: OnceLock<Weak<Core>>,
    /// Other bots run in the same relay: events name the bot.
    pub(crate) shared: bool,
    /// The owner turned this bot on after repeated crashes: see [`Bot::go_carefully`].
    careful: AtomicBool,
    /// Held by the message whose files are worked on, while careful.
    turn: Arc<tokio::sync::Mutex<()>>,
    events_out: tokio::sync::broadcast::Sender<serde_json::Value>,
}

impl Bot {
    pub(crate) fn new(
        config: BotConfig,
        store: Store,
        audit: Audit,
        events_out: tokio::sync::broadcast::Sender<serde_json::Value>,
        queue: Option<Arc<tokio::sync::Semaphore>>,
    ) -> anyhow::Result<Arc<Self>> {
        let shared = queue.is_some();
        let transcriber =
            Transcriber::new(config.transcription.clone(), config.inbox_dir.clone()).taking_turns(queue);
        // The webhook client follows no redirect: a signed call (or its bearer token) must not
        // reach another address, and a 301/302 would turn the POST into a GET.
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let uploads_dir = config.state_dir.join("uploads");
        let installation = installation_id(&store)?;
        let options = DebounceOptions {
            quiet: Duration::from_millis(config.debounce.quiet_ms),
            max_wait: Duration::from_millis(config.debounce.max_wait_ms),
            pending_timeout: PENDING_TIMEOUT,
            shutdown_pending_timeout: SHUTDOWN_PENDING_TIMEOUT,
        };
        Ok(Arc::new_cyclic(|weak: &Weak<Bot>| {
            let weak = weak.clone();
            let debouncer = Debouncer::new(
                options,
                Arc::new(move |_key, items| {
                    let weak = weak.clone();
                    Box::pin(async move {
                        match weak.upgrade() {
                            Some(bot) => bot.deliver(items).await,
                            None => Err("relay stopped".into()),
                        }
                    })
                }),
            );
            Bot {
                config,
                store,
                audit,
                transcriber,
                http,
                debouncer,
                seen: Mutex::default(),
                stopping: AtomicBool::new(false),
                discarded: AtomicBool::new(false),
                last_webhook: Mutex::default(),
                outbox: crate::outbox::Outbox::default(),
                uploads_dir,
                installation,
                webhook_accepted: tokio::sync::Notify::new(),
                hub: OnceLock::new(),
                shared,
                careful: AtomicBool::new(false),
                turn: Arc::default(),
                events_out,
            }
        }))
    }

    /// Tells the `GET /v1/events` listeners (none listening is fine).
    pub(crate) fn publish(&self, mut event: serde_json::Value) {
        if self.shared {
            event["bot"] = json!(self.config.id);
        }
        let _ = self.events_out.send(event);
    }

    pub(crate) fn attach(&self, hub: &Arc<Core>) {
        let _ = self.hub.set(Arc::downgrade(hub));
    }

    pub(crate) fn hub(&self) -> Option<Arc<Core>> {
        self.hub.get()?.upgrade()
    }

    /// The connection this bot reaches under a channel name.
    pub(crate) fn connection(&self, channel: &str) -> Option<Arc<Handle>> {
        self.hub()?.connection_of(&self.config, channel)
    }

    /// The connection and chat this bot may write to under a channel name.
    pub(crate) fn reach(&self, channel: &str, chat: &str) -> Option<(Arc<Handle>, String)> {
        let handle = self.connection(channel)?;
        let chat = handle.may_write(&self.config.id, chat)?;
        Some((handle, chat))
    }

    /// Whether this bot's part ends (with the relay, or to start again with other settings).
    pub fn stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    /// From now on nothing is retried or waited for: what is not delivered stays buffered.
    pub(crate) fn begin_stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
    }

    /// The bot leaves the relay: what waits is dropped, and nobody is told anything in its name.
    pub(crate) fn discard(&self) {
        self.discarded.store(true, Ordering::SeqCst);
        self.begin_stop();
    }

    pub(crate) fn discarded(&self) -> bool {
        self.discarded.load(Ordering::SeqCst)
    }

    /// Flushes every open batch (one short attempt each).
    pub(crate) async fn flush(&self) {
        let open = self.debouncer.open_keys().await.len();
        if open > 0 {
            info!("shutdown: flushing {open} open batch(es)");
        }
        self.debouncer.flush_all().await;
    }

    pub fn answer_timing(&self) -> BatchTiming {
        BatchTiming {
            quiet: Duration::from_millis(self.config.debounce.answer_quiet_ms),
            max_wait: Duration::from_millis(self.config.debounce.answer_max_wait_ms),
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

    /// Whether this run already took a message (the platform delivers one again now and then).
    pub(crate) fn took(&self, channel: &str, message: &Inbound) -> bool {
        self.seen(&crate::forward::dedupe_key(channel, message))
    }

    /// Goes on from the part this one replaces: what that one is done with is not taken again.
    pub(crate) fn continue_from(&self, before: &Bot) {
        let open: HashSet<String> = self
            .store
            .buffered()
            .unwrap_or_default()
            .iter()
            .map(|b| crate::forward::dedupe_key(&b.channel, &b.message))
            .collect();
        let done: Vec<String> = before
            .seen
            .lock()
            .map(|s| s.0.iter().filter(|k| !open.contains(*k)).cloned().collect())
            .unwrap_or_default();
        for key in done {
            self.first_sight(key);
        }
    }

    /// Moves a file a connection saved into this bot's inbox and returns where it is now. A
    /// path outside the connection's folder stays as it is (and is no attachment, like any
    /// path outside the inbox).
    pub(crate) fn adopt_file(&self, from: &Path, path: &str) -> String {
        let file = Path::new(path);
        let Some(name) = file.file_name().filter(|_| relay_core::mime::inside(from, file)) else {
            return path.into();
        };
        let inbox = &self.config.inbox_dir;
        let _ = std::fs::create_dir_all(inbox);
        let name = Path::new(name);
        let stem = name.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let extension = name.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
        let target = std::iter::once(inbox.join(name))
            .chain((2..).map(|n| inbox.join(format!("{stem}-{n}{extension}"))))
            .find(|p| !p.exists())
            .unwrap_or_else(|| inbox.join(name));
        // The two folders may be on different drives.
        let moved = std::fs::rename(file, &target).is_ok()
            || (std::fs::copy(file, &target).is_ok() && {
                let _ = std::fs::remove_file(file);
                true
            });
        if !moved {
            warn!("a received file could not be moved to the bot's inbox");
            return path.into();
        }
        target.to_string_lossy().into_owned()
    }

    /// Takes a message the hub accepted for this bot: stored first, then queued for its chat's
    /// batch. A platform retry of one this run already took is not stored again (that would
    /// leave a row which a later start replays as a new message).
    pub(crate) fn take(self: &Arc<Self>, channel: String, message: Inbound) -> relay_store::Result<()> {
        if self.seen(&crate::forward::dedupe_key(&channel, &message)) {
            return Ok(());
        }
        if self.store.buffer_add(&channel, &message)? {
            self.start_processing(channel, message);
        }
        Ok(())
    }

    /// After repeated crashes: waiting messages are worked on one after the other, each counted
    /// only while it is worked on, so the one that breaks the relay is the one given up on.
    pub(crate) fn go_carefully(&self) {
        self.careful.store(true, Ordering::SeqCst);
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
            let bot = self.clone();
            tokio::spawn(async move { bot.give_up(&channel, message).await });
            return;
        }
        self.forward(&channel, message, None);
    }

    fn forward(self: &Arc<Self>, channel: &str, message: Inbound, turn: Option<Arc<tokio::sync::Mutex<()>>>) {
        let done = self.process(channel, message, turn);
        tokio::spawn(async move {
            if let Err(e) = done.await {
                warn!("forwarding failed: {e}");
            }
        });
    }

    /// A message that keeps failing (it crashed the relay before): dropped with a notice.
    async fn give_up(&self, channel: &str, message: Inbound) {
        if self.shared && !self.first_sight(crate::forward::dedupe_key(channel, &message)) {
            return;
        }
        error!("gave up on a {channel} message after {MAX_ATTEMPTS} attempts");
        self.audit.write(&format!("{channel}-gave-up"), json!({"attempts": MAX_ATTEMPTS}));
        if !self.shared {
            let _ = self.store.buffer_done(channel, &message);
        }
        let text = format!(
            "⚠️ {} could not process this message after {MAX_ATTEMPTS} attempts, so it was dropped. Please send it again.",
            self.config.name
        );
        // With several bots its connection may still be off or starting: the message is kept
        // until the chat was told.
        while let Err(e) = self.try_tell(channel, &message.chat, &text, Some(message.id.clone())).await {
            if !self.shared || e.kind != relay_connector::ErrorKind::NotConnected {
                warn!("could not tell the owner: {e}");
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
            if self.stopping() {
                return;
            }
        }
        if self.shared {
            let _ = self.store.buffer_done(channel, &message);
        }
    }

    /// Replays the messages a previous run left in the buffer.
    pub(crate) fn replay(self: &Arc<Self>) {
        if self.shared {
            self.recount();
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
            if self.seen(&crate::forward::dedupe_key(&b.channel, &b.message)) {
                continue;
            }
            // With several bots a chat can move on: what this bot received stays its own.
            if !self.shared && self.connection(&b.channel).is_none() {
                warn!("kept a buffered {} message: that channel is not configured", b.channel);
                continue;
            }
            self.start_again(b);
        }
    }

    /// The attempts made before the relay held its parts say nothing: every message that waited
    /// through the crashes has them. They start anew when the owner turns the bot on, once until
    /// the relay starts normally again; otherwise the message that breaks it would never be
    /// given up on.
    fn recount(&self) {
        const KEY: &str = "relay:recounted";
        let done = self.store.get_kv(KEY).ok().flatten().is_some_and(|v| !v.is_empty());
        let careful = self.careful.load(Ordering::SeqCst);
        if careful && !done {
            for b in self.store.buffered().unwrap_or_default() {
                let _ = self.store.buffer_reset_attempts(&b.channel, &b.message);
            }
        }
        if careful != done {
            let _ = self.store.set_kv(KEY, if careful { "1" } else { "" });
        }
    }

    /// Takes up a message a previous run left.
    fn start_again(self: &Arc<Self>, b: relay_store::Buffered) {
        if !self.careful.load(Ordering::SeqCst) {
            return self.start_processing(b.channel, b.message);
        }
        let to_fetch = |m: &Inbound| {
            m.media.as_ref().is_some_and(|m| m.reference.is_some() && m.path.is_none() && m.error.is_none())
        };
        if to_fetch(&b.message)
            && let Some(hub) = self.hub()
            && let Some(handle) = hub.connection_of(&self.config, &b.channel)
            && hub.held.has(crate::recovery::Kind::Connection, &handle.config.id)
        {
            info!("a {} message waits for its connection, which has its file", b.channel);
            return;
        }
        if b.attempts >= MAX_ATTEMPTS {
            let bot = self.clone();
            tokio::spawn(async move { bot.give_up(&b.channel, b.message).await });
            return;
        }
        self.forward(&b.channel, b.message, Some(self.turn.clone()));
    }

    /// Messages kept for a channel nothing served until now.
    pub(crate) fn replay_channel(self: &Arc<Self>, channel: &str) {
        for b in self.store.buffered().unwrap_or_default() {
            if b.channel == channel && !self.seen(&crate::forward::dedupe_key(channel, &b.message)) {
                self.start_again(b);
            }
        }
    }

    /// Sends a short notice to the owner (best effort).
    pub(crate) async fn tell(&self, channel: &str, chat: &str, text: &str, reply_to: Option<String>) {
        if self.discarded() {
            return;
        }
        if let Err(e) = self.try_tell(channel, chat, text, reply_to).await {
            warn!("could not tell the owner: {e}");
        }
    }

    async fn try_tell(
        &self,
        channel: &str,
        chat: &str,
        text: &str,
        reply_to: Option<String>,
    ) -> Result<(), relay_connector::ConnectorError> {
        let Some((handle, chat)) = self.reach(channel, chat) else { return Ok(()) };
        let mut cmd = relay_connector::SendText::default();
        cmd.chat = chat;
        cmd.text = text.into();
        cmd.reply_to = reply_to.filter(|_| handle.caps().supports(relay_connector::Capability::Reply));
        handle.call(Command::SendText(cmd)).await.map(|_| ())
    }
}
