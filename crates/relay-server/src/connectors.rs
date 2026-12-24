//! Which connectors run. An edit of `relay.toml` changes only the connectors it touches: the
//! others keep their connection, and a change the relay applies by itself (such as leaving
//! groups after a while) restarts none.
//!
//! What is configured is a [`Handle`], replaced on every edit; what runs is in the connector's
//! [`Slot`], kept by id. Each handle names a *generation*: [`Core::converge`] makes the slot run
//! the generation its handle wants, one change at a time. Commands wait on the slot while it
//! changes, so a message sent during an edit goes out through the new connector.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use relay_connector::{
    Connector, ConnectorContext, ConnectorState, EventSink, InitializeParams, Problem, RelayInfo, Status,
};
use relay_store::Store;
use tokio::sync::{RwLock as AsyncRwLock, watch};
use tracing::{debug, error, info, warn};

use crate::config::{self, ConnectorConfig, GroupMode};
use crate::core::{
    ConnectorFactory, Contact, Core, Handle, HandleState, SeenGroup, VERSION, auto_leave, contacts_key,
    invites_key, requests_key, seen_groups_key,
};
use crate::custom::Launch;
use crate::manage::EditError;
use crate::recovery::{HELD, Kind};

/// How long an edit waits for the sends in progress before it stops the connector anyway.
const IN_FLIGHT: Duration = Duration::from_secs(30);
/// How long commands wait for a replaced connector to be connected again.
const RECONNECT: Duration = Duration::from_secs(15);
/// The problem of a connector linked to an account another one already serves.
pub(crate) const SAME_ACCOUNT: &str = "sameAccount";

pub(crate) struct Running {
    pub connector: Arc<dyn Connector>,
    generation: u64,
    state: Arc<RwLock<HandleState>>,
}

pub struct Slot {
    pub(crate) running: AsyncRwLock<Option<Running>>,
    /// The generation that should run (0: none). A start that is no longer wanted ends early.
    wanted: watch::Sender<u64>,
    /// The last generation that was started, or failed to: commands of a newer one wait.
    settled: watch::Sender<u64>,
}

impl Default for Slot {
    fn default() -> Self {
        Self { running: AsyncRwLock::new(None), wanted: watch::channel(0).0, settled: watch::channel(0).0 }
    }
}

impl Slot {
    /// Waits until `generation` had its start, so a command right after an edit is not answered
    /// by the connector the edit replaces, or by none.
    pub(crate) async fn reached(&self, generation: u64) {
        let mut settled = self.settled.subscribe();
        let _ = tokio::time::timeout(IN_FLIGHT + RECONNECT, settled.wait_for(|g| *g >= generation)).await;
    }

    fn settle(&self, generation: u64) {
        self.settled.send_modify(|g| *g = (*g).max(generation));
    }
}

/// The slots of this run, by connector id. One stays when its connector is removed, so adding it
/// again waits for the old one to be gone.
#[derive(Default)]
pub(crate) struct Slots {
    slots: Mutex<HashMap<String, Arc<Slot>>>,
    generation: AtomicU64,
}

impl Slots {
    pub(crate) fn slot(&self, id: &str) -> Arc<Slot> {
        match self.slots.lock() {
            Ok(mut s) => s.entry(id.to_string()).or_default().clone(),
            Err(_) => Arc::default(),
        }
    }

    fn all(&self) -> Vec<Arc<Slot>> {
        self.slots.lock().map(|s| s.values().cloned().collect()).unwrap_or_default()
    }

    fn next(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }
}

/// What a configured external connector runs.
pub(crate) fn launch_of(c: &ConnectorConfig) -> Launch {
    let dir = c
        .folder
        .clone()
        .or_else(|| c.command.first().and_then(|p| Path::new(p).parent().map(Path::to_path_buf)));
    Launch {
        command: c.command.clone(),
        dir: dir.unwrap_or_default(),
        folder: c.folder.clone(),
        approved: c.approved.clone(),
    }
}

pub(crate) fn create(
    factory: &ConnectorFactory,
    base_dir: &Path,
    c: &ConnectorConfig,
) -> anyhow::Result<Arc<dyn Connector>> {
    if c.kind == "external" {
        return Ok(Arc::new(match c.approved {
            Some(_) => crate::stdio::StdioConnector::approved(&c.id, launch_of(c)),
            None => crate::stdio::StdioConnector::new(&c.id, c.command.clone(), base_dir.to_path_buf()),
        }));
    }
    factory(c).ok_or_else(|| {
        anyhow::anyhow!("connector {} has kind {}, which this build does not include", c.id, c.kind)
    })
}

/// Whether two configurations run the same connector: only settings the relay applies by itself
/// differ.
fn same_connector(a: &ConnectorConfig, b: &ConnectorConfig) -> bool {
    let rest = |c: &ConnectorConfig| {
        let mut c = c.clone();
        if let Some(s) = c.settings.as_object_mut() {
            s.remove("autoLeave");
            s.remove("autoLeaveMinutes");
        }
        c.secrets.clear();
        c.name = None;
        // Who answers where is the hub's business; what the connector is told is in `settings`.
        c.route = None;
        c
    };
    rest(a) == rest(b)
}

/// The handle of an enabled connector. What the relay remembers (requests, invites, names) comes
/// from the handle it replaces, or from the database.
pub(crate) fn build_handle(
    store: &Store,
    c: &ConnectorConfig,
    slots: &Slots,
    previous: Option<&Handle>,
) -> anyhow::Result<Arc<Handle>> {
    fn load<T: serde::de::DeserializeOwned + Default>(store: &Store, key: &str) -> Arc<Mutex<T>> {
        let v = store.get_kv(key).ok().flatten().and_then(|v| serde_json::from_str(&v).ok());
        Arc::new(Mutex::new(v.unwrap_or_default()))
    }
    let (seen_groups, requests, invites, contacts) = match previous {
        Some(h) => (h.seen_groups.clone(), h.requests.clone(), h.invites.clone(), h.contacts.clone()),
        None => (
            load(store, &seen_groups_key(&c.id)),
            load(store, &requests_key(&c.id)),
            load(store, &invites_key(&c.id)),
            load(store, &contacts_key(&c.id)),
        ),
    };
    let (allowed, groups) = (c.allowed(), c.groups());
    if let (Ok(mut seen), Ok(mut requests), Ok(mut contacts)) =
        (seen_groups.lock(), requests.lock(), contacts.lock())
    {
        let before = (seen.clone(), contacts.clone(), requests.len());
        // Carry names over before removing requests the owner has allowed.
        contacts.retain(|id, _| allowed.contains(id));
        for request in requests.iter() {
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
        requests.retain(|r| match r.kind.as_str() {
            "person" => !allowed.contains(&r.id),
            _ => {
                !groups.allowed.contains(&r.id) && !c.route.as_ref().is_some_and(|x| x.group(&r.id).is_some())
            }
        });
        if before.0 != *seen {
            store.set_kv(&seen_groups_key(&c.id), &serde_json::to_string(&*seen)?)?;
        }
        if before.1 != *contacts {
            store.set_kv(&contacts_key(&c.id), &serde_json::to_string(&*contacts)?)?;
        }
        if before.2 != requests.len() {
            store.set_kv(&requests_key(&c.id), &serde_json::to_string(&*requests)?)?;
        }
    }
    let kept = previous.filter(|h| same_connector(&h.config, c));
    let state = kept.map(|h| h.state.clone()).unwrap_or_else(|| {
        // Until the new one says so itself, it can do what the old one could: a send that comes
        // meanwhile is checked against that and then waits.
        let old = previous.map(|h| h.snapshot()).unwrap_or_default();
        let state = HandleState {
            last_inbound: old.last_inbound,
            info: old.info,
            caps: old.caps,
            started: old.started,
            ..HandleState::default()
        };
        Arc::new(RwLock::new(state))
    });
    Ok(Arc::new(Handle {
        allowed,
        groups,
        config: c.clone(),
        slot: slots.slot(&c.id),
        generation: kept.map_or_else(|| slots.next(), |h| h.generation),
        state,
        seen_groups,
        requests,
        invites,
        contacts,
    }))
}

pub(crate) fn account_key(id: &str) -> String {
    format!("relay:account:{id}")
}

/// An account as two connectors for the same platform may both write it.
pub(crate) fn account_id(platform: &str, account: &str) -> String {
    let a = account.trim().trim_start_matches(['@', '+']).to_lowercase();
    let a = a.split(['@', ':']).next().unwrap_or_default();
    format!("{platform}:{a}")
}

impl Core {
    /// Applies `relay.toml` as it is on disk now. The caller holds the edit lock.
    pub(crate) fn reload_connectors(self: &Arc<Self>) -> Result<(), EditError> {
        let conflict = |m: &str| EditError::Conflict(m.into());
        let file = self.config.file.as_deref().ok_or_else(|| conflict("this relay has no relay.toml"))?;
        let text = std::fs::read_to_string(file).map_err(|_| conflict("relay.toml could not be read"))?;
        let next = config::parse(&text, file, &self.config.managed_env.0, &self.config.base_dir)
            .map_err(|_| conflict("the edited relay.toml could not be loaded"))?;
        if let Some(central) = &next.central {
            if let Ok(mut problems) = self.problems.write() {
                problems.clone_from(&central.problems);
            }
            self.reconcile_bots(central)
                .map_err(|e| EditError::Conflict(format!("the edited bots could not start: {e}")))?;
        }
        self.reconcile(next.connectors);
        if self.trial.over() {
            self.take_kept();
        }
        Ok(())
    }

    /// Makes `next` the configured connectors: starts, replaces and stops what differs.
    fn reconcile(self: &Arc<Self>, next: Vec<ConnectorConfig>) {
        let old = self.handles();
        let served: HashSet<String> = old.iter().map(|h| h.config.channel.clone()).collect();
        let mut handles = Vec::new();
        let mut changed = Vec::new();
        let mut rearm = Vec::new();
        let others_changed = next != self.connectors();
        for c in next.iter().filter(|c| c.enabled) {
            let previous = old.iter().find(|h| h.config.id == c.id);
            // One stopped for its account tries again: the other may be gone.
            let retry = others_changed
                && previous.is_some_and(|h| h.snapshot().problem.is_some_and(|p| p.code == SAME_ACCOUNT));
            if let Some(h) = previous.filter(|h| h.config == *c && !retry) {
                handles.push(h.clone());
                continue;
            }
            match build_handle(&self.store, c, &self.slots, previous.map(|h| h.as_ref())) {
                Ok(mut h) => {
                    if retry && let Some(h) = Arc::get_mut(&mut h) {
                        h.generation = self.slots.next();
                        h.state = Arc::default();
                    }
                    if previous.is_none_or(|p| p.generation != h.generation) {
                        changed.push(c.id.clone());
                    }
                    let left = |c: &ConnectorConfig| auto_leave(c).is_some();
                    if left(c) && !previous.is_some_and(|p| left(&p.config)) {
                        rearm.push(h.clone());
                    }
                    handles.push(h);
                }
                Err(e) => {
                    error!("connector {}: {e}", c.id);
                    if let Some(h) = previous {
                        handles.push(h.clone());
                    }
                }
            }
        }
        let gone: Vec<Arc<Handle>> =
            old.iter().filter(|h| !handles.iter().any(|n| n.config.id == h.config.id)).cloned().collect();
        for h in &gone {
            let _ = self.store.set_kv(&account_key(&h.config.id), "");
            changed.push(h.config.id.clone());
        }
        let fresh: HashSet<String> =
            handles.iter().map(|h| h.config.channel.clone()).filter(|c| !served.contains(c)).collect();
        if let Ok(mut list) = self.connectors.write() {
            *list = next;
        }
        if let Ok(mut list) = self.handles.write() {
            *list = handles.clone();
        }
        for h in &rearm {
            self.rearm(h);
        }
        for id in changed {
            let handle = handles.iter().find(|h| h.config.id == id).cloned();
            let slot = self.slots.slot(&id);
            slot.wanted.send_replace(handle.as_ref().map_or(0, |h| h.generation));
            let channel = handle.as_ref().map(|h| h.config.channel.clone()).filter(|c| fresh.contains(c));
            if let Some(h) = &handle {
                self.publish_connector(h);
            }
            let core = self.clone();
            tokio::spawn(async move {
                core.converge(&id).await;
                if let (Some(channel), false) = (channel, core.central()) {
                    for bot in core.bots.running() {
                        bot.replay_channel(&channel);
                    }
                }
            });
        }
        self.publish(serde_json::json!({"type": "connectors"}));
    }

    /// Makes the slot run what its handle wants (nothing, when the connector is gone).
    pub(crate) async fn converge(self: &Arc<Self>, id: &str) {
        let slot = self.slots.slot(id);
        let mut running = take(&slot).await;
        if self.stopping() {
            slot.settle(u64::MAX);
            return;
        }
        // Read once the slot is ours: of several edits only the last one counts.
        let handle = self.by_id(id);
        if handle.as_ref().map(|h| h.generation) == running.as_ref().map(|r| r.generation) {
            return;
        }
        let was_connected = match running.take() {
            Some(old) => {
                let connected = old.state.read().is_ok_and(|s| s.status.state == ConnectorState::Connected);
                stop(id, &old).await;
                connected
            }
            None => false,
        };
        let Some(handle) = handle else {
            self.events.remove(id);
            return;
        };
        // The slot stays locked until this ends, so a command let through now still waits for it.
        slot.settle(handle.generation);
        let mut wanted = slot.wanted.subscribe();
        slot.wanted.send_if_modified(|w| {
            let first = *w == 0;
            if first {
                *w = handle.generation;
            }
            first
        });
        let generation = handle.generation;
        let mut stream_stop = self.stream_stop.subscribe();
        let superseded = async {
            tokio::select! {
                _ = wanted.wait_for(|w| *w != generation) => {}
                _ = stream_stop.wait_for(|s| *s) => {}
            }
        };
        tokio::pin!(superseded);
        if self.held.has(Kind::Connection, id) {
            self.failed(&handle, HELD);
            return;
        }
        let connector = match create(&self.factory, &self.config.base_dir, &handle.config) {
            Ok(c) => c,
            Err(e) => {
                error!("{e}");
                self.failed(&handle, &e.to_string());
                return;
            }
        };
        let started = Running { connector: connector.clone(), generation, state: handle.state.clone() };
        tokio::select! {
            // Dropping a start ends the process it was starting.
            _ = &mut superseded => {
                stop(id, &started).await;
                return;
            }
            () = self.start(&handle, connector) => {}
        }
        *running = Some(started);
        if was_connected {
            let settled = async {
                while matches!(
                    handle.snapshot().status.state,
                    ConnectorState::Starting | ConnectorState::Disconnected
                ) {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            };
            tokio::select! {
                _ = tokio::time::timeout(RECONNECT, settled) => {}
                _ = &mut superseded => {}
            }
        }
    }

    /// Turns on a connection held after repeated crashes; `false` when it was not held.
    pub(crate) async fn release(self: &Arc<Self>, id: &str) -> bool {
        if !self.held.release(Kind::Connection, id) {
            return false;
        }
        self.converge(id).await;
        if let Some(h) = self.by_id(id) {
            self.publish_connector(&h);
            // Messages whose files come from this connection waited for it.
            for bot in self.bots.running().iter().filter(|b| h.serves(&b.config.id)) {
                bot.replay_channel(&h.name_for(&bot.config));
            }
        }
        true
    }

    fn failed(&self, handle: &Handle, message: &str) {
        if let Ok(mut s) = handle.state.write() {
            s.status = Status::new(ConnectorState::Error, Some(message.into()));
            s.started = false;
        }
        self.publish_connector(handle);
    }

    async fn start(self: &Arc<Self>, handle: &Arc<Handle>, connector: Arc<dyn Connector>) {
        let c = &handle.config;
        let Some(tx) = self.events.sender(self, &c.id) else { return };
        let state_dir = self.config.state_dir.join("connectors").join(&c.id);
        let _ = std::fs::create_dir_all(&state_dir);
        let inbox_dir = self.media_dir(&c.id);
        let _ = std::fs::create_dir_all(&inbox_dir);
        let mut params = InitializeParams::default();
        params.protocol = relay_connector::PROTOCOL_VERSION.into();
        params.relay = {
            let mut r = RelayInfo::default();
            r.version = VERSION.into();
            r
        };
        params.instance = c.id.clone();
        params.state_dir = state_dir.to_string_lossy().into_owned();
        params.inbox_dir = inbox_dir.to_string_lossy().into_owned();
        params.bot_name = self.name_on(c);
        params.settings = c.settings.clone();
        let ctx = ConnectorContext {
            params,
            events: EventSink::new(source(&c.id, handle.generation), tx),
            state: self.store.connector_state(&c.id),
        };
        match connector.start(ctx).await {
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
                self.publish_connector(handle);
                if c.kind == "telegram" {
                    self.look_up_telegram_contacts(handle);
                }
            }
            Err(e) => {
                error!("connector {} did not start: {e}", c.id);
                self.failed(handle, &e.message);
            }
        }
    }

    /// Stops every connector, one that is still starting included.
    pub(crate) async fn stop_connectors(&self) {
        self.stream_stop.send_replace(true);
        for slot in self.slots.all() {
            slot.wanted.send_replace(0);
            slot.settle(u64::MAX);
            if let Some(r) = take(&slot).await.take() {
                stop("", &r).await;
            }
        }
    }

    /// Two connectors on one account would both answer the same message: the later one in
    /// `relay.toml` stops and says why. Called when `handle` connects.
    pub(crate) fn one_link_per_account(self: &Arc<Self>, handle: &Arc<Handle>) {
        let identity = |h: &Handle| {
            let s = h.snapshot();
            if matches!(s.status.state, ConnectorState::LoggedOut | ConnectorState::Error) {
                return None;
            }
            match (s.info.as_ref(), s.account().filter(|a| !a.trim().is_empty())) {
                (Some(info), Some(a)) => Some(account_id(&info.platform, a)),
                // Not connected yet in this run: the account it had last time.
                _ => self.store.get_kv(&account_key(&h.config.id)).ok().flatten().filter(|v| !v.is_empty()),
            }
        };
        let Some(mine) = identity(handle) else { return };
        let _ = self.store.set_kv(&account_key(&handle.config.id), &mine);
        let same: Vec<Arc<Handle>> = self
            .handles()
            .into_iter()
            .filter(|h| h.config.id == handle.config.id || identity(h).as_deref() == Some(&mine))
            .collect();
        let Some((first, later)) = same.split_first() else { return };
        for h in later {
            warn!("connector {}: linked to the same account as {}; stopped", h.config.id, first.config.id);
            if let Ok(mut s) = h.state.write() {
                let other = first.config.name.as_deref().unwrap_or(&first.config.id);
                let message = format!(
                    "This is the same account as {other}. Only one can use it, or both would answer. Remove one of them, or link another account."
                );
                s.status = Status::new(ConnectorState::Error, Some(message.clone()));
                s.pairing = None;
                s.problem = Some(Problem::new(SAME_ACCOUNT, message));
            }
            self.publish_connector(h);
            let (slot, generation, id) = (h.slot.clone(), h.generation, h.config.id.clone());
            tokio::spawn(async move {
                let mut running = take(&slot).await;
                if running.as_ref().is_some_and(|r| r.generation == generation)
                    && let Some(r) = running.take()
                {
                    stop(&id, &r).await;
                }
            });
        }
    }

    /// Forgets the account of a connector that was logged out.
    pub(crate) fn account_gone(&self, id: &str) {
        let _ = self.store.set_kv(&account_key(id), "");
    }
}

/// How events name the running connector they come from.
fn source(id: &str, generation: u64) -> String {
    format!("{id}#{generation}")
}

/// The connector id and generation of an event's source.
pub(crate) fn parse_source(source: &str) -> (&str, u64) {
    match source.rsplit_once('#') {
        Some((id, g)) => (id, g.parse().unwrap_or(0)),
        None => (source, 0),
    }
}

/// The slot, once no command uses its connector. Commands that take too long lose it.
async fn take(slot: &Slot) -> tokio::sync::RwLockWriteGuard<'_, Option<Running>> {
    if let Ok(guard) = tokio::time::timeout(IN_FLIGHT, slot.running.write()).await {
        return guard;
    }
    let busy = slot.running.read().await.as_ref().map(|r| r.connector.clone());
    if let Some(c) = busy {
        let _ = c.shutdown().await;
    }
    slot.running.write().await
}

async fn stop(id: &str, running: &Running) {
    if let Err(e) = running.connector.shutdown().await {
        warn!("connector {id} did not stop cleanly: {e}");
    }
}

impl Handle {
    /// The name and username of a private chat, when the connector can look them up.
    pub(crate) async fn profile(&self, id: &str) -> Option<(Option<String>, Option<String>)> {
        let connector = self.slot.running.read().await.as_ref()?.connector.clone();
        connector.private_chat_profile(id).await
    }

    /// Whether the relay stopped it for serving another connector's account.
    pub(crate) fn duplicate(&self) -> bool {
        self.state.read().is_ok_and(|s| s.problem.as_ref().is_some_and(|p| p.code == SAME_ACCOUNT))
    }
}
