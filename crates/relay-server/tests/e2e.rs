//! The whole relay against a fake Orca webhook and a scripted connector: debounce into one POST,
//! the schema header and bearer token, sends with buttons, answers through the short batch,
//! history, auth, capability errors, the "not received" notice and the flush on shutdown.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use base64::{Engine, engine::general_purpose::STANDARD};
use relay_connector::{
    Answer, Capabilities, Command, CommandResult, Connector, ConnectorContext, ConnectorError, ConnectorInfo,
    Direction, EventSink, FileCaps, Inbound, InitializeResult, MessageKind, PollCaps, QuestionCaps, TextCaps,
    TypingCaps,
};
use relay_server::config::{ConnectorConfig, Env};
use relay_server::{ConnectorFactory, RunOptions};
use serde_json::{Value, json};

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

#[derive(Default)]
struct Mock {
    commands: Mutex<Vec<Command>>,
    /// A file send whose name ends like this fails with that error.
    file_error: Mutex<Option<(String, ConnectorError)>>,
    sink: Mutex<Option<EventSink>>,
    next: Mutex<u64>,
    starts: Mutex<usize>,
    stops: Mutex<usize>,
    /// The settings of the last start.
    settings: Mutex<Value>,
}

#[async_trait]
impl Connector for Mock {
    fn kind(&self) -> &str {
        "mock"
    }

    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError> {
        *self.sink.lock().unwrap() = Some(ctx.events.clone());
        let mut caps = Capabilities::default();
        caps.text = Some(TextCaps::new(20, "whatsapp"));
        caps.files = Some(FileCaps::new(1 << 20, true, true));
        caps.reply = Some(true);
        caps.reactions = Some(true);
        caps.typing = Some(TypingCaps::new("oneshot"));
        caps.edit = Some(Direction::new(true, true));
        let mut q = QuestionCaps::default();
        q.buttons = Some(true);
        q.polls = Some(PollCaps::new(10, true));
        q.force_reply = Some(true);
        caps.questions = Some(q);
        caps.leave_groups = Some(true);
        *self.starts.lock().unwrap() += 1;
        *self.settings.lock().unwrap() = ctx.params.settings.clone();
        let platform = if ctx.params.instance == "whatsapp" { "whatsapp" } else { "telegram" };
        Ok(InitializeResult::new(ConnectorInfo::new("mock", platform, "0"), caps))
    }

    async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        self.commands.lock().unwrap().push(command.clone());
        if let (Command::SendFile(f), Some((name, e))) = (&command, self.file_error.lock().unwrap().clone())
            && f.path.ends_with(&name)
        {
            return Err(e);
        }
        let mut n = self.next.lock().unwrap();
        *n += 1;
        Ok(match command {
            Command::SendPoll(_) => {
                CommandResult::Poll(relay_connector::PollSent::new((100 + *n).to_string(), "poll-1"))
            }
            Command::SendText(_) | Command::SendFile(_) => CommandResult::sent(Some((100 + *n).to_string())),
            _ => CommandResult::Empty,
        })
    }

    async fn shutdown(&self) -> Result<(), ConnectorError> {
        *self.stops.lock().unwrap() += 1;
        Ok(())
    }
}

impl Mock {
    /// Waits until it was started `n` times in all.
    async fn started(&self, n: usize) {
        for _ in 0..200 {
            if *self.starts.lock().unwrap() >= n {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("started {} time(s), not {n}", self.starts.lock().unwrap());
    }

    fn sink(&self) -> EventSink {
        self.sink.lock().unwrap().clone().expect("started")
    }

    fn texts(&self) -> Vec<String> {
        self.commands
            .lock()
            .unwrap()
            .iter()
            .filter_map(|c| match c {
                Command::SendText(t) => Some(t.text.clone()),
                _ => None,
            })
            .collect()
    }
}

/// One request as the fake webhook received it: headers and exact body.
type Received = (HeaderMap, Vec<u8>);

#[derive(Clone, Default)]
struct Hook {
    calls: Arc<Mutex<Vec<(HeaderMap, Value)>>>,
    /// Every request as received (headers and exact body), retries included.
    raw: Arc<Mutex<Vec<Received>>>,
    status: Arc<Mutex<u16>>,
    /// Answer 503 to this many requests first.
    fail_first: Arc<Mutex<u32>>,
    /// Answer with a 307 redirect to this URL.
    redirect: Arc<Mutex<Option<String>>>,
}

async fn hook(
    State(h): State<Hook>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    h.raw.lock().unwrap().push((headers.clone(), body.to_vec()));
    if let Some(to) = h.redirect.lock().unwrap().clone() {
        return (StatusCode::TEMPORARY_REDIRECT, [("location", to)]).into_response();
    }
    hook_status(&h, headers, &body).into_response()
}

fn hook_status(h: &Hook, headers: HeaderMap, body: &[u8]) -> StatusCode {
    {
        let mut fail = h.fail_first.lock().unwrap();
        if *fail > 0 {
            *fail -= 1;
            return StatusCode::SERVICE_UNAVAILABLE;
        }
    }
    h.calls.lock().unwrap().push((headers, serde_json::from_slice(body).unwrap()));
    StatusCode::from_u16(*h.status.lock().unwrap()).unwrap()
}

async fn start_hook() -> (String, Hook) {
    let h = Hook::default();
    *h.status.lock().unwrap() = 200;
    let app = axum::Router::new().route("/hook", post(hook)).with_state(h.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}/hook"), h)
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

struct Relay {
    base: String,
    mock: Arc<Mock>,
    hook: Hook,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    done: tokio::task::JoinHandle<anyhow::Result<relay_server::Exit>>,
    dir: std::path::PathBuf,
}

async fn start_relay(name: &str) -> Relay {
    start_relay_with(name, &[]).await
}

async fn start_relay_with(name: &str, extra: &[(&str, &str)]) -> Relay {
    start_relay_in(name, extra, true).await
}

/// `fresh: false` keeps the state folder of an earlier relay of the same name (a restart).
async fn start_relay_in(name: &str, extra: &[(&str, &str)], fresh: bool) -> Relay {
    start_relay_full(name, extra, fresh, json!({"allowed": ["42"]})).await
}

/// `settings` are the scripted connector's.
async fn start_relay_full(name: &str, extra: &[(&str, &str)], fresh: bool, settings: Value) -> Relay {
    start_relay_tweaked(name, extra, fresh, settings, |_| {}).await
}

async fn start_relay_tweaked(
    name: &str,
    extra: &[(&str, &str)],
    fresh: bool,
    settings: Value,
    tweak: impl FnOnce(&mut relay_server::config::Config),
) -> Relay {
    let (url, hook) = start_hook().await;
    let port = free_port();
    let dir = std::env::temp_dir().join(format!("relay-e2e-{name}-{}", std::process::id()));
    if fresh {
        let _ = std::fs::remove_dir_all(&dir);
    }
    let env: Env = [
        ("RELAY_PORT", port.to_string()),
        ("RELAY_STATE_DIR", dir.to_string_lossy().into_owned()),
        ("RELAY_API_TOKEN", TOKEN.into()),
        ("RELAY_WEBHOOK_URL", url),
        ("RELAY_WEBHOOK_TOKEN", "hook-secret".into()),
        ("RELAY_DEBOUNCE_MS", "300".into()),
        ("RELAY_DEBOUNCE_MAX_WAIT_MS", "3000".into()),
        ("RELAY_ANSWER_DEBOUNCE_MS", "100".into()),
        ("RELAY_ANSWER_DEBOUNCE_MAX_WAIT_MS", "1000".into()),
        ("RELAY_TRANSCRIPT_ECHO", "false".into()),
    ]
    .into_iter()
    .chain(extra.iter().map(|(k, v)| (*k, v.to_string())))
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let mut config = relay_server::config::load(None, &env, &dir).unwrap();
    config.connectors.push(ConnectorConfig {
        id: "telegram".into(),
        kind: "telegram".into(),
        channel: "telegram".into(),
        command: vec![],
        settings,
        enabled: true,
        ..Default::default()
    });
    tweak(&mut config);
    let mock = Arc::new(Mock::default());
    let m = mock.clone();
    let factory: ConnectorFactory = Arc::new(move |_c| Some(m.clone() as Arc<dyn Connector>));
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory, legacy_telegram: None, discovery: None },
        async move {
            let _ = stopped.await;
        },
    ));
    let base = format!("http://127.0.0.1:{port}");
    for _ in 0..100 {
        if reqwest::get(format!("{base}/healthz")).await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Relay { base, mock, hook, stop: Some(stop), done, dir }
}

impl Relay {
    async fn api(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let client = reqwest::Client::new();
        let req = if method == "GET" {
            client.get(format!("{}{path}", self.base))
        } else {
            client.post(format!("{}{path}", self.base))
        };
        let req = req.bearer_auth(TOKEN);
        let req = if let Some(b) = body { req.json(&b) } else { req };
        let res = req.send().await.unwrap();
        (res.status().as_u16(), res.json().await.unwrap_or(Value::Null))
    }

    async fn wait_hook(&self, n: usize) -> Vec<(HeaderMap, Value)> {
        for _ in 0..100 {
            if self.hook.calls.lock().unwrap().len() >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        self.hook.calls.lock().unwrap().clone()
    }

    async fn stop(mut self) {
        let _ = self.stop.take().unwrap().send(());
        self.done.await.unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&self.dir);
    }

    /// Stops and keeps the state folder for a restart.
    async fn halt(mut self) -> std::path::PathBuf {
        let _ = self.stop.take().unwrap().send(());
        self.done.await.unwrap().unwrap();
        self.dir.clone()
    }
}

fn inbound(id: &str, text: &str) -> Inbound {
    let mut m = Inbound::new(id, "42", "42", 1_700_000_000);
    m.text = text.into();
    m.kind = MessageKind::Text;
    m.sender_name = Some("Ana".into());
    m
}

#[tokio::test(flavor = "multi_thread")]
async fn forwards_a_burst_as_one_post_and_answers_through_the_api() {
    // Long enough for a loaded machine to hand over both messages within one batch.
    let relay = start_relay_with("burst", &[("RELAY_DEBOUNCE_MS", "2000")]).await;
    let sink = relay.mock.sink();
    sink.inbound(inbound("1", "first")).await.unwrap();
    sink.inbound(inbound("2", "second")).await.unwrap();
    // A sender outside the allowlist is refused by the relay itself.
    let mut stranger = inbound("3", "let me in");
    stranger.sender = "7".into();
    assert!(sink.inbound(stranger).await.is_err());

    let calls = relay.wait_hook(1).await;
    assert_eq!(calls.len(), 1);
    // The platform delivers message 2 again after it went out: nothing is stored or sent again.
    sink.inbound(inbound("2", "second")).await.unwrap();
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(relay.hook.calls.lock().unwrap().len(), 1);
    // The batch's own row is removed once its POST returned (later on a loaded machine); a
    // re-buffered redelivery would stay for good.
    let store = relay_store::Store::open(&relay.dir.join("relay.db")).unwrap();
    for _ in 0..100 {
        if store.buffered().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(store.buffered().unwrap().is_empty(), "a redelivery would be replayed on restart");
    drop(store);
    let (headers, body) = &calls[0];
    assert_eq!(headers["x-relay-schema"], "1");
    assert_eq!(headers["authorization"], "Bearer hook-secret");
    assert_eq!(body["text"], "first\nsecond");
    assert_eq!(body["messageId"], "2");
    assert_eq!(body["fromName"], "Ana");
    assert_eq!(body["messages"].as_array().unwrap().len(), 2);

    // Send a question with buttons; the text is chunked at the connector's 20 characters.
    let (status, sent) = relay
        .api("POST", "/v1/send", Some(json!({"channel": "telegram", "chatId": "42", "text": "Two questions for you now", "replyTo": "2", "buttons": {"questions": "Merge?:Yes*|No;Deploy?:Now*|Later", "allRecommended": true}})))
        .await;
    assert_eq!(status, 200, "{sent}");
    assert_eq!(sent["ok"], true);
    let ids = sent["messageIds"].as_array().unwrap().clone();
    assert!(ids.len() >= 2);
    let question_id = ids.last().unwrap().as_str().unwrap().to_string();
    {
        let commands = relay.mock.commands.lock().unwrap();
        let texts: Vec<&relay_connector::SendText> = commands
            .iter()
            .filter_map(|c| if let Command::SendText(t) = c { Some(t) } else { None })
            .collect();
        assert_eq!(texts[0].reply_to.as_deref(), Some("2"));
        assert!(texts[1..].iter().all(|t| t.reply_to.is_none()));
        assert!(texts.last().unwrap().buttons.as_ref().unwrap().last().unwrap()[0].data == "a:all");
    }

    // The owner taps "all recommended": toast, edited question, and one webhook POST.
    let mut tap = Answer::default();
    tap.chat = Some("42".into());
    tap.sender = "42".into();
    tap.message_id = Some(question_id.clone());
    tap.data = Some("a:all".into());
    let result = sink.answer(tap.clone()).await.unwrap();
    assert_eq!(result.toast.as_deref(), Some("✅"));
    assert!(result.edit.unwrap().buttons.is_empty());
    assert_eq!(sink.answer(tap).await.unwrap().toast.as_deref(), Some("Already answered."));
    let calls = relay.wait_hook(2).await;
    let answer = &calls[1].1;
    assert_eq!(answer["messageId"], question_id.as_str());
    assert_eq!(answer["answers"].as_array().unwrap().len(), 2);
    assert_eq!(answer["quoted"]["from"], "bot");

    // History, the /internal alias and auth.
    let (status, history) =
        relay.api("GET", "/internal/history?channel=telegram&chatId=42&limit=50", None).await;
    assert_eq!(status, 200);
    let messages = history["messages"].as_array().unwrap();
    assert!(messages.iter().any(|m| m["from"] == "bot" && m["direction"] == "out"));
    assert!(messages.iter().any(|m| m["from"] == "owner" && m["text"] == "first"));
    let res =
        reqwest::Client::new().post(format!("{}/v1/send", relay.base)).json(&json!({})).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 403);

    // Capabilities: no stickers on this connector; unknown channels; validation messages.
    let (status, err) = relay
        .api("POST", "/v1/send", Some(json!({"channel": "telegram", "chatId": "42", "sticker": "CAAC"})))
        .await;
    assert_eq!((status, err["error"].as_str().unwrap()), (400, "unsupported: stickers on telegram (mock)"));
    let (status, err) = relay
        .api("POST", "/v1/send", Some(json!({"channel": "whatsapp", "chatId": "x", "text": "hi"})))
        .await;
    assert_eq!(status, 400);
    assert!(err["error"].as_str().unwrap().starts_with("whatsapp is disabled"));
    let (status, err) =
        relay.api("POST", "/v1/send", Some(json!({"channel": "telegram", "chatId": "42"}))).await;
    assert_eq!((status, err["error"].as_str().unwrap()), (400, "text or files is required"));
    let (status, _) = relay
        .api(
            "POST",
            "/v1/react",
            Some(json!({"channel": "telegram", "chatId": "42", "messageId": "1", "emoji": "👍"})),
        )
        .await;
    assert_eq!(status, 200);
    let (status, _) = relay
        .api(
            "POST",
            "/v1/edit",
            Some(json!({"channel": "telegram", "chatId": "42", "messageId": "101", "text": "fixed"})),
        )
        .await;
    assert_eq!(status, 200);
    let (status, err) = relay
        .api("POST", "/v1/delete", Some(json!({"channel": "telegram", "chatId": "42", "messageId": "101"})))
        .await;
    assert_eq!((status, err["error"].as_str().unwrap()), (400, "unsupported: delete on telegram (mock)"));
    let (status, status_body) = relay.api("GET", "/v1/status", None).await;
    assert_eq!(status, 200);
    assert_eq!(status_body["connectors"][0]["started"], true);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn tells_the_owner_when_the_webhook_refuses_and_flushes_on_shutdown() {
    let relay = start_relay("refused").await;
    *relay.hook.status.lock().unwrap() = 400;
    relay.mock.sink().inbound(inbound("1", "hello?")).await.unwrap();
    relay.wait_hook(1).await;
    for _ in 0..50 {
        if relay.mock.texts().iter().any(|t| t.contains("did not receive this message")) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        relay.mock.texts().iter().any(|t| t.contains("⚠️ The bot did not receive this message")),
        "{:?}",
        relay.mock.texts()
    );

    // A message still waiting in its batch goes out when the relay stops.
    *relay.hook.status.lock().unwrap() = 200;
    relay.mock.sink().inbound(inbound("2", "last words")).await.unwrap();
    let hook = relay.hook.clone();
    relay.stop().await;
    let calls = hook.calls.lock().unwrap().clone();
    assert_eq!(calls.last().unwrap().1["text"], "last words");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_relay_behind_a_local_proxy_restricts_files_too() {
    // Loopback, but bots come through a reverse proxy or SSH tunnel: public_url says so.
    for (name, extra) in [
        ("proxy", ("RELAY_PUBLIC_URL", "https://relay.example.test")),
        ("restricted", ("RELAY_RESTRICT_FILES", "true")),
    ] {
        let relay = start_relay_with(name, &[extra]).await;
        let outside = relay.dir.join("outside.txt");
        std::fs::write(&outside, b"not for remote bots").unwrap();
        let send = |path: String| {
            relay.api(
                "POST",
                "/v1/send",
                Some(json!({"channel": "telegram", "chatId": "42", "files": [path]})),
            )
        };
        let (status, err) = send(outside.to_string_lossy().into_owned()).await;
        assert_eq!(status, 400, "{name}: {err}");
        assert!(err["error"].as_str().unwrap().starts_with("not allowed:"), "{name}: {err}");
        // A path that does not resolve is refused as well (fail closed).
        let (status, _) =
            send(relay.dir.join("inbox").join("missing.txt").to_string_lossy().into_owned()).await;
        assert_eq!(status, 400, "{name}");
        // A received file is fine, and the connector gets its resolved path.
        let inbox = relay.dir.join("inbox");
        std::fs::create_dir_all(&inbox).unwrap();
        std::fs::write(inbox.join("photo.jpg"), b"jpeg").unwrap();
        let spelled = inbox.join(".").join("photo.jpg");
        let (status, body) = send(spelled.to_string_lossy().into_owned()).await;
        assert_eq!(status, 200, "{name}: {body}");
        let sent = relay.mock.commands.lock().unwrap().iter().rev().find_map(|c| match c {
            Command::SendFile(f) => Some(f.path.clone()),
            _ => None,
        });
        let expected = std::fs::canonicalize(inbox.join("photo.jpg")).unwrap();
        assert_eq!(sent.as_deref(), Some(expected.to_string_lossy().as_ref()), "{name}");
        relay.stop().await;
    }
    // With send folders, a refusal names them, so the bot knows where to put the file; the folder
    // may be made after the relay started.
    let outbox =
        std::env::temp_dir().join(format!("orca-relay-outbox-{}", std::process::id())).join("outbox");
    let named = outbox.to_string_lossy().into_owned();
    let relay =
        start_relay_with("outbox", &[("RELAY_RESTRICT_FILES", "true"), ("RELAY_SEND_DIRS", &named)]).await;
    let outside = relay.dir.join("report.txt");
    std::fs::write(&outside, b"a report").unwrap();
    let send = |path: &std::path::Path| {
        let body = json!({"channel": "telegram", "chatId": "42", "files": [path.to_string_lossy()]});
        relay.api("POST", "/v1/send", Some(body))
    };
    let (status, err) = send(&outside).await;
    let text = err["error"].as_str().unwrap_or_default();
    assert_eq!(status, 400, "{err}");
    assert!(
        text.starts_with("not allowed:") && text.contains(&named) && text.contains("Copy the file there"),
        "{text}"
    );
    std::fs::create_dir_all(&outbox).unwrap();
    std::fs::copy(&outside, outbox.join("report.txt")).unwrap();
    let (status, body) = send(&outbox.join("report.txt")).await;
    assert_eq!(status, 200, "{body}");
    let (status, _) = send(&outbox.join("..").join("missing.txt")).await;
    assert_eq!(status, 400);
    relay.stop().await;
    let _ = std::fs::remove_dir_all(outbox.parent().unwrap());

    // A local relay without public_url keeps accepting any path for local bots.
    let relay = start_relay("local-paths").await;
    let outside = relay.dir.join("outside.txt");
    std::fs::write(&outside, b"local bot file").unwrap();
    let (status, body) = relay
        .api(
            "POST",
            "/v1/send",
            Some(json!({"channel": "telegram", "chatId": "42", "files": [outside.to_string_lossy()]})),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_remote_bot_sends_only_uploads_and_uploads_do_not_linger() {
    // Listening on all interfaces: the relay is for bots on other machines.
    let relay =
        start_relay_with("remote", &[("RELAY_HOST", "0.0.0.0"), ("RELAY_ALLOW_NON_LOOPBACK", "true")]).await;
    let outside = relay.dir.join("outside.txt");
    std::fs::write(&outside, b"not for remote bots").unwrap();
    let (status, err) = relay
        .api(
            "POST",
            "/v1/send",
            Some(json!({"channel": "telegram", "chatId": "42", "files": [outside.to_string_lossy()]})),
        )
        .await;
    assert_eq!(status, 400, "{err}");
    assert!(err["error"].as_str().unwrap().starts_with("not allowed:"), "{err}");

    // Two uploads of the same name at the same time each get their own file.
    let upload = |content: &'static [u8]| {
        let form = reqwest::multipart::Form::new()
            .text("request", json!({"channel": "telegram", "chatId": "42"}).to_string())
            .part("file", reqwest::multipart::Part::bytes(content).file_name("same.pdf"));
        reqwest::Client::new()
            .post(format!("{}/v1/send", relay.base))
            .bearer_auth(TOKEN)
            .multipart(form)
            .send()
    };
    let (a, b) = tokio::join!(upload(b"first"), upload(b"second"));
    assert_eq!((a.unwrap().status().as_u16(), b.unwrap().status().as_u16()), (200, 200));
    let sent: Vec<String> = relay
        .mock
        .commands
        .lock()
        .unwrap()
        .iter()
        .filter_map(|c| if let Command::SendFile(f) = c { Some(f.path.clone()) } else { None })
        .collect();
    assert_eq!(sent.len(), 2);
    assert_ne!(sent[0], sent[1]);

    // A field named `sticker` becomes the sticker (this connector has none: refused as such).
    let form = reqwest::multipart::Form::new()
        .text("request", json!({"channel": "telegram", "chatId": "42"}).to_string())
        .part("sticker", reqwest::multipart::Part::bytes(&b"RIFF"[..]).file_name("s.webp"));
    let res = reqwest::Client::new()
        .post(format!("{}/v1/send", relay.base))
        .bearer_auth(TOKEN)
        .multipart(form)
        .send()
        .await
        .unwrap();
    let err: Value = res.json().await.unwrap();
    assert_eq!(err["error"], "unsupported: stickers on telegram (mock)", "{err}");

    // A malformed upload leaves nothing behind, nor does a refused one; the files that were sent
    // stay, because the history points at them.
    let form = reqwest::multipart::Form::new()
        .part("file", reqwest::multipart::Part::bytes(&b"x"[..]).file_name("x.bin"));
    let res = reqwest::Client::new()
        .post(format!("{}/v1/send", relay.base))
        .bearer_auth(TOKEN)
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 400);
    let uploads = relay.dir.join("uploads");
    let left = std::fs::read_dir(&uploads).map(|d| d.count()).unwrap_or(0);
    assert_eq!(left, 2, "the two sent uploads are kept, the refused ones are not");
    let (_, history) = relay.api("GET", "/v1/history?channel=telegram&chatId=42&limit=50", None).await;
    let files: Vec<String> = history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|m| m["attachments"].as_array().cloned().unwrap_or_default())
        .filter_map(|a| a.as_str().map(String::from))
        .collect();
    assert_eq!(files.len(), 2, "{history}");
    for f in &files {
        assert!(std::path::Path::new(f).is_file(), "history points at a removed upload: {f}");
    }
    relay.stop().await;
}

/// Uploads the files as one multipart send; the answer's status and the upload files left.
async fn upload_files(relay: &Relay, files: &[(&'static str, &'static [u8])]) -> (u16, Vec<String>) {
    let mut form = reqwest::multipart::Form::new()
        .text("request", json!({"channel": "telegram", "chatId": "42"}).to_string());
    for (name, bytes) in files {
        form = form.part("file", reqwest::multipart::Part::bytes(*bytes).file_name(*name));
    }
    let res = reqwest::Client::new()
        .post(format!("{}/v1/send", relay.base))
        .bearer_auth(TOKEN)
        .multipart(form)
        .send()
        .await
        .unwrap();
    let mut left = Vec::new();
    for dir in std::fs::read_dir(relay.dir.join("uploads")).into_iter().flatten().flatten() {
        for sub in std::fs::read_dir(dir.path()).into_iter().flatten().flatten() {
            for f in std::fs::read_dir(sub.path()).into_iter().flatten().flatten() {
                left.push(f.file_name().to_string_lossy().into_owned());
            }
        }
    }
    (res.status().as_u16(), left)
}

#[tokio::test(flavor = "multi_thread")]
async fn uploads_keep_exactly_the_files_that_were_sent() {
    let relay = start_relay("upload-outcome").await;
    // The platform takes the first file and refuses the second (a client error: 400).
    *relay.mock.file_error.lock().unwrap() = Some(("b.pdf".into(), ConnectorError::too_large("too big")));
    let (status, left) = upload_files(&relay, &[("a.pdf", b"first"), ("b.pdf", b"second")]).await;
    assert_eq!(status, 400);
    assert_eq!(left, vec!["a.pdf"], "the sent file must stay, the refused one go");
    // Nothing goes out at all (a channel failure: 502): nothing stays.
    let _ = std::fs::remove_dir_all(relay.dir.join("uploads"));
    *relay.mock.file_error.lock().unwrap() = Some(("c.pdf".into(), ConnectorError::failed("down")));
    let (status, left) = upload_files(&relay, &[("c.pdf", b"third")]).await;
    assert_eq!(status, 502);
    assert!(left.is_empty(), "{left:?}");
    let folders = std::fs::read_dir(relay.dir.join("uploads")).map(|d| d.count()).unwrap_or(0);
    assert_eq!(folders, 0, "an upload folder with nothing sent stayed");
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn answers_use_the_configured_bot_label() {
    let relay = start_relay_with("labels", &[("RELAY_WEBHOOK_BOT_LABEL", "nova")]).await;
    let (status, sent) = relay
        .api(
            "POST",
            "/v1/send",
            Some(json!({"channel": "telegram", "chatId": "42", "text": "Deploy?", "buttons": "Yes*|No"})),
        )
        .await;
    assert_eq!(status, 200, "{sent}");
    let mut tap = Answer::default();
    tap.chat = Some("42".into());
    tap.sender = "42".into();
    tap.message_id = Some(sent["messageId"].as_str().unwrap().into());
    tap.data = Some("a:0:0".into());
    relay.mock.sink().answer(tap).await.unwrap();
    let calls = relay.wait_hook(1).await;
    assert_eq!(calls[0].1["quoted"]["from"], "nova");
    relay.stop().await;
}

/// Sends one message with three questions and returns its id.
async fn send_three_questions(relay: &Relay) -> String {
    let buttons = "One?:A|B;Two?:C|D;Three?:E|F";
    let body = json!({"channel": "telegram", "chatId": "42", "text": "Three questions", "buttons": buttons});
    let (status, sent) = relay.api("POST", "/v1/send", Some(body)).await;
    assert_eq!(status, 200, "{sent}");
    sent["messageIds"].as_array().unwrap().last().unwrap().as_str().unwrap().to_string()
}

async fn tap(relay: &Relay, message_id: &str, data: &str) {
    let mut tap = Answer::default();
    tap.chat = Some("42".into());
    tap.sender = "42".into();
    tap.message_id = Some(message_id.into());
    tap.data = Some(data.into());
    assert!(relay.mock.sink().answer(tap).await.unwrap().toast.unwrap().starts_with('✅'));
}

/// The options chosen in a list of `answers`.
fn chosen(answers: &Value) -> Vec<&str> {
    answers.as_array().unwrap().iter().map(|a| a["options"][0].as_str().unwrap()).collect()
}

fn event_id(body: &Value) -> &str {
    let id = body["eventId"].as_str().expect("eventId");
    assert!(id.starts_with("msg_"), "{id}");
    id
}

#[tokio::test(flavor = "multi_thread")]
async fn taps_on_one_message_in_separate_calls_have_their_own_event_ids() {
    let relay = start_relay("taps-apart").await;
    let question = send_three_questions(&relay).await;
    for (n, data) in ["a:0:0", "a:1:1", "a:2:0"].into_iter().enumerate() {
        tap(&relay, &question, data).await;
        assert_eq!(relay.wait_hook(n + 1).await.len(), n + 1);
    }
    let calls = relay.wait_hook(3).await;
    let mut ids: Vec<&str> = calls.iter().map(|(_, body)| event_id(body)).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), 3, "calls shared an eventId");
    for ((_, body), option) in calls.iter().zip(["A", "D", "E"]) {
        // The question message stays what replies and reactions point at.
        assert_eq!(body["messageId"], question.as_str());
        assert_eq!(body["replyTo"], question.as_str());
        assert_eq!(chosen(&body["answers"]), [option]);
    }
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn taps_within_one_batch_are_all_listed_in_one_call() {
    // A wide window, so a loaded machine still sees the three taps as one batch.
    let relay = start_relay_with("taps-batch", &[("RELAY_ANSWER_DEBOUNCE_MS", "800")]).await;
    let question = send_three_questions(&relay).await;
    for data in ["a:0:0", "a:1:1", "a:2:0"] {
        tap(&relay, &question, data).await;
    }
    let calls = relay.wait_hook(1).await;
    let body = &calls[0].1;
    event_id(body);
    assert_eq!(chosen(&body["answers"]), ["A", "D", "E"]);
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 3);
    for (message, option) in messages.iter().zip(["A", "D", "E"]) {
        assert_eq!(chosen(&message["answers"]), [option]);
        assert!(message.get("eventId").is_none(), "the id belongs to the call");
    }
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_retried_delivery_keeps_its_event_id() {
    let relay = start_relay("event-retry").await;
    let question = send_three_questions(&relay).await;
    *relay.hook.fail_first.lock().unwrap() = 1;
    tap(&relay, &question, "a:0:0").await;
    let calls = relay.wait_hook(1).await;
    let raw = relay.hook.raw.lock().unwrap().clone();
    assert_eq!(raw.len(), 2, "one refused attempt and its retry");
    assert_eq!(raw[0].1, raw[1].1, "a retry sends the same body");
    // The same id without a signing key, when no `webhook-id` header goes along.
    assert!(raw[0].0.get("webhook-id").is_none());
    let first = event_id(&calls[0].1).to_string();
    tap(&relay, &question, "a:1:0").await;
    assert_ne!(event_id(&relay.wait_hook(2).await[1].1), first);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn ordinary_messages_have_an_event_id_too() {
    let relay = start_relay("event-message").await;
    relay.mock.sink().inbound(inbound("1", "hello")).await.unwrap();
    relay.wait_hook(1).await;
    relay.mock.sink().inbound(inbound("2", "again")).await.unwrap();
    let calls = relay.wait_hook(2).await;
    assert_ne!(event_id(&calls[0].1), event_id(&calls[1].1));
    assert_eq!((&calls[0].1["messageId"], &calls[1].1["messageId"]), (&json!("1"), &json!("2")));
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn quoted_attachments_get_download_urls_for_remote_bots() {
    let relay = start_relay_with("urls", &[("RELAY_PUBLIC_URL", "http://relay.test:7780")]).await;
    let inbox = relay.dir.join("inbox");
    std::fs::create_dir_all(&inbox).unwrap();
    std::fs::write(inbox.join("photo.jpg"), b"jpeg").unwrap();
    let mut photo = inbound("1", "");
    photo.kind = MessageKind::Image;
    let mut media = relay_connector::Media::new("image/jpeg");
    media.path = Some(inbox.join("photo.jpg").to_string_lossy().into_owned());
    photo.media = Some(media);
    relay.mock.sink().inbound(photo).await.unwrap();
    relay.wait_hook(1).await;
    // The fake webhook sees the request before the relay records it in history.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (_, history) = relay.api("GET", "/v1/history?channel=telegram&chatId=42", None).await;
            if history["messages"][0]["messageId"] == "1" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("the photo reached relay history");
    // The owner quotes the bare photo: its file comes from the history, with a URL.
    let mut reply = inbound("2", "this one");
    reply.quoted = Some(relay_connector::Quoted::new("1"));
    relay.mock.sink().inbound(reply).await.unwrap();
    let calls = relay.wait_hook(2).await;
    let quoted = &calls[1].1["quoted"]["attachments"][0];
    assert!(quoted["url"].as_str().unwrap().starts_with("http://relay.test:7780/v1/files/"), "{quoted}");
    assert!(calls[0].1["attachments"][0]["url"].is_string());
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replayed_voice_note_is_not_echoed_twice() {
    let relay = start_relay_with(
        "echo",
        &[("RELAY_TRANSCRIPT_ECHO", "true"), ("RELAY_WHISPER_BIN", "/nonexistent/whisper-cli")],
    )
    .await;
    let inbox = relay.dir.join("inbox");
    std::fs::create_dir_all(&inbox).unwrap();
    let voice = |id: &str| {
        let path = inbox.join(format!("{id}.oga"));
        std::fs::write(&path, b"ogg").unwrap();
        let mut m = inbound(id, "");
        m.kind = MessageKind::Audio;
        let mut media = relay_connector::Media::new("audio/ogg");
        media.path = Some(path.to_string_lossy().into_owned());
        m.media = Some(media);
        m
    };
    // Voice note 5 was echoed before a crash; its replay must not echo it again.
    let store = relay_store::Store::open(&relay.dir.join("relay.db")).unwrap();
    store.record(&relay_core::history::HistoryRecord {
        channel: "telegram".into(),
        chat_id: "42".into(),
        message_id: Some("99".into()),
        direction: relay_core::history::Direction::Out,
        from: "relay".into(),
        text: "⚠️ Voice note not transcribed: x".into(),
        reply_to: Some("5".into()),
        ..Default::default()
    });
    relay.mock.sink().inbound(voice("5")).await.unwrap();
    relay.wait_hook(1).await;
    assert!(relay.mock.texts().is_empty(), "echoed again: {:?}", relay.mock.texts());
    // A new voice note still gets its echo.
    relay.mock.sink().inbound(voice("6")).await.unwrap();
    let calls = relay.wait_hook(2).await;
    assert_eq!(calls.len(), 2);
    assert_eq!(relay.mock.texts().len(), 1, "{:?}", relay.mock.texts());
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn skipping_transcription_keeps_voice_attachment_without_a_failure_or_echo() {
    let relay = start_relay_with(
        "transcription-off",
        &[("RELAY_TRANSCRIPTION_ENABLED", "false"), ("RELAY_TRANSCRIPT_ECHO", "true")],
    )
    .await;
    let path = relay.dir.join("inbox").join("fixture.oga");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, b"synthetic audio fixture").unwrap();
    let mut message = inbound("skip-audio", "");
    message.kind = MessageKind::Audio;
    let mut media = relay_connector::Media::new("audio/ogg");
    media.path = Some(path.to_string_lossy().into_owned());
    message.media = Some(media);
    relay.mock.sink().inbound(message).await.unwrap();
    let calls = relay.wait_hook(1).await;
    assert_eq!(calls[0].1["attachments"].as_array().unwrap().len(), 1);
    assert!(calls[0].1["transcript"].is_null());
    assert!(calls[0].1["mediaError"].is_null());
    assert!(relay.mock.texts().is_empty());
    relay.stop().await;
}

fn signing_key_fixture() -> String {
    format!("whsec_{}", STANDARD.encode(b"relay webhook e2e test key"))
}

#[tokio::test(flavor = "multi_thread")]
async fn signs_every_attempt_with_one_id_per_call() {
    let secret = signing_key_fixture();
    let relay = start_relay_with("signed", &[("RELAY_WEBHOOK_SIGNING_KEY", secret.as_str())]).await;
    *relay.hook.fail_first.lock().unwrap() = 1;
    relay.mock.sink().inbound(inbound("1", "hello")).await.unwrap();
    for _ in 0..100 {
        if !relay.hook.calls.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let raw = relay.hook.raw.lock().unwrap().clone();
    assert_eq!(raw.len(), 2, "one refused attempt and its retry");
    let key = relay_server::signing::SigningKey::parse(&secret).unwrap();
    let header = |h: &HeaderMap, k: &str| h.get(k).unwrap().to_str().unwrap().to_string();
    for (headers, body) in &raw {
        let id = header(headers, "webhook-id");
        let ts: i64 = header(headers, "webhook-timestamp").parse().unwrap();
        assert!(id.starts_with("msg_"), "{id}");
        assert!((relay_core::time::now_ms() / 1000 - ts).abs() < 60);
        assert_eq!(header(headers, "webhook-signature"), key.sign(&id, ts, body));
        assert_eq!(event_id(&serde_json::from_slice(body).unwrap()), id);
        // The bearer token still goes along.
        assert_eq!(header(headers, "authorization"), "Bearer hook-secret");
    }
    assert_eq!(header(&raw[0].0, "webhook-id"), header(&raw[1].0, "webhook-id"), "a retry keeps its id");
    relay.mock.sink().inbound(inbound("2", "again")).await.unwrap();
    let calls = relay.wait_hook(2).await;
    assert_ne!(
        header(&calls[0].0, "webhook-id"),
        header(&calls[1].0, "webhook-id"),
        "a new call gets a new id"
    );
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_batch_replayed_after_a_crash_keeps_its_webhook_id() {
    let secret = signing_key_fixture();
    let signed = [("RELAY_WEBHOOK_SIGNING_KEY", secret.as_str())];
    let relay = start_relay_in("replay-id", &signed, true).await;
    relay.mock.sink().inbound(inbound("1", "hello")).await.unwrap();
    let first = relay.wait_hook(1).await;
    let id = first[0].0["webhook-id"].to_str().unwrap().to_string();
    let dir = relay.halt().await;
    // The relay died after the POST was accepted and before its buffer row was removed.
    relay_store::Store::open(&dir.join("relay.db"))
        .unwrap()
        .buffer_add("telegram", &inbound("1", "hello"))
        .unwrap();
    let relay = start_relay_in("replay-id", &signed, false).await;
    let again = relay.wait_hook(1).await;
    assert_eq!(again.len(), 1, "the row was not replayed");
    assert_eq!(again[0].0["webhook-id"].to_str().unwrap(), id, "the replay got a new webhook-id");
    assert_eq!(event_id(&again[0].1), id);
    // A different message is a different call.
    relay.mock.sink().inbound(inbound("2", "other")).await.unwrap();
    let calls = relay.wait_hook(2).await;
    assert_ne!(calls[1].0["webhook-id"].to_str().unwrap(), id);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn two_installations_never_share_a_webhook_id() {
    let secret = signing_key_fixture();
    let signed = [("RELAY_WEBHOOK_SIGNING_KEY", secret.as_str())];
    let mut ids = Vec::new();
    for name in ["install-a", "install-b"] {
        let relay = start_relay_with(name, &signed).await;
        relay.mock.sink().inbound(inbound("1", "hello")).await.unwrap();
        let calls = relay.wait_hook(1).await;
        ids.push(calls[0].0["webhook-id"].to_str().unwrap().to_string());
        relay.stop().await;
    }
    assert_ne!(ids[0], ids[1], "the same message ids in two relays gave the same webhook-id");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_redirected_webhook_call_is_not_followed() {
    let secret = signing_key_fixture();
    let relay = start_relay_with("redirect", &[("RELAY_WEBHOOK_SIGNING_KEY", secret.as_str())]).await;
    let (elsewhere, other) = start_hook().await;
    *relay.hook.redirect.lock().unwrap() = Some(elsewhere);
    relay.mock.sink().inbound(inbound("1", "hello")).await.unwrap();
    for _ in 0..60 {
        if !relay.hook.raw.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!relay.hook.raw.lock().unwrap().is_empty());
    assert!(other.raw.lock().unwrap().is_empty(), "the signed call followed the redirect");
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn health_answers_local_clients_but_not_through_a_proxy() {
    let relay = start_relay("health").await;
    let get = |header: Option<(&'static str, &'static str)>| {
        let mut req = reqwest::Client::new().get(format!("{}/healthz", relay.base));
        if let Some((k, v)) = header {
            req = req.header(k, v);
        }
        req.send()
    };
    assert_eq!(get(None).await.unwrap().status().as_u16(), 200);
    // A reverse proxy on the same machine connects over loopback but says whom it forwards.
    for h in
        [("x-forwarded-for", "203.0.113.7"), ("forwarded", "for=203.0.113.7"), ("x-real-ip", "203.0.113.7")]
    {
        assert_eq!(get(Some(h)).await.unwrap().status().as_u16(), 404, "{}", h.0);
    }
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn unsigned_calls_carry_no_signature_headers() {
    let relay = start_relay("unsigned").await;
    relay.mock.sink().inbound(inbound("1", "hello")).await.unwrap();
    let calls = relay.wait_hook(1).await;
    assert!(calls[0].0.get("webhook-signature").is_none() && calls[0].0.get("webhook-id").is_none());
    relay.stop().await;
}

#[allow(dead_code)]
fn unused(_: HashMap<String, String>, _: SocketAddr) {}

#[tokio::test(flavor = "multi_thread")]
async fn a_shutdown_request_stops_the_relay_like_ctrl_c() {
    const ADMIN: &str = "fedcba9876543210fedcba9876543210";
    let relay = start_relay_with("shutdown", &[("RELAY_ADMIN_TOKEN", ADMIN)]).await;
    // The API token alone may not stop the relay once an admin token is set.
    let (status, _) = relay.api("POST", "/v1/shutdown", None).await;
    assert_eq!(status, 403);

    relay.mock.sink().inbound(inbound("1", "before the stop")).await.unwrap();
    let res = reqwest::Client::new()
        .post(format!("{}/v1/shutdown", relay.base))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);

    // It stops by itself, and the open batch goes out first.
    let mut relay = relay;
    tokio::time::timeout(Duration::from_secs(20), &mut relay.done).await.unwrap().unwrap().unwrap();
    let calls = relay.hook.calls.lock().unwrap().clone();
    assert_eq!(calls.last().unwrap().1["text"], "before the stop");
    assert!(reqwest::get(format!("{}/healthz", relay.base)).await.is_err());
    let _ = std::fs::remove_dir_all(&relay.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_admin_token_edits_connectors_in_relay_toml_and_only_they_restart() {
    const ADMIN: &str = "fedcba9876543210fedcba9876543210";
    const BOT_TOKEN: &str = "123456:ABCdefGHIjklMNOpqrSTUvwxYZ012345";
    let port = free_port();
    let dir = std::env::temp_dir().join(format!("relay-e2e-connectors-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("relay.toml");
    std::fs::write(
        &file,
        format!(
            "# kept comment\nstate_dir = \"state\"\n[api]\nlisten = \"127.0.0.1:{port}\"\ntoken = \"{TOKEN}\"\nadmin_token = \"{ADMIN}\"\n\n[[connector]]\nid = \"telegram\"\nkind = \"telegram\"\n[connector.settings]\ntoken = \"{BOT_TOKEN}\"\nallowed = [\"42\"]\n"
        ),
    )
    .unwrap();
    let config = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    let mock = Arc::new(Mock::default());
    let m = mock.clone();
    let factory: ConnectorFactory = Arc::new(move |_c| Some(m.clone() as Arc<dyn Connector>));
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory, legacy_telegram: None, discovery: None },
        std::future::pending(),
    ));
    let base = format!("http://127.0.0.1:{port}");
    for _ in 0..100 {
        if reqwest::get(format!("{base}/healthz")).await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let client = reqwest::Client::new();

    // The bot's own token can neither read nor change connectors.
    let res = client.get(format!("{base}/v1/connectors")).bearer_auth(TOKEN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 403);
    let res = client
        .put(format!("{base}/v1/connectors/telegram"))
        .bearer_auth(TOKEN)
        .json(&json!({"allowed": ["7"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 403);

    let res = client.get(format!("{base}/v1/connectors")).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let text = res.text().await.unwrap();
    assert!(!text.contains(BOT_TOKEN), "a secret went out");
    let list: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(list["editable"], true);
    assert!(list["transcription"]["modelFound"].is_boolean());
    assert!(list["transcription"].get("ffmpeg").is_none());
    // A test build is a local build; only the relay's own session learns its executable.
    assert_eq!(
        list["build"]["official"],
        option_env!("ORCA_RELAY_RELEASE").is_some_and(|r| !r.trim().is_empty())
    );
    assert!(list["build"].get("executable").is_none());
    let res = client
        .put(format!("{base}/v1/settings"))
        .bearer_auth(ADMIN)
        .json(&json!({"transcription": {"whisper": "/fixture/whisper-cli"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 403);
    let tg = &list["connectors"][0];
    assert_eq!(tg["preset"], "telegram");
    assert_eq!(tg["allowed"], json!(["42"]));
    assert_eq!(tg["secrets"]["token"], true);
    assert_eq!(tg["started"], true);

    // A bad edit is refused without echoing the value, and the file stays as it was.
    let before = std::fs::read_to_string(&file).unwrap();
    for body in [json!({"allowed": ["@someone"]}), json!({"token": 12345}), json!({"command": ["sh"]})] {
        let res = client
            .put(format!("{base}/v1/connectors/telegram"))
            .bearer_auth(ADMIN)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status().as_u16(), 400, "{body}");
        assert!(!res.text().await.unwrap().contains("12345"));
    }
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before);

    // A connector of your own runs a program: never added with the admin token.
    let res = client
        .put(format!("{base}/v1/connectors/signal"))
        .bearer_auth(ADMIN)
        .json(&json!({"channel": "signal", "command": ["sh", "-c", "id"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 400);
    assert!(res.text().await.unwrap().contains("relay's machine"));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before);

    let res = client
        .put(format!("{base}/v1/connectors/telegram"))
        .bearer_auth(ADMIN)
        .json(&json!({"allowed": ["42", "7"], "enabled": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);
    assert_eq!(res.json::<Value>().await.unwrap()["restarting"], false);
    mock.started(2).await;
    assert_eq!(*mock.stops.lock().unwrap(), 1, "the old one stopped first");
    assert_eq!(mock.settings.lock().unwrap()["allowed"], json!(["42", "7"]));
    // The new sender gets through, and the relay itself never went away.
    let mut m = inbound("new-1", "hello");
    (m.sender, m.chat) = ("7".into(), "7".into());
    assert!(mock.sink().inbound(m).await.unwrap().accepted);
    let after = std::fs::read_to_string(&file).unwrap();
    assert!(after.starts_with("# kept comment"));
    assert!(after.contains(BOT_TOKEN));
    let reloaded = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    assert_eq!(reloaded.connectors[0].allowed(), vec!["42", "7"]);

    // What the relay does by itself needs no new connection.
    let res = client
        .put(format!("{base}/v1/connectors/telegram"))
        .bearer_auth(ADMIN)
        .json(&json!({"autoLeave": true, "autoLeaveMinutes": 5}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let res = client.get(format!("{base}/v1/connectors")).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.json::<Value>().await.unwrap()["connectors"][0]["autoLeaveMinutes"], 5);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(*mock.starts.lock().unwrap(), 2);

    // Removing a connector: refused with the bot's token, then done with the admin token.
    let res =
        client.delete(format!("{base}/v1/connectors/telegram")).bearer_auth(TOKEN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 403);
    let res = client.delete(format!("{base}/v1/connectors/nope")).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 409);
    let res =
        client.delete(format!("{base}/v1/connectors/telegram")).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    for _ in 0..100 {
        if *mock.stops.lock().unwrap() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(*mock.stops.lock().unwrap(), 2);
    assert!(!done.is_finished());
    let after = std::fs::read_to_string(&file).unwrap();
    assert!(after.starts_with("# kept comment"));
    assert!(!after.contains("[[connector]]"), "{after}");
    let res = client.post(format!("{base}/v1/shutdown")).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let exit = tokio::time::timeout(Duration::from_secs(20), done).await.unwrap().unwrap().unwrap();
    assert_eq!(exit, relay_server::Exit::Stopped);
    let _ = std::fs::remove_dir_all(&dir);
}

fn factory_of(mock: &Arc<Mock>) -> ConnectorFactory {
    let m = mock.clone();
    Arc::new(move |_c| Some(m.clone() as Arc<dyn Connector>))
}

async fn discovered_relay(dir: &std::path::Path) -> String {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(files) = std::fs::read_dir(dir) {
                for file in
                    files.flatten().filter(|file| file.path().extension().is_some_and(|ext| ext == "json"))
                {
                    let value = std::fs::read(file.path())
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
                    if let Some(url) = value.as_ref().and_then(|v| v["url"].as_str())
                        && reqwest::get(format!("{url}/healthz")).await.is_ok_and(|r| r.status().is_success())
                    {
                        return url.to_owned();
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("the test relay started on its assigned port")
}

fn group_message(id: &str, sender: &str, group: &str, text: &str, mentioned: bool) -> Inbound {
    let mut m = Inbound::new(id, group, sender, 1_700_000_000);
    m.text = text.into();
    m.kind = MessageKind::Text;
    m.group = Some(relay_connector::Group::named(Some("Team".into())));
    m.mentioned = mentioned;
    m
}

#[tokio::test(flavor = "multi_thread")]
async fn group_messages_follow_the_group_settings() {
    const ADMIN: &str = "fedcba9876543210fedcba9876543210";
    let settings = json!({"allowed": ["42"], "groups": "mentions", "allowedGroups": ["-100"]});
    let relay = start_relay_full("groups", &[("RELAY_ADMIN_TOKEN", ADMIN)], true, settings).await;
    let sink = relay.mock.sink();
    // Not mentioned, a stranger, a group that is not allowed: none reaches the bot.
    let quiet = sink.inbound(group_message("g1", "42", "-100", "chatter", false)).await.unwrap();
    assert!(!quiet.accepted);
    sink.inbound(group_message("g2", "7", "-100", "@bot hi from a stranger", true)).await.unwrap();
    sink.inbound(group_message("g3", "42", "-200", "@bot elsewhere", true)).await.unwrap();
    // An allowed sender mentioning the bot in an allowed group does.
    let ok = sink.inbound(group_message("g4", "42", "-100", "@bot please look", true)).await.unwrap();
    assert!(ok.accepted);
    let calls = relay.wait_hook(1).await;
    assert_eq!(calls.len(), 1);
    let body = &calls[0].1;
    assert_eq!(body["chatId"], "-100");
    assert_eq!(body["from"], "42");
    assert_eq!(body["group"]["name"], "Team");
    assert_eq!(body["mentioned"], true);

    // Both groups are offered to the owner, without their messages.
    let res = reqwest::Client::new()
        .get(format!("{}/v1/connectors", relay.base))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap();
    let list: Value = res.json().await.unwrap();
    let c = &list["connectors"][0];
    assert_eq!(c["groups"]["mode"], "mentions");
    assert_eq!(c["groups"]["allowed"], json!(["-100"]));
    let seen: Vec<&str> =
        c["seenGroups"].as_array().unwrap().iter().map(|g| g["id"].as_str().unwrap()).collect();
    assert_eq!(seen, vec!["-100", "-200"]);
    assert!(!c.to_string().contains("chatter"));
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_discovery_file_pairs_local_tools_and_goes_away_on_stop() {
    let port = free_port();
    let dir = std::env::temp_dir().join(format!("relay-e2e-discovery-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let found = dir.join("instances");
    let env: Env = [
        ("RELAY_PORT", port.to_string()),
        ("RELAY_STATE_DIR", dir.join("state").to_string_lossy().into_owned()),
        ("RELAY_API_TOKEN", TOKEN.into()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let config = relay_server::config::load(None, &env, &dir).unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let options =
        RunOptions { factory: Arc::new(|_| None), legacy_telegram: None, discovery: Some(found.clone()) };
    let done = tokio::spawn(relay_server::run(config, options, async move {
        let _ = stopped.await;
    }));
    let file = found.join(format!("relay-{port}.json"));
    // On Windows a helper process writes the private file: slow on a loaded machine.
    for _ in 0..600 {
        if file.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let info: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(info["url"], format!("http://127.0.0.1:{port}"));
    assert_eq!(info["pid"], std::process::id());
    let token = info["token"].as_str().unwrap();
    assert_ne!(token, TOKEN);
    let health: Value =
        reqwest::get(format!("http://127.0.0.1:{port}/healthz")).await.unwrap().json().await.unwrap();
    assert_eq!(health["bootId"], info["bootId"]);
    assert_ne!(health["bootId"], info["token"]);
    // The session token opens the admin endpoints even without an admin token configured.
    let res = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/v1/connectors"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let _ = stop.send(());
    done.await.unwrap().unwrap();
    assert!(!file.exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn events_stream_what_changes_and_end_when_the_relay_restarts() {
    const ADMIN: &str = "fedcba9876543210fedcba9876543210";
    let relay = start_relay_with("events", &[("RELAY_ADMIN_TOKEN", ADMIN)]).await;
    let client = reqwest::Client::new();
    // The bot's own token does not get the events.
    let res = client.get(format!("{}/v1/events", relay.base)).bearer_auth(TOKEN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 403);
    let mut res = client.get(format!("{}/v1/events", relay.base)).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    assert!(res.headers()["content-type"].to_str().unwrap().starts_with("text/event-stream"));
    relay
        .mock
        .sink()
        .status(relay_connector::Status::new(relay_connector::ConnectorState::Connected, None))
        .await;
    let mut text = String::new();
    while !text.contains("\"type\":\"connector\"") {
        let chunk =
            tokio::time::timeout(Duration::from_secs(10), res.chunk()).await.unwrap().unwrap().unwrap();
        text.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(text.contains("data: {"), "{text}");
    assert!(text.contains("\"state\":\"connected\""), "{text}");
    // A stop tells the stream and ends it, so the relay's graceful stop does not wait on it.
    let mut relay = relay;
    let _ = relay.stop.take().unwrap().send(());
    tokio::time::timeout(Duration::from_secs(20), &mut relay.done).await.unwrap().unwrap().unwrap();
    let mut rest = String::new();
    while let Ok(Some(chunk)) = res.chunk().await {
        rest.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(rest.contains("\"type\":\"stopping\""), "{rest}");
    let _ = std::fs::remove_dir_all(&relay.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_webhook_batches_wait_in_the_outbox_for_the_plugin() {
    const ADMIN: &str = "fedcba9876543210fedcba9876543210";
    let relay = start_relay_tweaked(
        "outbox",
        &[("RELAY_ADMIN_TOKEN", ADMIN)],
        true,
        json!({"allowed": ["42"]}),
        |c| {
            c.webhook.url = None;
            c.orca_bot_id = Some("bot-1".into());
        },
    )
    .await;
    let client = reqwest::Client::new();
    let get = |path: &str| client.get(format!("{}{path}", relay.base)).bearer_auth(ADMIN).send();
    let list: Value = get("/v1/connectors").await.unwrap().json().await.unwrap();
    assert_eq!(list["delivery"]["mode"], "outbox");

    let mut m = Inbound::new("m1", "42", "42", 1_700_000_000);
    m.text = "hello through the outbox".into();
    m.kind = MessageKind::Text;
    let sink = relay.mock.sink();
    let accepted = tokio::spawn(async move { sink.inbound(m).await });
    let mut items = Value::Null;
    for _ in 0..100 {
        items = get("/v1/outbox").await.unwrap().json::<Value>().await.unwrap()["items"].clone();
        if items.as_array().is_some_and(|a| !a.is_empty()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let item = &items[0];
    assert_eq!(item["channel"], "telegram");
    assert_eq!(item["chatId"], "42");
    assert_eq!(item["payload"]["text"], "hello through the outbox");
    assert_eq!(item["payload"]["eventId"], item["id"]);
    assert!(relay.hook.calls.lock().unwrap().is_empty());
    // The bot's own token sees nothing of it.
    let res = client.get(format!("{}/v1/outbox", relay.base)).bearer_auth(TOKEN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 403);

    let id = item["id"].as_str().unwrap();
    let done =
        |id: String| client.post(format!("{}/v1/outbox/{id}/done", relay.base)).bearer_auth(ADMIN).send();
    assert_eq!(done(id.to_string()).await.unwrap().status().as_u16(), 200);
    assert_eq!(done(id.to_string()).await.unwrap().status().as_u16(), 404);
    assert!(accepted.await.unwrap().unwrap().accepted);
    for _ in 0..100 {
        if get("/v1/outbox").await.unwrap().json::<Value>().await.unwrap()["items"] == json!([]) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // A test message goes the same way.
    let res = client.post(format!("{}/v1/test", relay.base)).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.json::<Value>().await.unwrap()["via"], "outbox");
    let items = get("/v1/outbox").await.unwrap().json::<Value>().await.unwrap()["items"].clone();
    assert_eq!(items[0]["channel"], "relay-test");
    assert_eq!(items[0]["payload"]["eventId"], items[0]["id"]);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_and_the_delivery_test_survive_unconfigured_restarts_and_rejected_credentials() {
    const NAME: &str = "pending-webhook-restarts";
    let waiting = |c: &mut relay_server::Config| {
        c.webhook.url = None;
        c.orca_bot_id = Some("bot-fixture".into());
    };
    let allowed = || json!({"allowed": ["42"]});
    let relay = start_relay_tweaked(NAME, &[("RELAY_ADMIN_TOKEN", TOKEN)], true, allowed(), waiting).await;
    assert!(relay.mock.sink().inbound(inbound("waiting", "keep this message")).await.unwrap().accepted);
    assert_eq!(relay.api("POST", "/v1/test", None).await.1["via"], "outbox");
    relay.halt().await;

    for _ in 0..6 {
        let relay = start_relay_tweaked(NAME, &[], false, allowed(), waiting).await;
        assert_eq!(relay.api("GET", "/v1/status", None).await.1["pending"]["buffered"], 2);
        relay.halt().await;
    }

    let (url, rejected) = start_hook().await;
    *rejected.status.lock().unwrap() = 403;
    let relay = start_relay_tweaked(NAME, &[], false, allowed(), |c| c.webhook.url = Some(url)).await;
    for _ in 0..100 {
        if rejected.calls.lock().unwrap().len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(rejected.calls.lock().unwrap().len(), 2);
    let status = relay.api("GET", "/v1/status", None).await.1;
    assert_eq!(status["pending"]["buffered"], 2);
    assert_eq!(status["webhook"]["credentialsRejected"], true);
    relay.halt().await;

    let relay = start_relay_in(NAME, &[], false).await;
    let calls = relay.wait_hook(2).await;
    assert_eq!(calls.len(), 2);
    assert!(calls.iter().any(|(_, body)| body["channel"] == "relay-test"));
    assert!(calls.iter().any(|(_, body)| body["messageId"] == "waiting"));
    relay.stop().await;
}

/// The receiver may be fixed on its own side: no restart, no change to the relay.
#[tokio::test(flavor = "multi_thread")]
async fn rejected_messages_are_delivered_once_the_receiver_accepts_the_credentials() {
    let relay = start_relay_tweaked("rejected-then-accepted", &[], true, json!({"allowed": ["42"]}), |c| {
        c.webhook.rejected_retry = Duration::from_millis(200);
    })
    .await;
    *relay.hook.status.lock().unwrap() = 401;
    assert!(relay.mock.sink().inbound(inbound("first", "held")).await.unwrap().accepted);
    for _ in 0..100 {
        if relay.api("GET", "/v1/status", None).await.1["webhook"]["credentialsRejected"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // A later message of the same chat waits behind the held one.
    assert!(relay.mock.sink().inbound(inbound("second", "next")).await.unwrap().accepted);
    let status = relay.api("GET", "/v1/status", None).await.1;
    assert_eq!(status["webhook"]["credentialsRejected"], true);
    assert_eq!(status["pending"]["buffered"], 2);

    relay.hook.calls.lock().unwrap().clear();
    *relay.hook.status.lock().unwrap() = 200;
    for _ in 0..100 {
        if relay.api("GET", "/v1/status", None).await.1["pending"]["buffered"] == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let status = relay.api("GET", "/v1/status", None).await.1;
    assert_eq!(status["pending"]["buffered"], 0);
    assert_eq!(status["webhook"]["credentialsRejected"], false);
    let calls = relay.hook.calls.lock().unwrap().clone();
    let last = |id: &str| calls.iter().rposition(|(_, body)| body["messageId"] == id);
    assert!(last("first").is_some() && last("first") < last("second"));
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn strangers_become_requests_and_an_invite_lets_one_in() {
    const ADMIN: &str = "fedcba9876543210fedcba9876543210";
    const BOT_TOKEN: &str = "123456:ABCdefGHIjklMNOpqrSTUvwxYZ012345";
    let dir = std::env::temp_dir().join(format!("relay-e2e-strangers-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("relay.toml");
    std::fs::write(
        &file,
        format!(
            "state_dir = \"state\"\nbot_name = \"Nova\"\n[api]\nlisten = \"127.0.0.1:0\"\ntoken = \"{TOKEN}\"\nadmin_token = \"{ADMIN}\"\n\n[[connector]]\nid = \"telegram\"\nkind = \"telegram\"\n[connector.settings]\ntoken = \"{BOT_TOKEN}\"\nallowed = [\"42\"]\n"
        ),
    )
    .unwrap();
    let config = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    let mock = Arc::new(Mock::default());
    let discovery = dir.join("instances");
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory: factory_of(&mock), legacy_telegram: None, discovery: Some(discovery.clone()) },
        std::future::pending(),
    ));
    let base = discovered_relay(&discovery).await;
    let client = reqwest::Client::new();
    let list = || async {
        let v: Value = client
            .get(format!("{base}/v1/connectors"))
            .bearer_auth(ADMIN)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        v["connectors"][0].clone()
    };
    let sink = mock.sink();

    // A stranger writes: a request with a short preview, nothing for the bot.
    let mut s = relay_connector::Stranger::new("7", "7");
    s.sender_name = Some("Ana".into());
    s.username = Some("ana".into());
    s.preview = Some("hello, can I use this?".into());
    let r = sink.stranger(s.clone()).await.unwrap();
    assert!(!r.allowed);
    sink.stranger(s).await.unwrap();
    let mut g = relay_connector::Stranger::new("-100", "9");
    g.group = Some(relay_connector::Group::named(Some("Spam".into())));
    sink.stranger(g).await.unwrap();
    let c = list().await;
    let reqs = c["requests"].as_array().unwrap();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0]["kind"], "person");
    assert_eq!(reqs[0]["username"], "ana");
    assert_eq!(reqs[0]["count"], 2);
    assert_eq!(reqs[1]["kind"], "group");
    assert_eq!(reqs[1]["name"], "Spam");
    assert!(c["autoLeaveMinutes"].is_null());
    assert!(c["contacts"]["7"].is_null());
    assert_eq!(c["seenGroups"][0]["name"], "Spam");

    let mut message = relay_connector::Inbound::new("profile-1", "42", "42", 1);
    message.sender_name = Some("Alex".into());
    message.sender_username = Some("alex".into());
    sink.inbound(message.clone()).await.unwrap();
    assert_eq!(list().await["contacts"]["42"], json!({"name": "Alex", "username": "alex"}));
    message.id = "profile-2".into();
    message.sender_name = Some("Alex Lee".into());
    message.sender_username = None;
    sink.inbound(message).await.unwrap();
    assert_eq!(list().await["contacts"]["42"], json!({"name": "Alex Lee"}));

    // Ignored, it stays quiet; the bot's token cannot touch it.
    let res = client
        .put(format!("{base}/v1/connectors/telegram/requests"))
        .bearer_auth(TOKEN)
        .json(&json!({"kind": "person", "id": "7"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 403);
    let res = client
        .put(format!("{base}/v1/connectors/telegram/requests"))
        .bearer_auth(ADMIN)
        .json(&json!({"kind": "person", "id": "7", "ignored": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);
    assert_eq!(list().await["requests"][0]["ignored"], true);

    // An invite: its code goes out once, only its hint is listed after.
    let res: Value = client
        .post(format!("{base}/v1/connectors/telegram/invites"))
        .bearer_auth(ADMIN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let code = res["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 12);
    let invites = list().await["invites"].clone();
    assert_eq!(invites.as_array().unwrap().len(), 1);
    assert!(!invites.to_string().contains(&code));
    // A wrong code does nothing; the right one lets the sender in.
    let mut wrong = relay_connector::Stranger::new("8", "8");
    wrong.start = Some("WRONGCODE123".into());
    assert!(!sink.stranger(wrong).await.unwrap().allowed);
    let mut right = relay_connector::Stranger::new("8", "8");
    right.start = Some(code.clone());
    right.sender_name = Some("Pat".into());
    right.username = Some("pat".into());
    let r = sink.stranger(right).await.unwrap();
    assert!(r.allowed);
    assert_eq!(r.reply.as_deref(), Some("Welcome! You can now write to Nova."));
    // The one connector restarts with the new allowlist; the relay stays up.
    mock.started(2).await;
    let c = list().await;
    assert_eq!(c["allowed"], json!(["42", "8"]));
    assert_eq!(c["requests"].as_array().unwrap().len(), 2, "the other requests are still there");
    assert_eq!(c["invites"], json!([]));
    let res = client.post(format!("{base}/v1/shutdown")).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let exit = tokio::time::timeout(Duration::from_secs(20), done).await.unwrap().unwrap().unwrap();
    assert_eq!(exit, relay_server::Exit::Stopped);
    let reloaded = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    assert_eq!(reloaded.connectors[0].allowed(), vec!["42", "8"]);
    // Names seen are kept apart from relay.toml, by sender.
    assert!(!std::fs::read_to_string(&file).unwrap().contains("Pat"));
    let db = relay_store::Store::open(&dir.join("state").join("relay.db")).unwrap();
    let saved: Value = serde_json::from_str(&db.get_kv("relay:contacts:telegram").unwrap().unwrap()).unwrap();
    assert_eq!(saved["8"], json!({"name": "Pat", "username": "pat"}));
    drop(db);
    assert!(
        !std::fs::read_to_string(dir.join("state").join("audit.jsonl")).unwrap_or_default().contains(&code)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn whatsapp_invites_follow_pairing_and_overdue_groups_leave_when_connected() {
    const ADMIN: &str = "fedcba9876543210fedcba9876543210";
    let dir = std::env::temp_dir().join(format!("relay-e2e-wa-invite-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("state")).unwrap();
    let file = dir.join("relay.toml");
    std::fs::write(
        &file,
        format!(
            "state_dir = \"state\"\n[api]\nlisten = \"127.0.0.1:0\"\nadmin_token = \"{ADMIN}\"\n\n[[connector]]\nid = \"whatsapp\"\nkind = \"whatsapp-rust\"\n[connector.settings]\nautoLeave = true\nallowedGroups = [\"12346@g.us\"]\n"
        ),
    )
    .unwrap();
    let request = |id: &str| json!({"kind":"group", "id":id, "firstSeen":1, "lastSeen":1, "count":1});
    let db = relay_store::Store::open(&dir.join("state").join("relay.db")).unwrap();
    db.set_kv("relay:requests:whatsapp", &json!([request("12345@g.us"), request("12346@g.us")]).to_string())
        .unwrap();
    drop(db);
    let config = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    let mock = Arc::new(Mock::default());
    let discovery = dir.join("instances");
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory: factory_of(&mock), legacy_telegram: None, discovery: Some(discovery.clone()) },
        std::future::pending(),
    ));
    let base = discovered_relay(&discovery).await;
    let client = reqwest::Client::new();
    let invite = || async {
        client
            .post(format!("{base}/v1/connectors/whatsapp/invites"))
            .bearer_auth(ADMIN)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };
    let fallback = invite().await;
    assert!(fallback["code"].is_string());
    assert!(fallback["link"].is_null());
    assert!(mock.commands.lock().unwrap().is_empty());
    let sink = mock.sink();
    let mut status = relay_connector::Status::new(relay_connector::ConnectorState::Connected, None);
    status.account = Some("15550000002".into());
    sink.status(status).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if !mock.commands.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let commands = mock.commands.lock().unwrap().clone();
    assert!(matches!(&commands[..], [Command::LeaveGroup(g)] if g.chat == "12345@g.us"));
    let linked = invite().await;
    let code = linked["code"].as_str().unwrap();
    let link = reqwest::Url::parse(linked["link"].as_str().unwrap()).unwrap();
    assert_eq!(link.host_str(), Some("wa.me"));
    assert_eq!(link.path(), "/15550000002");
    assert_eq!(link.query(), Some(format!("text=Invite+code%3A+{code}").as_str()));
    assert!(linked["qr"].is_object());
    let mut stranger = relay_connector::Stranger::new("15550000003@s.whatsapp.net", "15550000003");
    stranger.preview = Some(link.query_pairs().find(|(key, _)| key == "text").unwrap().1.into_owned());
    assert!(sink.stranger(stranger).await.unwrap().allowed);
    mock.started(2).await;
    let res = client.post(format!("{base}/v1/shutdown")).bearer_auth(ADMIN).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    tokio::time::timeout(Duration::from_secs(10), done).await.unwrap().unwrap().unwrap();
    let reloaded = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    assert_eq!(reloaded.connectors[0].allowed(), vec!["15550000003"]);
    let _ = std::fs::remove_dir_all(&dir);
}
