//! External connectors: child processes speaking JSON-RPC over stdio. [`StdioConnector`]
//! implements the same [`Connector`] trait as the built-ins, so the rest of the relay does not
//! know the difference. It restarts a connector that exits (1 s doubling to 60 s, reset after
//! 5 minutes up).

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use relay_connector::rpc::{Incoming, RpcPeer};
use relay_connector::{
    Answer, AuditEvent, Command, CommandResult, Connector, ConnectorContext, ConnectorError, ConnectorState,
    Inbound, InitializeResult, LogLine, Pairing, Problem, Status,
};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command as Process};
use tokio::sync::{Mutex, Notify, mpsc};
use tokio::task::JoinHandle;
use tracing::{debug, error, info, warn};

use crate::custom::Launch;
use crate::process::{find_on_path, kill_tree, own_group, without_secrets};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// Uploads to a platform can take a while.
const CALL_TIMEOUT: Duration = Duration::from_secs(180);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const STABLE_AFTER: Duration = Duration::from_secs(5 * 60);

struct Running {
    peer: RpcPeer,
    child: Child,
    /// Set once when the connector could not keep up: the supervisor ends the process (it may
    /// not exit on its closed input by itself) and starts it again.
    overloaded: Arc<AtomicBool>,
}

pub struct StdioConnector {
    id: String,
    launch: Launch,
    current: Arc<Mutex<Option<Running>>>,
    peer: Arc<std::sync::Mutex<Option<RpcPeer>>>,
    stopping: Arc<AtomicBool>,
    /// Wakes the supervisor out of a restart wait when the relay stops.
    stop: Arc<Notify>,
    supervisor: Mutex<Option<JoinHandle<()>>>,
    /// Lines on stdout that were not JSON-RPC (the conformance suite fails on any).
    pub invalid_lines: Arc<AtomicU64>,
}

impl StdioConnector {
    /// A command from relay.toml: `command[0]` is resolved next to the relay binary, then
    /// against `base_dir`, then on PATH.
    pub fn new(id: &str, command: Vec<String>, base_dir: PathBuf) -> Self {
        Self::approved(id, Launch { command, dir: base_dir, folder: None, approved: None })
    }

    /// A connector the owner approved: run only while the approval holds.
    pub fn approved(id: &str, launch: Launch) -> Self {
        Self {
            id: id.into(),
            launch,
            current: Arc::default(),
            peer: Arc::default(),
            stopping: Arc::default(),
            stop: Arc::default(),
            supervisor: Mutex::default(),
            invalid_lines: Arc::default(),
        }
    }

    fn peer(&self) -> Option<RpcPeer> {
        self.peer.lock().ok()?.clone()
    }
}

/// Finds the program of an external connector.
pub fn resolve_program(program: &str, base_dir: &Path) -> PathBuf {
    let path = Path::new(program);
    if path.is_absolute() {
        return path.to_path_buf();
    }
    if program.contains(['/', '\\']) {
        return base_dir.join(path);
    }
    let exe_suffix = std::env::consts::EXE_SUFFIX;
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        for name in [format!("{program}{exe_suffix}"), program.to_string()] {
            let candidate = dir.join(&name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    find_on_path(program).unwrap_or_else(|| path.to_path_buf())
}

/// Refusals waiting to be written before the connector counts as not keeping up.
const MAX_REFUSALS: usize = 32;

/// Queues a request from the connector for the worker. The reader never waits on a full queue
/// (it must keep reading the answers to the relay's own requests): a request that does not fit
/// is answered `rateLimited` at once, and the connector sends it again later. Returns `true`
/// when even those answers pile up (the connector does not read its input): the caller stops
/// reading and the connector is replaced.
fn dispatch(
    requests: &mpsc::Sender<(Value, String, Value)>,
    peer: &RpcPeer,
    refusing: &Arc<AtomicUsize>,
    rid: Value,
    method: String,
    params: Value,
) -> bool {
    match requests.try_send((rid, method, params)) {
        Ok(()) => {}
        Err(mpsc::error::TrySendError::Full((rid, method, _))) => {
            if refusing.load(Ordering::SeqCst) >= MAX_REFUSALS {
                return true;
            }
            warn!("connector request {method} refused: the relay is busy");
            refusing.fetch_add(1, Ordering::SeqCst);
            let (peer, refusing) = (peer.clone(), refusing.clone());
            tokio::spawn(async move {
                let busy = ConnectorError::new(
                    relay_connector::ErrorKind::RateLimited { retry_after_ms: Some(1000) },
                    "the relay is busy; send it again",
                );
                let _ = peer.respond(rid, Err(busy)).await;
                refusing.fetch_sub(1, Ordering::SeqCst);
            });
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {}
    }
    false
}

/// The secret-looking values of a connector's settings, never copied into the log or an error.
/// Every text setting counts: the relay does not know which one a hand-written connector keeps
/// secret.
fn redactions(settings: &Value) -> Vec<String> {
    let Some(map) = settings.as_object() else { return Vec::new() };
    let mut out: Vec<String> = map
        .iter()
        .filter(|(k, _)| !relay_connector::manifest::RESERVED_SETTINGS.contains(&k.as_str()))
        .filter_map(|(_, v)| v.as_str())
        .filter(|v| v.len() >= 8)
        .map(String::from)
        .collect();
    // The longest first, so a value inside another does not leave the rest of it.
    out.sort_by_key(|v| std::cmp::Reverse(v.len()));
    out
}

fn redact(line: &str, secrets: &[String]) -> String {
    secrets.iter().fold(line.to_string(), |l, s| l.replace(s.as_str(), "********"))
}

/// Adds the defaults of the settings the owner left alone, and names a required one that is
/// missing.
fn fill_settings(
    manifest: &relay_connector::manifest::Manifest,
    settings: &mut Value,
) -> Result<(), Problem> {
    if !settings.is_object() {
        *settings = Value::Object(Default::default());
    }
    for s in &manifest.settings {
        let empty = settings.get(&s.key).is_none_or(|v| v.is_null() || v.as_str() == Some(""));
        if !empty {
            continue;
        }
        match &s.default {
            Some(d) => settings[&s.key] = d.clone(),
            None if s.required => {
                return Err(Problem::new("settings", format!("Fill in “{}” to connect.", s.label)));
            }
            None => {}
        }
    }
    Ok(())
}

/// Starts the connector and tells the relay why it could not, in words the owner can act on.
async fn launch(
    id: &str,
    launch: &Launch,
    ctx: &ConnectorContext,
    invalid: Arc<AtomicU64>,
) -> Result<(Running, InitializeResult), ConnectorError> {
    let result = try_launch(id, launch, ctx, invalid).await;
    match result {
        Ok(r) => Ok(r),
        Err((e, problem)) => {
            ctx.events.problem(problem).await;
            Err(e)
        }
    }
}

/// Starts the process and runs the handshake.
async fn try_launch(
    id: &str,
    launch: &Launch,
    ctx: &ConnectorContext,
    invalid: Arc<AtomicU64>,
) -> Result<(Running, InitializeResult), (ConnectorError, Problem)> {
    let plain = |code: &str, e: ConnectorError| {
        let p = Problem::new(code, e.message.clone());
        (e, p)
    };
    // What runs is what the owner approved, checked before every start.
    let checked = launch.clone();
    let verified = tokio::task::spawn_blocking(move || checked.verify())
        .await
        .unwrap_or_else(|_| Err(Problem::new("crashed", "The connector's files could not be checked.")));
    let mut params = ctx.params.clone();
    let ready = verified.and_then(|m| match m {
        Some(m) => fill_settings(&m, &mut params.settings),
        None => Ok(()),
    });
    if let Err(p) = ready {
        // An approval or a setting does not come back by itself; anything else may be put right
        // meanwhile.
        let e = if matches!(p.code.as_str(), "needsReview" | "settings") {
            ConnectorError::invalid(p.message.clone())
        } else {
            ConnectorError::failed(p.message.clone())
        };
        return Err((e, p));
    }
    let command = &launch.command;
    let program = command
        .first()
        .ok_or_else(|| plain("missingProgram", ConnectorError::invalid("empty connector command")))?;
    let program = resolve_program(program, &launch.dir);
    let mut cmd = Process::new(&program);
    cmd.args(&command[1..])
        .current_dir(&launch.dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    without_secrets(&mut cmd);
    if ctx.params.conformance {
        cmd.env("RELAY_CONFORMANCE", "1");
    }
    own_group(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound { "missingProgram" } else { "crashed" };
        plain(
            code,
            ConnectorError::failed(format!("connector {id}: cannot start {}: {e}", program.display())),
        )
    })?;
    let no_pipe = |what: &str| plain("crashed", ConnectorError::failed(format!("no {what}")));
    let stdin = child.stdin.take().ok_or_else(|| no_pipe("stdin"))?;
    let stdout = child.stdout.take().ok_or_else(|| no_pipe("stdout"))?;
    let stderr = child.stderr.take().ok_or_else(|| no_pipe("stderr"))?;
    let peer = RpcPeer::new(stdin);

    // stderr → the relay's log, without the connector's own secrets. The last line explains a
    // start that failed.
    let tag = id.to_string();
    let last_line: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
    let said = last_line.clone();
    let secrets = redactions(&ctx.params.settings);
    let stderr_done = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let line = redact(line.trim_end(), &secrets);
            if !line.is_empty() {
                info!(target: "connector", "[{tag}] {line}");
                if let Ok(mut l) = said.lock() {
                    *l = Some(telling_line(l.take(), line));
                }
            }
        }
    });

    // Requests from the connector are served in order by one worker, so inbound messages keep
    // their order; the reader itself never blocks on the relay.
    let (requests, mut queue) = mpsc::channel::<(Value, String, Value)>(256);
    let worker_peer = peer.clone();
    let worker_ctx = ctx.clone();
    // Requests wait until the handshake succeeded; a failed handshake drops the gate.
    let (open_gate, gate) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        if gate.await.is_err() {
            return;
        }
        while let Some((rid, method, params)) = queue.recv().await {
            let result = serve(&worker_ctx, &method, params).await;
            let _ = worker_peer.respond(rid, result).await;
        }
    });
    let reader_peer = peer.clone();
    let refusing = Arc::new(AtomicUsize::new(0));
    let overloaded = Arc::new(AtomicBool::new(false));
    let reader_overloaded = overloaded.clone();
    let reader_ctx = ctx.clone();
    let tag = id.to_string();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        while let Ok(Some(line)) =
            relay_connector::rpc::read_line(&mut reader, relay_connector::rpc::MAX_LINE).await
        {
            let line = match line {
                relay_connector::rpc::Line::Text(l) => l,
                relay_connector::rpc::Line::TooLong => {
                    invalid.fetch_add(1, Ordering::Relaxed);
                    warn!("[{tag}] connector wrote an oversized line on stdout (skipped)");
                    continue;
                }
            };
            if line.trim().is_empty() {
                continue;
            }
            match reader_peer.handle_line(&line) {
                Incoming::Request { id: rid, method, params } => {
                    if dispatch(&requests, &reader_peer, &refusing, rid, method, params) {
                        // One signal: stop reading this process, close it, let the supervisor
                        // replace it.
                        warn!("[{tag}] the connector does not read its input; replacing it");
                        reader_overloaded.store(true, Ordering::SeqCst);
                        break;
                    }
                }
                Incoming::Notification { method, params } => notify(&reader_ctx, &method, params).await,
                Incoming::Response => {}
                Incoming::Invalid(_) => {
                    invalid.fetch_add(1, Ordering::Relaxed);
                    warn!("[{tag}] connector wrote a line that is not JSON-RPC on stdout (ignored)");
                }
            }
        }
        reader_peer.close().await;
    });

    let params = serde_json::to_value(&params).unwrap_or(Value::Null);
    let result = peer.request("initialize", params, HANDSHAKE_TIMEOUT).await;
    let result = match result {
        Ok(v) => serde_json::from_value::<InitializeResult>(v).map_err(|e| {
            plain(
                "protocol",
                ConnectorError::failed(format!("connector {id}: invalid initialize result: {e}")),
            )
        })?,
        Err(e) => {
            // One that ended by itself says how; one still running is ended here.
            let status = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            end_with_children(&mut child).await;
            let _ = tokio::time::timeout(Duration::from_millis(500), stderr_done).await;
            // A refusal of the protocol is permanent; anything else (a crash) is retried.
            let kind = if e.kind == relay_connector::ErrorKind::Invalid {
                relay_connector::ErrorKind::Invalid
            } else {
                relay_connector::ErrorKind::Failed
            };
            let mut problem = match (&status, &kind) {
                (_, relay_connector::ErrorKind::Invalid) => {
                    Problem::new("protocol", "The connector refused this relay's protocol version.")
                }
                (Ok(Ok(s)), _) => Problem::new(
                    "crashed",
                    match s.code() {
                        Some(c) => format!("The connector stopped while starting (exit code {c})."),
                        None => "The connector stopped while starting.".into(),
                    },
                ),
                _ => Problem::new("crashed", "The connector did not answer when it started."),
            };
            problem.detail =
                last_line.lock().ok().and_then(|l| l.clone()).or_else(|| Some(e.message.clone()));
            return Err((
                ConnectorError::new(kind, format!("connector {id}: handshake failed: {e}")),
                problem,
            ));
        }
    };
    if relay_connector::negotiate(&result.protocol).is_none() {
        end_with_children(&mut child).await;
        return Err(plain(
            "protocol",
            ConnectorError::invalid(format!(
                "connector {id} speaks protocol {} (this relay speaks {})",
                result.protocol,
                relay_connector::PROTOCOL_VERSION
            )),
        ));
    }
    let _ = open_gate.send(());
    let _ = peer.notify("initialized", Value::Object(Default::default())).await;
    Ok((Running { peer, child, overloaded }, result))
}

/// Ends a connector that could not be used, with what it started. Nothing happens to one that
/// already ended.
async fn end_with_children(child: &mut Child) {
    if let Some(pid) = child.id() {
        kill_tree(pid).await;
        let _ = child.start_kill();
    }
}

/// Which stderr line says most about a crash: an error message rather than the stack trace or
/// the version banner that runtimes print after it.
pub(crate) fn telling_line(kept: Option<String>, new: String) -> String {
    let says_error = |l: &str| {
        let l = l.trim_start();
        !l.starts_with("at ") && (l.contains("Error") || l.contains("error:") || l.starts_with("ERROR"))
    };
    let cut = |l: &str| l.trim().chars().filter(|c| !c.is_control()).take(300).collect::<String>();
    match kept {
        Some(k) if says_error(&k) && !says_error(&new) => k,
        _ => cut(&new),
    }
}

/// A request from the connector.
async fn serve(ctx: &ConnectorContext, method: &str, params: Value) -> Result<Value, ConnectorError> {
    fn to_value<T: serde::Serialize>(v: Result<T, ConnectorError>) -> Result<Value, ConnectorError> {
        v.map(|r| serde_json::to_value(r).unwrap_or(Value::Null))
    }
    match method {
        "inbound" => {
            let message: Inbound = serde_json::from_value(params)
                .map_err(|e| ConnectorError::invalid(format!("inbound: {e}")))?;
            to_value(ctx.events.inbound(message).await)
        }
        "stranger" => {
            let stranger: relay_connector::Stranger = serde_json::from_value(params)
                .map_err(|e| ConnectorError::invalid(format!("stranger: {e}")))?;
            to_value(ctx.events.stranger(stranger).await)
        }
        "answer" => {
            let answer: Answer = serde_json::from_value(params)
                .map_err(|e| ConnectorError::invalid(format!("answer: {e}")))?;
            to_value(ctx.events.answer(answer).await)
        }
        other => Err(ConnectorError::new(
            relay_connector::ErrorKind::MethodNotFound,
            format!("method not found: {other}"),
        )),
    }
}

async fn notify(ctx: &ConnectorContext, method: &str, params: Value) {
    match method {
        "status" => {
            if let Ok(s) = serde_json::from_value::<Status>(params) {
                ctx.events.status(s).await;
            }
        }
        "pairing" => {
            if let Ok(p) = serde_json::from_value::<Pairing>(params) {
                ctx.events.pairing(p).await;
            }
        }
        "log" => {
            if let Ok(l) = serde_json::from_value::<LogLine>(params) {
                ctx.events.log(&l.level, l.message).await;
            }
        }
        "audit" => {
            if let Ok(a) = serde_json::from_value::<AuditEvent>(params) {
                ctx.events.audit(a).await;
            }
        }
        other => debug!("ignored connector notification {other}"),
    }
}

#[async_trait]
impl Connector for StdioConnector {
    fn kind(&self) -> &str {
        "external"
    }

    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError> {
        let first = launch(&self.id, &self.launch, &ctx, self.invalid_lines.clone()).await;
        let result = match first {
            Ok((running, result)) => {
                *self.peer.lock().map_err(|_| ConnectorError::failed("poisoned"))? =
                    Some(running.peer.clone());
                *self.current.lock().await = Some(running);
                Ok(result)
            }
            // A connector that refuses the protocol will not change its mind.
            Err(e) if e.kind == relay_connector::ErrorKind::Invalid => return Err(e),
            Err(e) => Err(e),
        };
        let supervisor = Supervisor {
            id: self.id.clone(),
            launch: self.launch.clone(),
            current: self.current.clone(),
            peer: self.peer.clone(),
            stopping: self.stopping.clone(),
            stop: self.stop.clone(),
            invalid: self.invalid_lines.clone(),
            ctx,
        };
        let running = result.is_ok();
        *self.supervisor.lock().await = Some(tokio::spawn(supervisor.run(running)));
        result
    }

    async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        let peer = self
            .peer()
            .ok_or_else(|| ConnectorError::not_connected(format!("connector {} is not running", self.id)))?;
        let value = peer.request(command.method(), command.params(), CALL_TIMEOUT).await?;
        CommandResult::from_value(&command, value).map_err(|e| {
            ConnectorError::failed(format!("connector {}: invalid {} result: {e}", self.id, command.method()))
        })
    }

    async fn shutdown(&self) -> Result<(), ConnectorError> {
        self.stopping.store(true, Ordering::SeqCst);
        // The supervisor ends first, so no restart publishes a new process after this; a launch
        // still in progress is dropped, which kills its process.
        self.stop.notify_one();
        if let Some(mut supervisor) = self.supervisor.lock().await.take()
            && tokio::time::timeout(SHUTDOWN_TIMEOUT, &mut supervisor).await.is_err()
        {
            supervisor.abort();
            let _ = supervisor.await;
        }
        if let Some(peer) = self.peer() {
            let _ = peer.request("shutdown", Value::Object(Default::default()), SHUTDOWN_TIMEOUT).await;
            peer.close().await;
        }
        if let Some(mut running) = self.current.lock().await.take()
            && tokio::time::timeout(SHUTDOWN_TIMEOUT, running.child.wait()).await.is_err()
        {
            warn!("connector {} did not exit in time; killing it", self.id);
            // What it started goes with it.
            if let Some(pid) = running.child.id() {
                kill_tree(pid).await;
            }
            let _ = running.child.kill().await;
        }
        Ok(())
    }
}

/// Keeps an external connector running: restarts it when it exits (and retries a first start
/// that failed), and tells the relay each new handshake, whose capabilities may differ.
struct Supervisor {
    id: String,
    launch: Launch,
    current: Arc<Mutex<Option<Running>>>,
    peer: Arc<std::sync::Mutex<Option<RpcPeer>>>,
    stopping: Arc<AtomicBool>,
    stop: Arc<Notify>,
    invalid: Arc<AtomicU64>,
    ctx: ConnectorContext,
}

impl Supervisor {
    async fn run(self, mut running: bool) {
        let mut backoff = Duration::from_secs(1);
        let mut started = Instant::now();
        loop {
            if running {
                // Wait for the process to exit (polling keeps the child in `current` so
                // shutdown can reach it).
                loop {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                        _ = self.stop.notified() => {}
                    }
                    // Stopping: the process is shutdown's to end.
                    if self.stopping.load(Ordering::SeqCst) {
                        return;
                    }
                    let mut guard = self.current.lock().await;
                    // A connector that could not keep up may not exit on its closed input.
                    if let Some(r) = guard.as_mut().filter(|r| r.overloaded.load(Ordering::SeqCst)) {
                        let _ = r.child.start_kill();
                    }
                    match guard.as_mut() {
                        None => return,
                        Some(r) => match r.child.try_wait() {
                            Ok(Some(status)) => {
                                guard.take();
                                if !self.stopping.load(Ordering::SeqCst) {
                                    error!("connector {} exited ({status})", self.id);
                                }
                                break;
                            }
                            Ok(None) => {}
                            Err(_) => {
                                guard.take();
                                break;
                            }
                        },
                    }
                }
                if let Ok(mut p) = self.peer.lock() {
                    p.take();
                }
                if self.stopping.load(Ordering::SeqCst) {
                    return;
                }
                self.ctx
                    .events
                    .status(Status::new(
                        ConnectorState::Disconnected,
                        Some("connector process exited".into()),
                    ))
                    .await;
                if started.elapsed() >= STABLE_AFTER {
                    backoff = Duration::from_secs(1);
                }
            }
            loop {
                if self.stopping.load(Ordering::SeqCst) {
                    return;
                }
                warn!("restarting connector {} in {}s", self.id, backoff.as_secs());
                tokio::select! {
                    _ = tokio::time::sleep(backoff) => {}
                    _ = self.stop.notified() => {}
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
                if self.stopping.load(Ordering::SeqCst) {
                    return;
                }
                match launch(&self.id, &self.launch, &self.ctx, self.invalid.clone()).await {
                    // The relay stopped during the handshake: dropping it ends the process.
                    Ok(_) if self.stopping.load(Ordering::SeqCst) => return,
                    Ok((r, result)) => {
                        if let Ok(mut p) = self.peer.lock() {
                            *p = Some(r.peer.clone());
                        }
                        *self.current.lock().await = Some(r);
                        started = Instant::now();
                        running = true;
                        self.ctx.events.ready(result).await;
                        break;
                    }
                    Err(e) if e.kind == relay_connector::ErrorKind::Invalid => {
                        error!("{e}; not retrying");
                        return;
                    }
                    Err(e) => error!("{e}"),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use relay_connector::{InitializeParams, MemoryState};

    #[tokio::test]
    async fn a_full_request_queue_answers_at_once_instead_of_blocking_the_reader() {
        let (ours, theirs) = tokio::io::duplex(4096);
        let peer = RpcPeer::new(ours);
        let (requests, _queue) = mpsc::channel(1);
        let refusing = Arc::new(AtomicUsize::new(0));
        dispatch(&requests, &peer, &refusing, serde_json::json!(1), "inbound".into(), Value::Null);
        // The queue is full now: the next request is refused as rate limited, not waited on.
        dispatch(&requests, &peer, &refusing, serde_json::json!(2), "inbound".into(), Value::Null);
        let mut lines = BufReader::new(theirs).lines();
        let line =
            tokio::time::timeout(Duration::from_secs(2), lines.next_line()).await.unwrap().unwrap().unwrap();
        let answer: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(answer["id"], 2);
        assert_eq!(answer["error"]["data"]["kind"], "rateLimited", "{answer}");
    }

    #[tokio::test]
    async fn a_connector_that_cannot_take_its_refusals_is_reported_once() {
        // The connector never reads its input, so refusals pile up.
        let (ours, _never_read) = tokio::io::duplex(64);
        let peer = RpcPeer::new(ours);
        let (requests, _queue) = mpsc::channel(1);
        let refusing = Arc::new(AtomicUsize::new(0));
        assert!(!dispatch(&requests, &peer, &refusing, serde_json::json!(0), "inbound".into(), Value::Null));
        let mut overloaded = false;
        for id in 1..=(MAX_REFUSALS as u64 + 1) {
            overloaded =
                dispatch(&requests, &peer, &refusing, serde_json::json!(id), "inbound".into(), Value::Null);
            if overloaded {
                break;
            }
        }
        // No more than the bound wait to be written, and the overload is reported (once: the
        // reader stops there).
        assert!(refusing.load(Ordering::SeqCst) <= MAX_REFUSALS);
        assert!(overloaded, "a connector that cannot keep up was not reported");
    }

    /// Not a test: the connector the next test runs as a child process (this test binary with
    /// `--ignored`). It answers the handshake, then floods requests and never reads its input
    /// again, not even to see it closed. It acts only when the handshake asks for it.
    #[test]
    #[ignore]
    fn misbehaving_connector() {
        use std::io::{BufRead, IsTerminal, Write};
        if std::io::stdin().is_terminal() {
            return;
        }
        let mut line = String::new();
        if std::io::stdin().lock().read_line(&mut line).is_err() {
            return;
        }
        let Ok(request) = serde_json::from_str::<Value>(&line) else { return };
        if request["params"]["settings"]["misbehave"] != true {
            return;
        }
        let result = InitializeResult::new(
            relay_connector::ConnectorInfo::new("misbehaving", "whatsapp", "0"),
            relay_connector::Capabilities::default(),
        );
        let mut out = std::io::stdout().lock();
        let answer = serde_json::json!({"jsonrpc": "2.0", "id": request["id"], "result": result});
        let _ = writeln!(out, "{answer}");
        let _ = out.flush();
        for id in 1u64.. {
            let flood = serde_json::json!({"jsonrpc": "2.0", "id": id, "method": "inbound", "params": {
                "id": format!("m{id}"), "chat": "c", "sender": "s", "timestamp": 1, "kind": "text", "text": "x"
            }});
            if writeln!(out, "{flood}").and_then(|()| out.flush()).is_err() {
                // The relay stopped reading: stay alive regardless, as a stuck connector would.
                std::thread::sleep(Duration::from_secs(600));
                return;
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_overloaded_connector_that_ignores_its_closed_input_is_replaced() {
        let exe = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        let command =
            ["stdio::tests::misbehaving_connector", "--exact", "--ignored", "--test-threads=1", "-q"];
        let connector = StdioConnector::new(
            "flood",
            std::iter::once(exe).chain(command.iter().map(|s| s.to_string())).collect(),
            std::env::temp_dir(),
        );
        let (events, mut rx) = relay_connector::EventSink::channel("flood", 1024);
        let mut params = InitializeParams::default();
        params.protocol = relay_connector::PROTOCOL_VERSION.into();
        params.settings = serde_json::json!({"misbehave": true});
        let ctx = ConnectorContext { params, events, state: Arc::new(MemoryState::default()) };
        connector.start(ctx).await.unwrap();
        // The relay side never finishes an inbound message, so the request queue fills, the
        // refusals pile up, and the connector has to be replaced.
        let replaced = tokio::time::timeout(Duration::from_secs(60), async {
            let mut held = Vec::new();
            while let Some(ev) = rx.recv().await {
                match ev.event {
                    relay_connector::Event::Inbound { reply, .. } => held.push(reply),
                    relay_connector::Event::Ready(_) => return true,
                    _ => {}
                }
            }
            false
        })
        .await;
        assert_eq!(replaced, Ok(true), "the overloaded connector was not replaced");
        tokio::time::timeout(Duration::from_secs(60), connector.shutdown()).await.unwrap().unwrap();
    }

    #[test]
    fn a_crash_is_explained_by_its_error_line_and_never_by_a_secret() {
        let node = [
            "node:internal/modules/package_json_reader:301",
            "  throw new ERR_MODULE_NOT_FOUND(packageName);",
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'baileys'",
            "    at packageResolve (node:internal/x:1:2)",
            "}",
            "Node.js v24.20.0",
        ];
        let said = node.iter().fold(None, |k, l| Some(telling_line(k, l.to_string()))).unwrap();
        assert!(said.contains("Cannot find package"), "{said}");
        let secrets = redactions(&serde_json::json!({
            "token": "s3cret-value", "longer": "s3cret-value-2", "n": 1, "allowed": "15550100000"
        }));
        assert_eq!(
            redact("bad s3cret-value-2 and s3cret-value for 15550100000", &secrets),
            "bad ******** and ******** for 15550100000"
        );
    }

    #[tokio::test]
    async fn shutdown_ends_a_supervisor_whose_first_start_failed() {
        let connector = StdioConnector::new(
            "ext",
            vec!["no-such-connector-program-for-tests".into()],
            std::env::temp_dir(),
        );
        let (events, _rx) = relay_connector::EventSink::channel("ext", 16);
        let ctx = ConnectorContext {
            params: InitializeParams::default(),
            events,
            state: Arc::new(MemoryState::default()),
        };
        assert!(connector.start(ctx).await.is_err());
        tokio::time::timeout(Duration::from_secs(10), connector.shutdown()).await.unwrap().unwrap();
        let finished = connector.supervisor.lock().await.as_ref().is_none_or(|h| h.is_finished());
        assert!(finished, "the supervisor outlived shutdown");
    }
}
