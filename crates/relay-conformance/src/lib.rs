//! Conformance suite every connector must pass (`orca-relay conformance`). It plays the relay:
//! handshake, capability honesty, schema validation of every message, the mapping fixtures,
//! file rules, acknowledgement order and lifecycle. External connectors are driven over stdio;
//! built-in ones through the same [`Connector`] trait the relay uses.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use relay_connector::rpc::{Incoming, RpcPeer};
use relay_connector::schema::{params_schema, result_schema};
use relay_connector::{
    Capabilities, Command, Connector, ConnectorContext, ConnectorError, ErrorKind, Event, EventSink,
    InitializeParams, InitializeResult, MemoryState, PROTOCOL_VERSION,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command as Process};

const STEP_TIMEOUT: Duration = Duration::from_secs(20);
const LIFECYCLE_TIMEOUT: Duration = Duration::from_secs(5);

/// What is tested.
pub enum Target {
    /// An external connector: the program and its arguments.
    Command(Vec<String>),
    /// An external connector as a relay runs it: in its folder, with its log captured.
    External(External),
    /// A built-in connector, created fresh for each run.
    Builtin(Arc<dyn Fn() -> Arc<dyn Connector> + Send + Sync>),
}

/// How to run an external connector, and what the caller sees of it meanwhile.
#[derive(Debug, Clone, Default)]
pub struct External {
    pub command: Vec<String>,
    pub dir: PathBuf,
    /// Settings passed to it besides the suite's own (invented values).
    pub settings: serde_json::Map<String, Value>,
    /// The process running now, first of its own group, so the caller can end it and what it
    /// started.
    pub process: Arc<Mutex<Option<u32>>>,
    /// The last lines it wrote to its log.
    pub log: Arc<Mutex<Vec<String>>>,
}

impl External {
    fn note(&self, line: String) {
        if let Ok(mut l) = self.log.lock() {
            if l.len() >= 200 {
                l.remove(0);
            }
            l.push(line.chars().take(2000).collect());
        }
    }
}

impl Target {
    fn external(&self) -> bool {
        !matches!(self, Target::Builtin(_))
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Check {
    pub name: String,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Report {
    pub connector: Option<Value>,
    pub checks: Vec<Check>,
}

impl Report {
    pub fn passed(&self) -> bool {
        self.checks.iter().all(|c| c.passed)
    }

    fn check(&mut self, name: impl Into<String>, passed: bool, detail: impl Into<String>) {
        self.checks.push(Check { name: name.into(), passed, detail: detail.into() });
    }

    pub fn text(&self) -> String {
        let mut out = String::new();
        for c in &self.checks {
            let mark = if c.passed { "PASS" } else { "FAIL" };
            out.push_str(&format!(
                "{mark}  {}{}\n",
                c.name,
                if c.detail.is_empty() { String::new() } else { format!(" ({})", c.detail) }
            ));
        }
        let failed = self.checks.iter().filter(|c| !c.passed).count();
        out.push_str(&format!("{} checks, {failed} failed\n", self.checks.len()));
        out
    }
}

/// What the connector sent the "relay".
#[derive(Debug, Clone)]
struct Received {
    method: String,
    params: Value,
}

/// A connector under test, as the harness sees it.
#[async_trait]
trait Driver: Send {
    async fn initialize(&mut self, params: InitializeParams) -> Result<Value, ConnectorError>;
    async fn request(&self, method: &str, params: Value) -> Result<Value, ConnectorError>;
    /// Requests stop; returns whether it stopped within the lifecycle timeout.
    async fn shutdown(&mut self) -> Result<bool, String>;
    fn invalid_lines(&self) -> u64;
}

/// Answers the connector's requests (`inbound` accepted after an optional delay, `answer` with
/// an empty result) and records everything it sent.
#[derive(Clone, Default)]
struct Relay {
    received: Arc<Mutex<Vec<Received>>>,
    delay_ms: Arc<AtomicU64>,
}

impl Relay {
    async fn serve(&self, method: &str, params: Value) -> Result<Value, ConnectorError> {
        let delay = self.delay_ms.load(Ordering::SeqCst);
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        self.record(method, params);
        match method {
            "inbound" => Ok(json!({"accepted": true})),
            "answer" => Ok(json!({})),
            "stranger" => Ok(json!({"allowed": false})),
            other => {
                Err(ConnectorError::new(ErrorKind::MethodNotFound, format!("method not found: {other}")))
            }
        }
    }

    fn record(&self, method: &str, params: Value) {
        if let Ok(mut r) = self.received.lock() {
            r.push(Received { method: method.into(), params });
        }
    }

    fn take(&self) -> Vec<Received> {
        self.received.lock().map(|mut r| std::mem::take(&mut *r)).unwrap_or_default()
    }
}

// -- stdio driver -------------------------------------------------------------------------------

struct StdioDriver {
    child: Child,
    peer: RpcPeer,
    invalid: Arc<AtomicU64>,
}

impl StdioDriver {
    async fn spawn(command: &[String], external: Option<&External>, relay: Relay) -> Result<Self, String> {
        let (program, args) = command.split_first().ok_or("empty command")?;
        let mut cmd = Process::new(program);
        // The connector under test gets no secret of the shell that runs the suite.
        for key in relay_connector::SECRET_ENV {
            cmd.env_remove(key);
        }
        if let Some(e) = external {
            cmd.current_dir(&e.dir);
            #[cfg(unix)]
            cmd.process_group(0);
            #[cfg(windows)]
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd
            .args(args)
            .env("RELAY_CONFORMANCE", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(if external.is_some() { Stdio::piped() } else { Stdio::inherit() })
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("cannot start {program}: {e}"))?;
        if let Some(e) = external {
            if let Ok(mut p) = e.process.lock() {
                *p = child.id();
            }
            if let Some(stderr) = child.stderr.take() {
                let e = e.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(stderr).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        e.note(line);
                    }
                });
            }
        }
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let peer = RpcPeer::new(stdin);
        let invalid = Arc::new(AtomicU64::new(0));
        let (reader_peer, reader_invalid) = (peer.clone(), invalid.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                match reader_peer.handle_line(&line) {
                    Incoming::Request { id, method, params } => {
                        let (peer, relay) = (reader_peer.clone(), relay.clone());
                        tokio::spawn(async move {
                            let result = relay.serve(&method, params).await;
                            let _ = peer.respond(id, result).await;
                        });
                    }
                    Incoming::Notification { method, params } => relay.record(&method, params),
                    Incoming::Response => {}
                    Incoming::Invalid(_) => {
                        reader_invalid.fetch_add(1, Ordering::SeqCst);
                    }
                }
            }
            reader_peer.close().await;
        });
        Ok(Self { child, peer, invalid })
    }
}

#[async_trait]
impl Driver for StdioDriver {
    async fn initialize(&mut self, params: InitializeParams) -> Result<Value, ConnectorError> {
        let value = self
            .peer
            .request("initialize", serde_json::to_value(params).unwrap_or_default(), STEP_TIMEOUT)
            .await?;
        let _ = self.peer.notify("initialized", json!({})).await;
        Ok(value)
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, ConnectorError> {
        self.peer.request(method, params, STEP_TIMEOUT).await
    }

    async fn shutdown(&mut self) -> Result<bool, String> {
        let answered = self.peer.request("shutdown", json!({}), LIFECYCLE_TIMEOUT).await.is_ok();
        self.peer.close().await;
        let status = tokio::time::timeout(LIFECYCLE_TIMEOUT, self.child.wait()).await;
        let Ok(Ok(status)) = status else {
            let _ = self.child.kill().await;
            return Ok(false);
        };
        // A crash (a panic, a signal) is a failure even when it happens while stopping.
        if !status.success() {
            return Err(format!("exited with {status}"));
        }
        if !answered {
            return Err("no answer to shutdown".into());
        }
        Ok(true)
    }

    fn invalid_lines(&self) -> u64 {
        self.invalid.load(Ordering::SeqCst)
    }
}

// -- in-process driver ------------------------------------------------------------------------------

struct BuiltinDriver {
    connector: Arc<dyn Connector>,
    relay: Relay,
}

#[async_trait]
impl Driver for BuiltinDriver {
    async fn initialize(&mut self, params: InitializeParams) -> Result<Value, ConnectorError> {
        let (sink, mut rx) = EventSink::channel(&params.instance, 64);
        let relay = self.relay.clone();
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                let relay = relay.clone();
                match ev.event {
                    Event::Inbound { message, reply } => {
                        tokio::spawn(async move {
                            let r = relay
                                .serve("inbound", serde_json::to_value(&message).unwrap_or_default())
                                .await;
                            let _ = reply.send(r.and_then(|v| {
                                serde_json::from_value(v).map_err(|e| ConnectorError::failed(e.to_string()))
                            }));
                        });
                    }
                    Event::Stranger { stranger, reply } => {
                        tokio::spawn(async move {
                            let r = relay
                                .serve("stranger", serde_json::to_value(&stranger).unwrap_or_default())
                                .await;
                            let _ = reply.send(r.and_then(|v| {
                                serde_json::from_value(v).map_err(|e| ConnectorError::failed(e.to_string()))
                            }));
                        });
                    }
                    Event::Answer { answer, reply } => {
                        tokio::spawn(async move {
                            let r = relay
                                .serve("answer", serde_json::to_value(&answer).unwrap_or_default())
                                .await;
                            let _ = reply.send(r.and_then(|v| {
                                serde_json::from_value(v).map_err(|e| ConnectorError::failed(e.to_string()))
                            }));
                        });
                    }
                    Event::Status(s) => relay.record("status", serde_json::to_value(s).unwrap_or_default()),
                    Event::Pairing(p) => relay.record("pairing", serde_json::to_value(p).unwrap_or_default()),
                    Event::Log(l) => relay.record("log", serde_json::to_value(l).unwrap_or_default()),
                    Event::Audit(a) => relay.record("audit", serde_json::to_value(a).unwrap_or_default()),
                    _ => {}
                }
            }
        });
        let ctx = ConnectorContext { params, events: sink, state: Arc::new(MemoryState::default()) };
        let result = self.connector.start(ctx).await?;
        Ok(serde_json::to_value(result).unwrap_or_default())
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, ConnectorError> {
        let command = Command::from_request(method, params)
            .ok_or_else(|| {
                ConnectorError::new(ErrorKind::MethodNotFound, format!("method not found: {method}"))
            })?
            .map_err(|e| ConnectorError::invalid(e.to_string()))?;
        let result = tokio::time::timeout(STEP_TIMEOUT, self.connector.call(command))
            .await
            .map_err(|_| ConnectorError::failed(format!("{method} timed out")))??;
        Ok(result.to_value())
    }

    async fn shutdown(&mut self) -> Result<bool, String> {
        match tokio::time::timeout(LIFECYCLE_TIMEOUT, self.connector.shutdown()).await {
            Ok(Ok(())) => Ok(true),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Ok(false),
        }
    }

    fn invalid_lines(&self) -> u64 {
        0
    }
}

// -- the suite ------------------------------------------------------------------------------------

fn validate(schema: Option<Value>, value: &Value) -> Result<(), String> {
    let Some(schema) = schema else { return Ok(()) };
    let validator = jsonschema::validator_for(&schema).map_err(|e| format!("bad schema: {e}"))?;
    let errors: Vec<String> =
        validator.iter_errors(value).map(|e| format!("{} at {}", e, e.instance_path())).collect();
    if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
}

fn scratch_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "orca-relay-conformance-{}-{}",
        std::process::id(),
        relay_core_now()
    ));
    let _ = std::fs::create_dir_all(dir.join("inbox"));
    let _ = std::fs::create_dir_all(dir.join("state"));
    dir
}

fn relay_core_now() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
}

fn init_params(dir: &Path, protocol: &str, allowed: Value) -> InitializeParams {
    let mut p = InitializeParams::default();
    p.protocol = protocol.into();
    p.instance = "conformance".into();
    p.state_dir = dir.join("state").to_string_lossy().into_owned();
    p.inbox_dir = dir.join("inbox").to_string_lossy().into_owned();
    p.bot_name = "Conformance".into();
    p.settings = json!({ "allowed": allowed, "token": "conformance" });
    p.conformance = true;
    p
}

fn error_kind(e: &ConnectorError) -> &'static str {
    match e.kind {
        ErrorKind::Unsupported | ErrorKind::MethodNotFound => "unsupported",
        ErrorKind::NotFound => "notFound",
        ErrorKind::Invalid => "invalid",
        ErrorKind::TooLarge => "tooLarge",
        ErrorKind::NotConnected => "notConnected",
        ErrorKind::RateLimited { .. } => "rateLimited",
        _ => "failed",
    }
}

async fn new_driver(target: &Target, relay: Relay) -> Result<Box<dyn Driver>, String> {
    Ok(match target {
        Target::Command(cmd) => Box::new(StdioDriver::spawn(cmd, None, relay).await?),
        Target::External(e) => Box::new(StdioDriver::spawn(&e.command, Some(e), relay).await?),
        Target::Builtin(make) => Box::new(BuiltinDriver { connector: make(), relay }),
    })
}

/// Runs the suite. `allowed` is the sender id the fixtures use for the owner (each connector
/// picks a platform-shaped default when it is not in `settings.allowed`).
pub async fn run(target: Target, allowed: Vec<String>) -> Report {
    let scratch = Scratch(scratch_dir());
    let report = suite(&target, &scratch.0, allowed).await;
    if let Target::External(e) = &target
        && let Ok(mut p) = e.process.lock()
    {
        *p = None;
    }
    report
}

/// The suite's folder, removed also when the run is cancelled.
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn suite(target: &Target, dir: &Path, allowed: Vec<String>) -> Report {
    let mut report = Report::default();
    let extra = match target {
        Target::External(e) => e.settings.clone(),
        _ => serde_json::Map::new(),
    };
    let init_params = |dir: &Path, protocol: &str, allowed: Value| {
        let mut p = init_params(dir, protocol, allowed);
        for (k, v) in &extra {
            p.settings[k] = v.clone();
        }
        p
    };
    let allowed = json!(allowed);

    // 1. Version negotiation (external connectors only; the trait has no versions).
    if target.external() {
        match new_driver(target, Relay::default()).await {
            Ok(mut d) => {
                let r = d.initialize(init_params(dir, "9.0", allowed.clone())).await;
                report.check(
                    "rejects an unknown protocol major",
                    r.is_err(),
                    match r {
                        Ok(v) => format!("answered {v}"),
                        Err(e) => format!("answered {}", error_kind(&e)),
                    },
                );
                let (clean, detail) = stop_verdict(&d.shutdown().await);
                report.check("stops cleanly after refusing the protocol", clean, detail);
            }
            Err(e) => report.check("connector starts", false, e),
        }
    }

    // 2. Handshake.
    let relay = Relay::default();
    let mut driver = match new_driver(target, relay.clone()).await {
        Ok(d) => d,
        Err(e) => {
            report.check("connector starts", false, e);
            return report;
        }
    };
    let init = driver.initialize(init_params(dir, PROTOCOL_VERSION, allowed.clone())).await;
    let init = match init {
        Ok(v) => v,
        Err(e) => {
            report.check("handshake", false, e.to_string());
            return report;
        }
    };
    let schema_ok = validate(result_schema("initialize"), &init);
    report.check(
        "initialize result matches the schema",
        schema_ok.is_ok(),
        schema_ok.err().unwrap_or_default(),
    );
    let parsed: Option<InitializeResult> = serde_json::from_value(init.clone()).ok();
    let Some(parsed) = parsed else {
        report.check("handshake", false, "unreadable initialize result");
        return report;
    };
    report.connector = Some(serde_json::to_value(&parsed.connector).unwrap_or_default());
    report.check(
        NEGOTIATES,
        relay_connector::negotiate(&parsed.protocol).is_some(),
        format!("answered {}", parsed.protocol),
    );
    let caps = parsed.capabilities.clone();

    // 3. Status after initialized.
    let mut connected = false;
    for _ in 0..50 {
        if relay.received.lock().map(|r| r.iter().any(|m| m.method == "status")).unwrap_or(false) {
            connected = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    report.check("reports status after initialized", connected, "");
    let status = relay.take();
    for s in status.iter().filter(|m| m.method == "status") {
        let ok = validate(params_schema("status"), &s.params);
        if let Err(e) = ok {
            report.check("status matches the schema", false, e);
        }
    }

    // 4. Fixtures.
    let fixtures = fixtures_for(&caps);
    let mut chat: Option<String> = None;
    let mut inbound_ids: HashMap<String, Value> = HashMap::new();
    for (name, expectation) in &fixtures {
        let result = driver.request("test.simulateInbound", json!({"fixture": name})).await;
        let got = relay.take();
        let events: Vec<&Received> =
            got.iter().filter(|r| r.method == "inbound" || r.method == "answer").collect();
        match (expectation, result) {
            (Expect::Unsupported, Err(e)) => {
                report.check(
                    format!("fixture {name}: unsupported"),
                    error_kind(&e) == "unsupported",
                    error_kind(&e),
                );
            }
            (Expect::Unsupported, Ok(_)) => report.check(
                format!("fixture {name}: unsupported"),
                events.is_empty(),
                "emitted while not advertised",
            ),
            (Expect::Optional(_), Err(e)) if error_kind(&e) == "unsupported" => {
                report.check(format!("fixture {name}: not on this platform"), true, "");
            }
            (_, Err(e)) => report.check(format!("fixture {name}"), false, e.to_string()),
            (Expect::Dropped, Ok(_)) => report.check(
                format!("fixture {name} is dropped"),
                events.is_empty(),
                format!("{} event(s)", events.len()),
            ),
            (Expect::Stranger, Ok(_)) => {
                let strangers: Vec<&Received> = got.iter().filter(|r| r.method == "stranger").collect();
                report.check(
                    format!("fixture {name}: told as a stranger, not forwarded"),
                    events.is_empty() && strangers.len() == 1,
                    format!("{} inbound, {} stranger", events.len(), strangers.len()),
                );
                if let Some(s) = strangers.first()
                    && let Err(e) = validate(params_schema("stranger"), &s.params)
                {
                    report.check(format!("fixture {name}: stranger matches the schema"), false, e);
                }
            }
            (Expect::Answer, Ok(_)) => {
                let ok = events.len() == 1 && events[0].method == "answer";
                report.check(
                    format!("fixture {name} sends an answer"),
                    ok,
                    format!("{} event(s)", events.len()),
                );
                if let Some(e) = events.first() {
                    let v = validate(params_schema("answer"), &e.params);
                    report.check(
                        format!("fixture {name}: answer matches the schema"),
                        v.is_ok(),
                        v.err().unwrap_or_default(),
                    );
                }
            }
            (Expect::Inbound(check) | Expect::Optional(check), Ok(_)) => {
                let ok = events.len() == 1 && events[0].method == "inbound";
                report.check(
                    format!("fixture {name} sends one inbound message"),
                    ok,
                    format!("{} event(s)", events.len()),
                );
                let Some(e) = events.first() else { continue };
                let v = validate(params_schema("inbound"), &e.params);
                report.check(
                    format!("fixture {name}: inbound matches the schema"),
                    v.is_ok(),
                    v.err().unwrap_or_default(),
                );
                if let Err(why) = check(&e.params, &dir.join("inbox")) {
                    report.check(format!("fixture {name}: mapping"), false, why);
                } else {
                    report.check(format!("fixture {name}: mapping"), true, "");
                }
                if chat.is_none() {
                    chat = e.params.get("chat").and_then(Value::as_str).map(String::from);
                }
                inbound_ids.insert((*name).to_string(), e.params.clone());
            }
        }
    }

    // 5. Acknowledgement order: the fixture call returns only after the relay answered.
    if caps.text.is_some() {
        relay.delay_ms.store(800, Ordering::SeqCst);
        let started = std::time::Instant::now();
        let r = driver.request("test.simulateInbound", json!({"fixture": "text"})).await;
        relay.delay_ms.store(0, Ordering::SeqCst);
        let waited = started.elapsed() >= Duration::from_millis(750);
        report.check(
            "waits for the relay's answer before acknowledging",
            r.is_ok() && waited,
            format!("{:?}", started.elapsed()),
        );
        relay.take();
    }

    // 6. Capability honesty.
    let chat = chat.unwrap_or_else(|| "conformance-chat".into());
    let photo = dir.join("photo.png");
    let doc = dir.join("report.pdf");
    let sticker = dir.join("sticker.webp");
    let _ = std::fs::write(&photo, b"\x89PNG\r\n\x1a\n");
    let _ = std::fs::write(&doc, b"%PDF-1.4\n");
    let _ = std::fs::write(&sticker, b"RIFF\0\0\0\0WEBP");
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let questions = caps.questions.clone().unwrap_or_default();
    let commands: Vec<(&str, &str, bool, Value)> = vec![
        ("send.text", "text", caps.text.is_some(), json!({"chat": chat, "text": "conformance *text*"})),
        (
            "send.text",
            "reply",
            caps.reply == Some(true),
            json!({"chat": chat, "text": "reply", "replyTo": "1"}),
        ),
        (
            "send.text",
            "buttons",
            questions.buttons == Some(true),
            json!({"chat": chat, "text": "Pick one", "buttons": [[{"text": "Yes", "data": "a:0:0"}]]}),
        ),
        (
            "send.text",
            "forceReply",
            questions.force_reply == Some(true),
            json!({"chat": chat, "text": "Why?", "forceReply": {"placeholder": "because"}}),
        ),
        (
            "send.file",
            "photo",
            caps.files.as_ref().is_some_and(|f| f.photo),
            json!({"chat": chat, "path": s(&photo), "mime": "image/png", "name": "photo.png", "asPhoto": true}),
        ),
        (
            "send.file",
            "document",
            caps.files.as_ref().is_some_and(|f| f.document),
            json!({"chat": chat, "path": s(&doc), "mime": "application/pdf", "name": "report.pdf"}),
        ),
        (
            "send.poll",
            "polls",
            questions.polls.is_some(),
            json!({"chat": chat, "question": "Where?", "options": ["Here", "There"], "multi": false}),
        ),
        (
            "send.sticker",
            "stickers",
            caps.stickers.is_some_and(|d| d.out),
            json!({"chat": chat, "path": s(&sticker)}),
        ),
        (
            "send.location",
            "location",
            caps.location.is_some_and(|d| d.out),
            json!({"chat": chat, "latitude": 52.52, "longitude": 13.405, "name": "Cafe"}),
        ),
        (
            "send.contact",
            "contacts",
            caps.contacts.is_some_and(|d| d.out),
            json!({"chat": chat, "name": "Sam Example", "phone": "+15550001111"}),
        ),
        (
            "edit",
            "edit",
            caps.edit.is_some_and(|d| d.out),
            json!({"chat": chat, "messageId": "1", "text": "edited"}),
        ),
        ("delete", "delete", caps.delete.is_some_and(|d| d.out), json!({"chat": chat, "messageId": "1"})),
        (
            "react",
            "reactions",
            caps.reactions == Some(true),
            json!({"chat": chat, "messageId": "1", "emoji": "👍"}),
        ),
        ("typing", "typing", caps.typing.is_some(), json!({"chat": chat, "on": true})),
    ];
    for (method, capability, advertised, params) in commands {
        let p = validate(params_schema(method), &params);
        if let Err(e) = p {
            report.check(format!("{method} ({capability}): harness params"), false, e);
        }
        let r = driver.request(method, params).await;
        match (advertised, r) {
            (true, Ok(v)) => {
                let ok = validate(result_schema(method), &v);
                report.check(
                    format!("{method} ({capability}) succeeds"),
                    ok.is_ok(),
                    ok.err().unwrap_or_default(),
                );
            }
            (true, Err(e)) => report.check(format!("{method} ({capability}) succeeds"), false, e.to_string()),
            (false, Ok(_)) => report.check(
                format!("{method} ({capability}) is refused when not advertised"),
                false,
                "it succeeded",
            ),
            (false, Err(e)) => report.check(
                format!("{method} ({capability}) is refused when not advertised"),
                error_kind(&e) == "unsupported",
                error_kind(&e),
            ),
        }
    }
    if caps.typing.is_some() {
        let _ = driver.request("typing", json!({"chat": chat, "on": false})).await;
    }
    let unknown = driver.request("does.not.exist", json!({})).await;
    report.check(
        "unknown methods answer method-not-found",
        unknown
            .as_ref()
            .is_err_and(|e| e.kind == ErrorKind::MethodNotFound || e.kind == ErrorKind::Unsupported),
        unknown.err().map(|e| e.to_string()).unwrap_or_else(|| "it succeeded".into()),
    );

    // 7. Files.
    if caps.files.is_some() {
        let missing = dir.join("missing.pdf");
        let r = driver
            .request(
                "send.file",
                json!({"chat": chat, "path": s(&missing), "mime": "application/pdf", "name": "missing.pdf"}),
            )
            .await;
        report.check(
            "a missing file fails with notFound",
            r.as_ref().is_err_and(|e| e.kind == ErrorKind::NotFound),
            r.err().map(|e| error_kind(&e).to_string()).unwrap_or_else(|| "it succeeded".into()),
        );
    }
    let health = driver.request("health", json!({})).await;
    match health {
        Ok(v) => {
            let ok = validate(result_schema("health"), &v);
            report.check("health matches the schema", ok.is_ok(), ok.err().unwrap_or_default());
        }
        Err(e) => report.check("health answers", false, e.to_string()),
    }

    // 8. Every notification seen so far matches its schema.
    for m in relay.take() {
        if let Err(e) = validate(params_schema(&m.method), &m.params) {
            report.check(format!("{} matches the schema", m.method), false, e);
        }
    }

    // 9. Lifecycle.
    report.check(
        "stdout carries protocol messages only",
        driver.invalid_lines() == 0,
        format!("{} other line(s)", driver.invalid_lines()),
    );
    let (clean, detail) = stop_verdict(&driver.shutdown().await);
    report.check("shuts down within 5 s", clean, detail);

    // 10. Groups (1.1): a connector that advertises them forwards a group message once
    // `settings.groups` is on, marked with `group`.
    if caps.groups == Some(true) {
        let mut group: Option<String> = None;
        let relay = Relay::default();
        match new_driver(target, relay.clone()).await {
            Ok(mut d) => {
                let mut params = init_params(dir, PROTOCOL_VERSION, allowed.clone());
                params.settings["groups"] = json!("all");
                let started = d.initialize(params).await;
                let result = d.request("test.simulateInbound", json!({"fixture": "group"})).await;
                let got = relay.take();
                let inbound: Vec<&Received> = got.iter().filter(|r| r.method == "inbound").collect();
                let ok = started.is_ok()
                    && result.is_ok()
                    && inbound.len() == 1
                    && inbound[0].params.get("group").is_some_and(Value::is_object);
                report.check(
                    "with groups on, a group message is forwarded with `group`",
                    ok,
                    format!("{} inbound event(s)", inbound.len()),
                );
                if let Some(m) = inbound.first()
                    && let Err(e) = validate(params_schema("inbound"), &m.params)
                {
                    report.check("group inbound matches the schema", false, e);
                }
                group = inbound.first().and_then(|m| m.params["chat"].as_str()).map(String::from);
                if caps.leave_groups == Some(true) {
                    let chat = group.clone().unwrap_or_else(|| "conformance-group".into());
                    let leave = d.request("group.leave", json!({"chat": chat})).await;
                    report.check(
                        "group.leave (leaveGroups) succeeds",
                        leave.is_ok(),
                        leave.err().map(|e| e.to_string()).unwrap_or_default(),
                    );
                }
                let _ = d.shutdown().await;
            }
            Err(e) => report.check("connector starts with groups on", false, e),
        }
        // A connector may also have the `groupMention` fixture: the same group, with a message
        // that mentions the bot.
        if let Some(group) = group {
            mentions(target, init_params(dir, PROTOCOL_VERSION, allowed.clone()), &group, &mut report).await;
        }
    }
    let last = match target {
        Target::Command(cmd) => StdioDriver::spawn(cmd, None, Relay::default()).await.ok(),
        Target::External(e) => StdioDriver::spawn(&e.command, Some(e), Relay::default()).await.ok(),
        Target::Builtin(_) => None,
    };
    if let Some(mut d) = last {
        let _ = d.initialize(init_params(dir, PROTOCOL_VERSION, allowed.clone())).await;
        d.peer.close().await;
        let status = tokio::time::timeout(LIFECYCLE_TIMEOUT, d.child.wait()).await;
        let clean = matches!(&status, Ok(Ok(st)) if st.success());
        if status.is_err() {
            let _ = d.child.kill().await;
        }
        report.check("exits cleanly on EOF on stdin", clean, format!("{status:?}"));
    }
    report
}

/// With `groups = "mentions"`, a mention reaches the relay marked as one, and a message that
/// does not mention the bot is not.
async fn mentions(target: &Target, mut params: InitializeParams, group: &str, report: &mut Report) {
    let relay = Relay::default();
    let Ok(mut d) = new_driver(target, relay.clone()).await else { return };
    params.settings["groups"] = json!("mentions");
    params.settings["allowedGroups"] = json!([group]);
    if d.initialize(params).await.is_ok() {
        let marked = |got: &[Received]| {
            got.iter().filter(|r| r.method == "inbound" && r.params["mentioned"] == json!(true)).count()
        };
        match d.request("test.simulateInbound", json!({"fixture": "groupMention"})).await {
            // An optional fixture: older connectors do not know it.
            Err(e) if matches!(error_kind(&e), "unsupported" | "invalid" | "notFound") => {}
            r => {
                let n = marked(&relay.take());
                report.check(
                    "with groups = mentions, a mention is forwarded with `mentioned`",
                    r.is_ok() && n == 1,
                    format!("{n} mention(s)"),
                );
                let _ = d.request("test.simulateInbound", json!({"fixture": "group"})).await;
                let n = marked(&relay.take());
                report.check("a group message without a mention is not marked as one", n == 0, "");
            }
        }
    }
    let _ = d.shutdown().await;
}

/// Whether a driver's `shutdown` was a clean stop: answered and exited by itself in time. A
/// connector that had to be killed (`Ok(false)`) did not stop cleanly.
fn stop_verdict(stop: &Result<bool, String>) -> (bool, String) {
    match stop {
        Ok(true) => (true, String::new()),
        Ok(false) => (false, "did not exit within 5 s; killed".into()),
        Err(e) => (false, e.clone()),
    }
}

/// The check that fails when the connector answers with a protocol this relay does not speak.
pub const NEGOTIATES: &str = "negotiates protocol 1.x";

type InboundCheck = fn(&Value, &Path) -> Result<(), String>;

enum Expect {
    Inbound(InboundCheck),
    /// The same, but the connector may answer `unsupported`: its capabilities do not promise it.
    Optional(InboundCheck),
    Dropped,
    /// (1.2) Not forwarded, but told to the relay as a `stranger`.
    Stranger,
    Answer,
    Unsupported,
}

fn kind(v: &Value) -> &str {
    v.get("kind").and_then(Value::as_str).unwrap_or("")
}

/// Media must be stored inside the inbox, or left for `media.download` (`ref`), or carry an error.
fn media_ok(v: &Value, inbox: &Path) -> Result<(), String> {
    let Some(m) = v.get("media") else { return Err("no media".into()) };
    if let Some(p) = m.get("path").and_then(Value::as_str) {
        let p = Path::new(p);
        let inbox = inbox.canonicalize().unwrap_or_else(|_| inbox.to_path_buf());
        let file = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        if !file.starts_with(&inbox) {
            return Err(format!("media path {} is outside the inbox", p.display()));
        }
        return Ok(());
    }
    if m.get("ref").is_some() || m.get("error").is_some() {
        Ok(())
    } else {
        Err("media has no path, ref or error".into())
    }
}

fn fixtures_for(caps: &Capabilities) -> Vec<(&'static str, Expect)> {
    let q = caps.questions.clone().unwrap_or_default();
    let dir = |d: Option<relay_connector::Direction>| d.is_some_and(|d| d.inbound);
    let pick = |on: bool, e: Expect| if on { e } else { Expect::Unsupported };
    // What a text-only platform does not have.
    let promised =
        |on: bool, check: InboundCheck| if on { Expect::Inbound(check) } else { Expect::Optional(check) };
    let files = caps.files.is_some();
    vec![
        (
            "text",
            Expect::Inbound(|v, _| {
                if kind(v) == "text" && v["text"].as_str().is_some_and(|t| !t.is_empty()) {
                    Ok(())
                } else {
                    Err("expected kind text with text".into())
                }
            }),
        ),
        (
            "quote",
            promised(caps.reply == Some(true), |v, _| {
                if v.pointer("/quoted/id").is_some() { Ok(()) } else { Err("no quoted.id".into()) }
            }),
        ),
        (
            "voice",
            promised(caps.voice_in == Some(true), |v, inbox| {
                if kind(v) != "audio" || v.pointer("/media/voice") != Some(&json!(true)) {
                    return Err("expected kind audio with media.voice".into());
                }
                media_ok(v, inbox)
            }),
        ),
        (
            "photo",
            promised(files, |v, inbox| {
                if kind(v) == "image" { media_ok(v, inbox) } else { Err("expected kind image".into()) }
            }),
        ),
        (
            "document",
            promised(files, |v, inbox| {
                if kind(v) == "document" { media_ok(v, inbox) } else { Err("expected kind document".into()) }
            }),
        ),
        (
            "unsupported",
            promised(files, |v, _| {
                if v.pointer("/media/error").is_some() { Ok(()) } else { Err("expected media.error".into()) }
            }),
        ),
        ("notAllowed", if caps.strangers == Some(true) { Expect::Stranger } else { Expect::Dropped }),
        ("group", Expect::Dropped),
        (
            "sticker",
            pick(
                dir(caps.stickers),
                Expect::Inbound(|v, _| {
                    if kind(v) == "sticker" { Ok(()) } else { Err("expected kind sticker".into()) }
                }),
            ),
        ),
        (
            "location",
            pick(
                dir(caps.location),
                Expect::Inbound(|v, _| {
                    if v.pointer("/location/latitude").is_some() { Ok(()) } else { Err("no location".into()) }
                }),
            ),
        ),
        (
            "contact",
            pick(
                dir(caps.contacts),
                Expect::Inbound(|v, _| {
                    if v["contacts"].as_array().is_some_and(|c| !c.is_empty()) {
                        Ok(())
                    } else {
                        Err("no contacts".into())
                    }
                }),
            ),
        ),
        (
            "edit",
            pick(
                dir(caps.edit),
                Expect::Inbound(|v, _| {
                    if v["edited"] == json!(true) { Ok(()) } else { Err("expected edited: true".into()) }
                }),
            ),
        ),
        (
            "delete",
            pick(
                dir(caps.delete),
                Expect::Inbound(|v, _| {
                    if v["deleted"] == json!(true) { Ok(()) } else { Err("expected deleted: true".into()) }
                }),
            ),
        ),
        ("buttonTap", pick(q.buttons == Some(true), Expect::Answer)),
        ("pollVote", pick(q.polls.is_some(), Expect::Answer)),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_killed_connector_did_not_stop_cleanly() {
        assert_eq!(stop_verdict(&Ok(true)), (true, String::new()));
        let (clean, detail) = stop_verdict(&Ok(false));
        assert!(!clean, "a forced kill counted as a clean stop");
        assert!(detail.contains("killed"), "{detail}");
        assert_eq!(stop_verdict(&Err("exited with 2".into())), (false, "exited with 2".into()));
    }
}
