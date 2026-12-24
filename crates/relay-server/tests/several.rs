//! One relay with several bots: each chat reaches its own bot, no bot reaches anything of
//! another, and a part that fails leaves the others working.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use relay_connector::{
    Answer, Capabilities, Command, CommandResult, Connector, ConnectorContext, ConnectorError, ConnectorInfo,
    ConnectorState, Direction, EventSink, FileCaps, Group, Inbound, InboundResult, InitializeResult, Media,
    MessageKind, PollCaps, QuestionCaps, Status, TextCaps, TypingCaps,
};
use relay_server::config::Env;
use relay_server::{ConnectorFactory, Exit, RunOptions};
use serde_json::{Value, json};

/// A connection of the relay, scripted.
#[derive(Default)]
struct Mock {
    platform: &'static str,
    commands: Mutex<Vec<Command>>,
    sink: Mutex<Option<EventSink>>,
    settings: Mutex<Value>,
    media: Mutex<PathBuf>,
    starts: AtomicUsize,
    /// Calls never return.
    hangs: AtomicBool,
    /// Downloads never return.
    downloads_hang: AtomicBool,
}

#[async_trait]
impl Connector for Mock {
    fn kind(&self) -> &str {
        "mock"
    }

    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError> {
        *self.sink.lock().unwrap() = Some(ctx.events.clone());
        *self.settings.lock().unwrap() = ctx.params.settings.clone();
        *self.media.lock().unwrap() = PathBuf::from(&ctx.params.inbox_dir);
        self.starts.fetch_add(1, Ordering::SeqCst);
        let mut caps = Capabilities::default();
        caps.text = Some(TextCaps::new(4000, "whatsapp"));
        caps.files = Some(FileCaps::new(1 << 20, true, true));
        caps.reply = Some(true);
        caps.reactions = Some(true);
        caps.typing = Some(TypingCaps::new("oneshot"));
        caps.edit = Some(Direction::new(true, true));
        caps.delete = Some(Direction::new(true, true));
        let mut q = QuestionCaps::default();
        q.buttons = Some(true);
        q.polls = Some(PollCaps::new(10, true));
        caps.questions = Some(q);
        caps.leave_groups = Some(true);
        Ok(InitializeResult::new(ConnectorInfo::new("mock", self.platform, "0"), caps))
    }

    async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        if self.hangs.load(Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        let download = matches!(command, Command::MediaDownload(_));
        if download {
            self.commands.lock().unwrap().push(command.clone());
            if self.downloads_hang.load(Ordering::SeqCst) {
                std::future::pending::<()>().await;
            }
            return Err(ConnectorError::failed("no file here"));
        }
        let mut commands = self.commands.lock().unwrap();
        commands.push(command.clone());
        let id = (100 + commands.len()).to_string();
        Ok(match command {
            Command::SendPoll(_) => {
                CommandResult::Poll(relay_connector::PollSent::new(id.clone(), format!("poll-{id}")))
            }
            Command::SendText(_) | Command::SendFile(_) => CommandResult::sent(Some(id)),
            _ => CommandResult::Empty,
        })
    }

    async fn shutdown(&self) -> Result<(), ConnectorError> {
        Ok(())
    }
}

impl Mock {
    async fn send(&self, m: Inbound) -> Result<InboundResult, ConnectorError> {
        let sink = self.sink.lock().unwrap().clone().expect("started");
        sink.inbound(m).await
    }

    fn count(&self) -> usize {
        self.commands.lock().unwrap().len()
    }

    async fn connected(&self) {
        let sink = self.sink.lock().unwrap().clone().expect("started");
        sink.status(Status::new(ConnectorState::Connected, None)).await;
    }

    /// The groups it was told to leave.
    fn left(&self) -> Vec<String> {
        let commands = self.commands.lock().unwrap();
        commands
            .iter()
            .filter_map(|c| match c {
                Command::LeaveGroup(g) => Some(g.chat.clone()),
                _ => None,
            })
            .collect()
    }

    fn texts(&self) -> Vec<(String, String)> {
        let commands = self.commands.lock().unwrap();
        commands
            .iter()
            .filter_map(|c| match c {
                Command::SendText(t) => Some((t.chat.clone(), t.text.clone())),
                _ => None,
            })
            .collect()
    }
}

#[derive(Clone, Default)]
struct Hook {
    url: String,
    /// The bodies as they came; the test reads them.
    bodies: Arc<Mutex<Vec<String>>>,
    hangs: Arc<AtomicBool>,
    /// Answers 503.
    busy: Arc<AtomicBool>,
}

async fn hook(State(h): State<Hook>, body: String) -> StatusCode {
    if h.hangs.load(Ordering::SeqCst) {
        std::future::pending::<()>().await;
    }
    if h.busy.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE;
    }
    h.bodies.lock().unwrap().push(body);
    StatusCode::OK
}

impl Hook {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/hook", listener.local_addr().unwrap());
        let h = Hook { url, ..Default::default() };
        let app = axum::Router::new().route("/hook", post(hook)).with_state(h.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        h
    }

    async fn wait(&self, n: usize) -> Vec<Value> {
        eventually(|| self.bodies.lock().unwrap().len() >= n).await;
        self.calls()
    }

    fn calls(&self) -> Vec<Value> {
        self.bodies.lock().unwrap().iter().map(|b| b.parse().unwrap()).collect()
    }

    fn texts(&self) -> Vec<String> {
        self.calls().iter().map(|c| c["text"].as_str().unwrap().to_string()).collect()
    }
}

async fn eventually(mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("did not happen in time");
}

const NOVA_GROUP: &str = "-1001";
const ATLAS_GROUP: &str = "-1002";
const FREE_GROUP: &str = "-1003";
const WA_GROUP: &str = "120300000000000001@g.us";
const WA_CHAT: &str = "15550100100@s.whatsapp.net";
/// Atlas' own token, as an Orca on another machine uses it.
const ATLAS_TOKEN: &str = "atlas-0123456789abcdef0123456789";

/// Nova has the private chats of Telegram and a WhatsApp group; Atlas the private chats of
/// WhatsApp and a Telegram group.
fn settings(nova: &str, atlas: &str, port: u16) -> String {
    format!(
        r#"version = 2
state_dir = "."

[api]
listen = "127.0.0.1:{port}"

[[bot]]
id = "nova"
name = "Nova"
[bot.webhook]
url = "{nova}"
[bot.debounce]
quiet_ms = 100

[[bot]]
id = "atlas"
name = "Atlas"
token = "{ATLAS_TOKEN}"
[bot.webhook]
url = "{atlas}"
[bot.debounce]
quiet_ms = 100

[[connection]]
id = "tg"
kind = "telegram"
channel = "telegram"
bot = "nova"
people = ["42"]
[[connection.group]]
id = "{NOVA_GROUP}"
bot = "nova"
[[connection.group]]
id = "{ATLAS_GROUP}"
bot = "atlas"
read = "all"
senders = "anyone"
[[connection.group]]
id = "{FREE_GROUP}"

[[connection]]
id = "wa"
kind = "whatsapp-rust"
channel = "whatsapp"
bot = "atlas"
people = ["15550100100"]
[[connection.group]]
id = "{WA_GROUP}"
bot = "nova"
"#
    )
}

struct Relay {
    base: String,
    dir: PathBuf,
    mocks: HashMap<&'static str, Arc<Mock>>,
    nova: Hook,
    atlas: Hook,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    done: tokio::task::JoinHandle<anyhow::Result<Exit>>,
}

async fn relay(name: &str) -> Relay {
    relay_with(name, |t| t, |_| {}).await
}

/// `edit` changes the settings file, `prepare` the state folder, before the start.
async fn relay_with(name: &str, edit: impl FnOnce(String) -> String, prepare: impl FnOnce(&Path)) -> Relay {
    let dir = std::env::temp_dir().join(format!("relay-several-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let dir = std::fs::canonicalize(&dir).unwrap();
    let (nova, atlas) = (Hook::start().await, Hook::start().await);
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let file = dir.join("relay.toml");
    std::fs::write(&file, edit(settings(&nova.url, &atlas.url, port))).unwrap();
    prepare(&dir);
    run_in(dir, nova, atlas).await
}

/// Starts the relay of a folder that is ready, as at the first start or a later one.
async fn run_in(dir: PathBuf, nova: Hook, atlas: Hook) -> Relay {
    let file = dir.join("relay.toml");
    let config = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    let listen = config.api.listen;
    let mocks: HashMap<&'static str, Arc<Mock>> = [("tg", "telegram"), ("wa", "whatsapp")]
        .map(|(id, platform)| (id, Arc::new(Mock { platform, ..Default::default() })))
        .into();
    let all = mocks.clone();
    let factory: ConnectorFactory =
        Arc::new(move |c| all.get(c.id.as_str()).map(|m| m.clone() as Arc<dyn Connector>));
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let discovery = dir.join("instances");
    let held = dir.join("starts.json").exists();
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory, legacy_telegram: None, discovery: Some(discovery.clone()) },
        async move {
            let _ = stopped.await;
        },
    ));
    let base = format!("http://{listen}");
    // Not only an answer on the port: another test's relay could have taken it.
    if held {
        eventually(|| discovery.join("shared.json").exists()).await;
    } else {
        eventually(|| mocks.values().all(|m| m.starts.load(Ordering::SeqCst) == 1)).await;
    }
    reqwest::get(format!("{base}/healthz")).await.unwrap();
    Relay { base, dir, mocks, nova, atlas, stop: Some(stop), done }
}

impl Relay {
    fn shared(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.dir.join("instances").join("shared.json")).unwrap())
            .unwrap()
    }

    /// The key the relay made for a bot, or the owner's session token.
    fn key(&self, who: &str) -> String {
        let shared = self.shared();
        let bots = shared["bots"].as_array().unwrap();
        let bot = bots.iter().find(|b| b["id"] == who);
        bot.unwrap_or(&shared)["token"].as_str().unwrap().to_string()
    }

    async fn call(&self, key: &str, bot: Option<&str>, path: &str, body: Option<Value>) -> (u16, Value) {
        let (method, path) = path.split_once(' ').unwrap();
        let url = format!("{}{path}", self.base);
        let mut req = reqwest::Client::new().request(method.parse().unwrap(), url).bearer_auth(key);
        if let Some(id) = bot {
            req = req.header("x-relay-bot", id);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.unwrap();
        let status = res.status().as_u16();
        let bytes = res.bytes().await.unwrap();
        let body = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
        (status, body)
    }

    async fn stop(self) {
        let dir = self.end().await.0;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Stops it and leaves its folder, for another start.
    async fn end(mut self) -> (PathBuf, Hook, Hook) {
        let _ = self.stop.take().unwrap().send(());
        self.done.await.unwrap().unwrap();
        (self.dir, self.nova, self.atlas)
    }
}

fn message(id: &str, chat: &str, sender: &str, text: &str) -> Inbound {
    let mut m = Inbound::new(id, chat, sender, 1_700_000_000);
    m.text = text.into();
    m.kind = MessageKind::Text;
    m
}

fn in_group(mut m: Inbound, mentioned: bool) -> Inbound {
    m.group = Some(Group::default());
    m.mentioned = mentioned;
    m
}

/// A file as a connection saves it.
fn with_file(mock: &Mock, mut m: Inbound, name: &str, content: &str) -> Inbound {
    let dir = mock.media.lock().unwrap().clone();
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, content).unwrap();
    let mut media = Media::default();
    media.path = Some(path.to_string_lossy().into_owned());
    media.mime = "text/plain".into();
    m.kind = MessageKind::Document;
    m.media = Some(media);
    m
}

#[tokio::test(flavor = "multi_thread")]
async fn each_chat_reaches_its_own_bot() {
    let relay = relay("routes").await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    // The connector gets the widest rule of its groups; the hub applies each group's own.
    let s = tg.settings.lock().unwrap().clone();
    assert_eq!(s["allowed"], json!(["42"]));
    assert_eq!(s["allowedGroups"], json!([NOVA_GROUP, ATLAS_GROUP, "-1003"]));
    assert_eq!((&s["groups"], &s["groupSenders"]), (&json!("all"), &json!("anyone")));

    assert!(tg.send(message("1", "42", "42", "private")).await.unwrap().accepted);
    let not_for_it = [
        in_group(message("2", NOVA_GROUP, "42", "not mentioned"), false),
        in_group(message("3", NOVA_GROUP, "7", "a stranger"), true),
        in_group(message("4", FREE_GROUP, "42", "no bot here"), true),
        in_group(message("5", "-1009", "42", "never listed"), true),
        // A connector that forgets to say it is a group.
        message("6", FREE_GROUP, "42", "no bot here"),
    ];
    for m in not_for_it {
        assert!(!tg.send(m).await.unwrap().accepted);
    }
    assert!(tg.send(message("7", "7", "7", "a stranger")).await.is_err());
    assert!(tg.send(in_group(message("8", NOVA_GROUP, "42", "nova group"), true)).await.unwrap().accepted);
    assert!(tg.send(in_group(message("9", ATLAS_GROUP, "7", "atlas group"), false)).await.unwrap().accepted);
    assert!(wa.send(message("a", WA_CHAT, "15550100100", "atlas private")).await.unwrap().accepted);
    assert!(
        wa.send(in_group(message("b", WA_GROUP, "15550100100", "nova elsewhere"), true))
            .await
            .unwrap()
            .accepted
    );
    let (nova, atlas) = (relay.nova.wait(3).await, relay.atlas.wait(2).await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let sorted = |calls: &[Value]| {
        let mut out: Vec<String> = calls
            .iter()
            .map(|c| format!("{} {}", c["channel"].as_str().unwrap(), c["text"].as_str().unwrap()))
            .collect();
        out.sort();
        out
    };
    assert_eq!(sorted(&nova), ["telegram nova group", "telegram private", "whatsapp nova elsewhere"]);
    assert_eq!(sorted(&atlas), ["telegram atlas group", "whatsapp atlas private"]);
    assert_eq!((relay.nova.texts().len(), relay.atlas.texts().len()), (3, 2));
    // Nothing a bot is told names the other one.
    assert!(!json!(nova).to_string().to_lowercase().contains("atlas"));
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_reaches_nothing_of_another() {
    let relay = relay("isolation").await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    let secret = with_file(wa, message("s1", WA_CHAT, "15550100100", "atlas secret"), "secret.txt", "secret");
    wa.send(secret).await.unwrap();
    tg.send(in_group(message("s2", ATLAS_GROUP, "7", "atlas secret"), false)).await.unwrap();
    tg.send(message("n1", "42", "42", "nova own")).await.unwrap();
    relay.atlas.wait(2).await;
    relay.nova.wait(1).await;
    let atlas_files = relay.dir.join("bots").join("atlas");
    let received = atlas_files.join("inbox").join("secret.txt");
    assert!(received.exists(), "the file moved to the inbox of the bot that got the message");
    assert!(!wa.media.lock().unwrap().join("secret.txt").exists());
    let before = (tg.count(), wa.count());
    let nova = relay.key("nova");

    // Every call with a chat of the other bot, or with a chat of nobody written in a way that
    // could be one of its groups.
    let mut refusals = std::collections::HashSet::new();
    for (channel, chat) in [
        ("telegram", ATLAS_GROUP),
        ("telegram", " -1002 "),
        ("telegram", "-01002"),
        ("telegram", "+42"),
        ("telegram", "@some_group"),
        ("telegram", "https://t.me/some_group"),
        ("whatsapp", WA_CHAT),
        ("whatsapp", "15550100100"),
        ("whatsapp", "120300000000000009@g.us"),
    ] {
        let t = json!({"channel": channel, "chatId": chat});
        let with = |extra: Value| {
            let mut b = t.clone();
            b.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            Some(b)
        };
        for (path, body) in [
            ("POST /v1/send", with(json!({"text": "hi"}))),
            ("POST /internal/send", with(json!({"text": "hi"}))),
            ("POST /v1/send", with(json!({"poll": {"question": "A?", "options": ["a", "b"]}}))),
            ("POST /v1/react", with(json!({"messageId": "s1", "emoji": "👍"}))),
            ("POST /v1/typing", with(json!({"on": true}))),
            ("POST /v1/edit", with(json!({"messageId": "s1", "text": "x"}))),
            ("POST /v1/delete", with(json!({"messageId": "s1"}))),
        ] {
            let (status, body) = relay.call(&nova, None, path, body).await;
            assert_eq!(status, 400, "{path} {channel} {chat}: {body}");
            refusals.insert(body["error"].as_str().unwrap().to_string());
        }
        let chat: String = chat.bytes().map(|b| format!("%{b:02X}")).collect();
        let path = format!("GET /v1/history?channel={channel}&chatId={chat}");
        let (status, body) = relay.call(&nova, None, &path, None).await;
        assert_eq!((status, body["messages"].as_array().map(Vec::len)), (200, Some(0)), "{path}");
    }
    let mut refusals: Vec<String> = refusals.into_iter().collect();
    refusals.sort();
    assert_eq!(
        refusals,
        [
            "not allowed: this bot does not write to that chat on telegram",
            "not allowed: this bot does not write to that chat on whatsapp"
        ],
        "a chat of the other bot and one of nobody read the same"
    );

    // Files: the other bot's, the relay's own, also through links and other spellings.
    let own = relay.dir.join("bots").join("nova");
    let outbox = own.join("outbox");
    std::fs::create_dir_all(&outbox).unwrap();
    std::fs::write(outbox.join("mine.txt"), "mine").unwrap();
    let mut paths = vec![
        received.clone(),
        atlas_files.join("relay.db"),
        outbox.join("..").join("..").join("atlas").join("inbox").join("secret.txt"),
        own.join("relay.db"),
        relay.dir.join("relay.toml"),
        relay.dir.join("connections.db"),
        relay.dir.join("instances").join("shared.json"),
        relay.dir.join("missing.txt"),
    ];
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&received, outbox.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(&atlas_files, outbox.join("folder")).unwrap();
        paths.push(outbox.join("link.txt"));
        paths.push(outbox.join("folder").join("inbox").join("secret.txt"));
    }
    paths.push(PathBuf::from("bots/atlas/inbox/secret.txt"));
    for path in &paths {
        let path = path.to_string_lossy();
        for part in [json!({"files": [path]}), json!({"sticker": {"path": path}})] {
            let mut body = json!({"channel": "telegram", "chatId": "42"});
            body.as_object_mut().unwrap().extend(part.as_object().unwrap().clone());
            let (status, answer) = relay.call(&nova, None, "POST /v1/send", Some(body)).await;
            assert_eq!(status, 400, "{path}: {answer}");
            // The request's own words aside, the answer tells nothing of the other bot.
            let said = answer["error"].as_str().unwrap().replace(&*path, "").to_lowercase();
            assert!(!said.contains("atlas") && !said.contains("secret"), "{said}");
        }
    }
    let hex = |p: &str| p.bytes().map(|b| format!("{b:02x}")).collect::<String>();
    for id in ["secret.txt", "../atlas/inbox/secret.txt", "../../atlas/inbox/secret.txt"] {
        let (status, _) = relay.call(&nova, None, &format!("GET /v1/files/{}", hex(id)), None).await;
        assert_eq!(status, 404, "{id}");
    }
    let path = format!("GET /v1/files/{}", hex("secret.txt"));
    assert_eq!(relay.call(ATLAS_TOKEN, None, &path, None).await, (200, json!("secret")));

    // The key decides the bot: naming another one does not help, and no bot's key is the owner's.
    let target = json!({"channel": "whatsapp", "chatId": WA_CHAT, "text": "hi"});
    let send = |key: String, bot: Option<&'static str>| {
        let (relay, target) = (&relay, target.clone());
        async move { relay.call(&key, bot, "POST /v1/send", Some(target)).await }
    };
    assert_eq!(send(nova.clone(), Some("atlas")).await.0, 403);
    assert_eq!(send("0".repeat(64), Some("atlas")).await.0, 403);
    for key in [nova.as_str(), ATLAS_TOKEN, &relay.key("atlas")] {
        for path in [
            "GET /v1/status",
            "GET /v1/connectors",
            "GET /v1/outbox",
            "GET /v1/events",
            "GET /v1/connectors/tg/pairing",
            "POST /v1/shutdown",
            "POST /v1/test",
            "POST /v1/connectors/tg/invites",
            "DELETE /v1/connectors/tg",
        ] {
            let (status, body) = relay.call(key, None, path, None).await;
            assert_eq!(status, 403, "{path}: {body}");
        }
    }
    assert_eq!((tg.count(), wa.count()), before, "nothing of all this reached a chat");

    // What each may do still works, with each of its keys; the owner's names the bot.
    let mine = json!({"channel": "telegram", "chatId": "42", "files": [outbox.join("mine.txt")]});
    let (status, body) = relay.call(&nova, None, "POST /v1/send", Some(mine)).await;
    assert_eq!(status, 200, "{body}");
    for key in [ATLAS_TOKEN.to_string(), relay.key("atlas")] {
        assert_eq!(send(key, None).await.0, 200);
    }
    let owner = relay.key("");
    let (status, body) = send(owner.clone(), None).await;
    assert_eq!(status, 403);
    assert!(body["error"].as_str().unwrap().contains("x-relay-bot"));
    assert_eq!(send(owner.clone(), Some("comet")).await.0, 404);
    assert_eq!(send(owner.clone(), Some("atlas")).await.0, 200);
    let own_history = "GET /v1/history?channel=telegram&chatId=42";
    let (_, body) = relay.call(&nova, None, own_history, None).await;
    assert_eq!(body["messages"].as_array().unwrap().len(), 2);
    let (_, body) = relay.call(ATLAS_TOKEN, None, own_history, None).await;
    assert_eq!(body["messages"], json!([]));

    // The owner's view has both bots and no secret.
    let (status, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
    assert_eq!(status, 200);
    let ids: Vec<&str> = view["bots"].as_array().unwrap().iter().map(|b| b["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["nova", "atlas"]);
    let text = view.to_string();
    for hidden in [ATLAS_TOKEN, nova.as_str(), relay.atlas.url.as_str(), owner.as_str()] {
        assert!(!text.contains(hidden));
    }
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tap_and_a_vote_reach_the_bot_that_asked() {
    let relay = relay("answers").await;
    let tg = &relay.mocks["tg"];
    let ask = json!({"channel": "telegram", "chatId": ATLAS_GROUP, "text": "Go?", "buttons": {"questions": "Go?:Yes|No"}});
    let (status, sent) = relay.call(ATLAS_TOKEN, None, "POST /v1/send", Some(ask)).await;
    assert_eq!(status, 200, "{sent}");
    let poll = json!({"channel": "telegram", "chatId": ATLAS_GROUP, "poll": {"question": "Lunch?", "options": ["Rice", "Beans"]}});
    let (status, _) = relay.call(ATLAS_TOKEN, None, "POST /v1/send", Some(poll)).await;
    assert_eq!(status, 200);
    let sink = tg.sink.lock().unwrap().clone().unwrap();
    let mut tap = Answer::default();
    tap.sender = "42".into();
    tap.message_id = sent["messageId"].as_str().map(String::from);
    tap.data = Some("a:0:0".into());
    // The same message id in a chat of another bot is another message.
    tap.chat = Some("42".into());
    sink.answer(tap.clone()).await.unwrap();
    tap.chat = Some(ATLAS_GROUP.into());
    sink.answer(tap).await.unwrap();
    let mut vote = Answer::default();
    vote.sender = "42".into();
    vote.poll_id = Some("poll-102".into());
    vote.option_ids = Some(vec![1]);
    sink.answer(vote).await.unwrap();
    eventually(|| relay.atlas.texts().join(" ").contains("Beans")).await;
    assert!(relay.atlas.texts().join(" ").contains("Yes"));
    assert!(relay.nova.calls().is_empty());
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_that_cannot_run_leaves_the_other_answering() {
    let damage = |dir: &Path| {
        let bot = dir.join("bots").join("atlas");
        std::fs::create_dir_all(&bot).unwrap();
        std::fs::write(bot.join("relay.db"), "this is no database, only some text".repeat(100)).unwrap();
    };
    let relay = relay_with("damaged", |t| t, damage).await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    tg.send(message("1", "42", "42", "still here")).await.unwrap();
    assert_eq!(relay.nova.wait(1).await[0]["text"], "still here");
    // On a connection with another bot the message is refused for good (a platform that
    // delivers it again would hold back the other bot's), and the chat is told once.
    for id in ["2", "3"] {
        let e = tg.send(in_group(message(id, ATLAS_GROUP, "7", "anyone?"), false)).await.unwrap_err();
        assert!(e.is_client_error(), "{e}");
    }
    eventually(|| !tg.texts().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let told = tg.texts();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].0 == ATLAS_GROUP && told[0].1.contains("Atlas cannot receive messages right now"));
    assert!(wa.send(message("4", WA_CHAT, "15550100100", "hello?")).await.is_err());
    // Its tools learn why; the owner sees the reason.
    let body = json!({"channel": "whatsapp", "chatId": WA_CHAT, "text": "hi"});
    assert_eq!(relay.call(ATLAS_TOKEN, None, "POST /v1/send", Some(body)).await.0, 503);
    let (_, view) = relay.call(&relay.key(""), None, "GET /v1/connectors", None).await;
    assert_eq!((&view["bots"][0]["running"], &view["bots"][1]["running"]), (&json!(true), &json!(false)));
    assert!(view["bots"][1]["problem"].as_str().unwrap().contains("could not be opened"));
    relay.stop().await;

    // A section with a mistake is off by itself, and its group is not free for the other bot.
    let broken = |t: String| t.replacen("name = \"Atlas\"", "name = 7", 1);
    let relay = relay_with("broken", broken, |_| {}).await;
    let tg = &relay.mocks["tg"];
    tg.send(message("1", "42", "42", "still here")).await.unwrap();
    relay.nova.wait(1).await;
    let body = json!({"channel": "telegram", "chatId": ATLAS_GROUP, "text": "hi"});
    assert_eq!(relay.call(&relay.key("nova"), None, "POST /v1/send", Some(body)).await.0, 400);
    assert!(tg.send(in_group(message("2", ATLAS_GROUP, "7", "anyone?"), false)).await.is_err());
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_hangs_holds_back_only_its_own() {
    let relay = relay("hangs").await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    relay.atlas.hangs.store(true, Ordering::SeqCst);
    wa.hangs.store(true, Ordering::SeqCst);
    wa.send(message("1", WA_CHAT, "15550100100", "stuck")).await.unwrap();
    tg.send(in_group(message("2", ATLAS_GROUP, "7", "stuck too"), false)).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    tg.send(message("3", "42", "42", "goes on")).await.unwrap();
    assert_eq!(relay.nova.wait(1).await[0]["text"], "goes on");
    let body = json!({"channel": "telegram", "chatId": "42", "text": "hi"});
    let key = relay.key("nova");
    let sent = relay.call(&key, None, "POST /v1/send", Some(body));
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), sent).await.unwrap().0, 200);
    relay.done.abort();
    let _ = std::fs::remove_dir_all(&relay.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn saving_one_bot_reconnects_nothing() {
    let relay = relay("restart").await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    let starts = || (tg.starts.load(Ordering::SeqCst), wa.starts.load(Ordering::SeqCst));
    let (owner, nova, atlas) = (relay.key(""), relay.key("nova"), relay.key("atlas"));
    let put = |path: &'static str, body: Value| {
        let (relay, owner) = (&relay, owner.clone());
        async move { relay.call(&owner, None, path, Some(body)).await }
    };
    // A batch of Atlas that its webhook does not take goes on with the new settings.
    relay.atlas.busy.store(true, Ordering::SeqCst);
    wa.send(message("w1", WA_CHAT, "15550100100", "kept meanwhile")).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let other = Hook::start().await;
    let edit = json!({"webhookUrl": other.url, "quietMs": 50, "botName": "Atlas Two"});
    let (status, body) = put("PUT /v1/bots/atlas", edit).await;
    assert_eq!((status, &body["restarting"]), (200, &json!(false)), "{body}");
    tg.send(in_group(message("t1", ATLAS_GROUP, "7", "after"), false)).await.unwrap();
    eventually(|| other.texts().len() >= 2).await;
    let mut got = other.texts();
    got.sort();
    assert_eq!(got, ["after", "kept meanwhile"]);
    // The platform delivers it again: the new part knows it.
    wa.send(message("w1", WA_CHAT, "15550100100", "kept meanwhile")).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(other.texts().len(), 2);
    assert_eq!(starts(), (1, 1));
    assert_eq!((relay.key("nova"), relay.key("atlas")), (nova.clone(), atlas), "open tools keep their key");
    assert_eq!(relay.shared()["bots"][1]["name"], "Atlas Two");

    // What only the whole relay has, a bot that is not here, and a bot's own key.
    assert_eq!(put("PUT /v1/bots/atlas", json!({"transcription": {"ffmpeg": "/x"}})).await.0, 400);
    assert_eq!(put("PUT /v1/bots/comet", json!({"quietMs": 1})).await.0, 404);
    assert_eq!(put("PUT /v1/settings", json!({"quietMs": 1})).await.0, 400);
    assert_eq!(relay.call(&nova, None, "PUT /v1/bots/nova", Some(json!({"quietMs": 1}))).await.0, 403);
    assert_eq!(put("PUT /v1/settings", json!({"transcription": {"language": "pt"}})).await.0, 200);
    let text = std::fs::read_to_string(relay.dir.join("relay.toml")).unwrap();
    let config = relay_server::config::load(Some(&relay.dir.join("relay.toml")), &Env::new(), &relay.dir);
    let bots = config.unwrap().central.unwrap().bots;
    assert!(bots.iter().all(|b| b.transcription.language == "pt"), "{text}");
    assert_eq!((bots[0].debounce.quiet_ms, bots[1].debounce.quiet_ms), (100, 50));
    assert_eq!(starts(), (1, 1));
    tg.send(message("t2", "42", "42", "nova goes on")).await.unwrap();
    relay.nova.wait(1).await;
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_group_goes_to_another_bot() {
    let relay = relay("switch").await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    let (owner, nova, atlas) = (relay.key(""), relay.key("nova"), relay.key("atlas"));
    let ask = json!({"channel": "telegram", "chatId": NOVA_GROUP, "text": "Go?", "buttons": {"questions": "Go?:Yes|No"}});
    let (_, asked) = relay.call(&nova, None, "POST /v1/send", Some(ask)).await;
    let route = |r: Value| json!({"routes": [r]});
    let put = |body: Value| relay.call(&owner, None, "PUT /v1/connectors/tg", Some(body));
    let (status, body) = put(route(json!({"id": NOVA_GROUP, "bot": "atlas"}))).await;
    assert_eq!((status, &body["restarting"]), (200, &json!(false)), "{body}");
    // The same people and groups: the connector was not told anything, nor started again.
    assert_eq!(tg.starts.load(Ordering::SeqCst), 1);
    tg.send(in_group(message("1", NOVA_GROUP, "42", "who is there"), true)).await.unwrap();
    assert_eq!(relay.atlas.wait(1).await[0]["text"], "who is there");
    let say = |to: &str| Some(json!({"channel": "telegram", "chatId": to, "text": "hi"}));
    assert_eq!(relay.call(&nova, None, "POST /v1/send", say(NOVA_GROUP)).await.0, 400);
    assert_eq!(relay.call(&atlas, None, "POST /v1/send", say(NOVA_GROUP)).await.0, 200);
    let history = format!("GET /v1/history?channel=telegram&chatId={NOVA_GROUP}");
    let (_, theirs) = relay.call(&atlas, None, &history, None).await;
    assert_eq!(theirs["messages"].as_array().unwrap().len(), 2, "nothing of the bot before: {theirs}");
    let mut tap = Answer::default();
    tap.chat = Some(NOVA_GROUP.into());
    tap.sender = "42".into();
    tap.message_id = asked["messageId"].as_str().map(String::from);
    tap.data = Some("a:0:0".into());
    let sink = tg.sink.lock().unwrap().clone().unwrap();
    sink.answer(tap).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(relay.nova.calls().is_empty());

    // Nobody, a new group, a forgotten one, and what is refused.
    let edits = json!({"routes": [
        {"id": NOVA_GROUP, "bot": ""},
        {"id": "-1007", "read": "all"},
        {"id": FREE_GROUP, "remove": true},
    ]});
    assert_eq!(put(edits).await.0, 200);
    let (_, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
    let c = view["connectors"].as_array().unwrap().iter().find(|c| c["id"] == "tg").unwrap();
    let routes: Vec<(&str, Option<&str>)> = c["routes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r["id"].as_str().unwrap(), r["bot"].as_str()))
        .collect();
    assert_eq!(routes, [(NOVA_GROUP, None), (ATLAS_GROUP, Some("atlas")), ("-1007", Some("nova"))]);
    assert_eq!(c["bot"], "nova");
    let before = std::fs::read_to_string(relay.dir.join("relay.toml")).unwrap();
    for bad in [
        json!({"groups": "all"}),
        json!({"addGroups": ["-5"]}),
        json!({"bot": "comet"}),
        route(json!({"id": "-5", "bot": "comet"})),
        route(json!({"id": "5"})),
        route(json!({"id": "-5", "read": "some"})),
        route(json!({"id": ""})),
    ] {
        assert_eq!(put(bad.clone()).await.0, 400, "{bad}");
    }
    assert_eq!(std::fs::read_to_string(relay.dir.join("relay.toml")).unwrap(), before);

    // Nova has a channel named whatsapp already; one of that name moved to it gets another.
    let people = json!({"addAllowed": ["15550100102"], "bot": "nova"});
    assert_eq!(relay.call(&owner, None, "PUT /v1/connectors/wa", Some(people)).await.0, 200);
    eventually(|| wa.settings.lock().unwrap()["allowed"] == json!(["15550100100", "15550100102"])).await;
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_a_bot_may_send_from_never_open_the_relays_files() {
    // The owner lets Nova send from the relay's whole folder.
    let wide = |t: String| t.replacen("name = \"Nova\"", "name = \"Nova\"\nsend_dirs = [\".\"]", 1);
    let wide = |t: String| {
        let t = wide(t);
        t.replacen("[bot.webhook]", "[bot.webhook]\nsigning_key_file = \"keys/signing.txt\"", 1)
    };
    let key = |dir: &Path| {
        std::fs::create_dir_all(dir.join("keys")).unwrap();
        std::fs::write(dir.join("keys/signing.txt"), "x".repeat(40)).unwrap();
    };
    let relay = relay_with("wide", wide, key).await;
    let nova = relay.key("nova");
    std::fs::write(relay.dir.join("connections.db-copy"), "x").unwrap();
    std::fs::write(relay.dir.join("bots").join("atlas").join("notes.txt"), "x").unwrap();
    std::fs::write(relay.dir.join("report.txt"), "x").unwrap();
    // The rest of what the relay keeps for itself, and a file it reads a key from.
    let own = [
        "moves/1.json",
        "imported/relay.toml",
        "before-update/0.db",
        "logs/relay.log",
        "audit.jsonl",
        "panel.json",
        "arrived-while-checking.jsonl",
        "relay.toml.moved",
        "keys/signing.txt",
    ];
    for path in own {
        std::fs::create_dir_all(relay.dir.join(path).parent().unwrap()).unwrap();
        std::fs::write(relay.dir.join(path), "x").unwrap();
    }
    for path in own {
        let body = json!({"channel": "telegram", "chatId": "42", "files": [relay.dir.join(path)]});
        assert_eq!(relay.call(&nova, None, "POST /v1/send", Some(body)).await.0, 400, "{path}");
    }
    for (path, status) in [
        ("report.txt", 200),
        ("relay.toml", 400),
        ("connections.db", 400),
        ("connections.db-copy", 400),
        ("instances/shared.json", 400),
        ("bots/atlas/notes.txt", 400),
        ("bots/atlas/relay.db", 400),
    ] {
        let body = json!({"channel": "telegram", "chatId": "42", "files": [relay.dir.join(path)]});
        assert_eq!(relay.call(&nova, None, "POST /v1/send", Some(body)).await.0, status, "{path}");
    }
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_connection_of_a_kind_has_its_own_name() {
    let relay = relay("second").await;
    let owner = relay.key("");
    let add = json!({"preset": "telegram", "allowed": ["42"], "bot": "nova", "token": format!("123456:{}", "x".repeat(35))});
    // This build's scripted connections have no third one, so it is refused before the file
    // changes.
    let before = std::fs::read_to_string(relay.dir.join("relay.toml")).unwrap();
    assert_eq!(relay.call(&owner, None, "PUT /v1/connectors/tg2", Some(add)).await.0, 409);
    assert_eq!(std::fs::read_to_string(relay.dir.join("relay.toml")).unwrap(), before);
    // Taking one away leaves the other alone.
    assert_eq!(relay.call(&owner, None, "DELETE /v1/connectors/wa", None).await.0, 200);
    let mine = json!({"channel": "whatsapp", "chatId": WA_CHAT, "text": "hi"});
    assert_eq!(relay.call(ATLAS_TOKEN, None, "POST /v1/send", Some(mine)).await.0, 400);
    assert_eq!(relay.mocks["tg"].starts.load(Ordering::SeqCst), 1);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn after_repeated_crashes_the_owner_turns_the_parts_on() {
    let crashed = |dir: &Path| {
        let now = relay_core::time::now_ms();
        std::fs::write(dir.join("starts.json"), json!([now - 3000, now - 2000, now - 1000]).to_string())
            .unwrap();
        std::fs::write(dir.join("connections.db"), "no database either".repeat(100)).unwrap();
    };
    let relay = relay_with("crashes", |t| t, crashed).await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    let owner = relay.key("");
    let (status, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
    assert_eq!(status, 200);
    for part in ["bots", "connectors"] {
        assert!(view[part].as_array().unwrap().iter().all(|p| p["held"] == true), "{view}");
    }
    let start = |path: &'static str| relay.call(&owner, None, path, None);
    assert_eq!(start("DELETE /v1/held/connectors/tg").await.0, 200);
    assert_eq!(start("DELETE /v1/held/connectors/tg").await.0, 404);
    // Its bot is still off: nothing is taken and lost.
    assert!(tg.send(message("1", "42", "42", "too early")).await.is_err());
    assert_eq!(start("DELETE /v1/held/bots/nova").await.0, 200);
    tg.send(message("1", "42", "42", "too early")).await.unwrap();
    assert_eq!(relay.nova.wait(1).await[0]["text"], "too early");
    assert_eq!((tg.starts.load(Ordering::SeqCst), wa.starts.load(Ordering::SeqCst)), (1, 0));
    let file = relay.dir.join("starts.json");
    let (stop, done, dir) = (relay.stop.unwrap(), relay.done, relay.dir);
    let _ = stop.send(());
    done.await.unwrap().unwrap();
    assert!(!file.exists(), "a normal stop ends the count");
    let _ = std::fs::remove_dir_all(dir);
}

/// A group request old enough to be left at once, as an earlier run kept it.
fn overdue(dir: &Path, groups: &[&str]) {
    let store = relay_store::Store::open(&dir.join("connections.db")).unwrap();
    let list: Vec<Value> = groups
        .iter()
        .map(|g| json!({"kind": "group", "id": g, "firstSeen": 1, "lastSeen": 1, "count": 1}))
        .collect();
    store.set_kv("relay:requests:tg", &json!(list).to_string()).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_group_with_a_mistake_is_open_to_nobody_and_never_left() {
    const STRANGE: &str = "-1009";
    let atlas = format!("id = \"{ATLAS_GROUP}\"\nbot = \"atlas\"\nread = \"all\"\nsenders = \"anyone\"");
    let entry = |text: &str| text.replace("ID", ATLAS_GROUP);
    // Each with whether the relay can still tell the group apart from others.
    let cases = [
        ("read", entry("id = \"ID\"\nbot = \"atlas\"\nread = \"al\""), true),
        ("senders", entry("id = \"ID\"\nbot = \"atlas\"\nsenders = 1"), true),
        ("field", entry("id = \"ID\"\nbto = \"atlas\""), true),
        ("bot", entry("id = \"ID\"\nbot = \"atlsa\""), true),
        (
            "twice",
            entry("id = \"ID\"\nbot = \"atlas\"\n[[connection.group]]\nid = \"ID\"\nbot = \"nova\""),
            true,
        ),
        ("number", entry("id = ID\nbot = \"atlas\""), true),
        ("no-id", entry("di = \"ID\"\nbot = \"atlas\""), false),
        ("no-minus", entry("id = \"1002\"\nbot = \"atlas\""), false),
    ];
    for (name, wrong, known) in cases {
        let edit = |t: String| {
            assert!(t.contains(&atlas));
            let t = t.replacen(&atlas, &wrong, 1);
            t.replacen(
                "people = [\"42\"]",
                "people = [\"42\"]\nsettings = { autoLeave = true, autoLeaveMinutes = 1 }",
                1,
            )
        };
        let relay =
            relay_with(&format!("mistake-{name}"), edit, |dir| overdue(dir, &[ATLAS_GROUP, STRANGE])).await;
        let tg = &relay.mocks["tg"];
        tg.connected().await;
        let say = |to: &str| Some(json!({"channel": "telegram", "chatId": to, "text": "hi"}));
        for bot in ["nova", "atlas"] {
            let (status, body) = relay.call(&relay.key(bot), None, "POST /v1/send", say(ATLAS_GROUP)).await;
            assert_eq!(status, 400, "{name} {bot}: {body}");
        }
        assert_eq!(relay.call(&relay.key("nova"), None, "POST /v1/send", say("42")).await.0, 200, "{name}");
        assert!(!tg.send(in_group(message("1", ATLAS_GROUP, "42", "hi"), true)).await.unwrap().accepted);
        // A group nobody allowed is left as before, but only while it cannot be the one meant.
        if known {
            eventually(|| !tg.left().is_empty()).await;
            assert_eq!(tg.left(), [STRANGE], "{name}");
        } else {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            assert_eq!(tg.left(), [""; 0], "{name}");
        }
        let (_, view) = relay.call(&relay.key(""), None, "GET /v1/connectors", None).await;
        assert!(!view["problems"].as_array().unwrap().is_empty(), "{name}: the owner sees it");
        relay.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_group_in_the_wrong_place_is_open_to_nobody_and_never_left() {
    let atlas = format!(
        "[[connection.group]]\nid = \"{ATLAS_GROUP}\"\nbot = \"atlas\"\nread = \"all\"\nsenders = \"anyone\"\n"
    );
    // Each stands at the end of the file, below the WhatsApp connection, with what the owner is
    // told to look for.
    let cases = [
        ("top", "[[group]]\nid = \"ID\"\nbot = \"atlas\"", "[[group]] (id ID)"),
        ("misspelled", "[[conection.group]]\nid = \"ID\"\nbot = \"atlas\"", "[[conection.group]] (id ID)"),
        ("other", "[[connection.group]]\nid = \"ID\"\nbot = \"atlas\"", "[[connection.group]] with id ID"),
        ("table", "[connection.groups.\"ID\"]\nbot = \"atlas\"", "[connection.groups.ID]"),
        ("bot", "[[bot.group]]\nid = \"ID\"\nbot = \"atlas\"", "[[bot.group]] (id ID)"),
        (
            "again",
            "[[connection]]\nid = \"tg\"\n[[connection.group]]\nid = \"ID\"\nbot = \"atlas\"",
            "another [[connection]] with the id tg",
        ),
    ];
    for (name, wrong, told) in cases {
        let edit = |t: String| {
            assert!(t.contains(&atlas));
            let t = t.replacen(&atlas, "", 1).replacen(
                "people = [\"42\"]",
                "people = [\"42\"]\nsettings = { autoLeave = true, autoLeaveMinutes = 1 }",
                1,
            );
            format!("{t}{}\n", wrong.replace("ID", ATLAS_GROUP))
        };
        let relay = relay_with(&format!("place-{name}"), edit, |dir| overdue(dir, &[ATLAS_GROUP])).await;
        let tg = &relay.mocks["tg"];
        tg.connected().await;
        let nova = relay.key("nova");
        for (to, status) in [(ATLAS_GROUP, 400), (NOVA_GROUP, 200), (FREE_GROUP, 200), ("42", 200)] {
            let body = json!({"channel": "telegram", "chatId": to, "text": "hi"});
            assert_eq!(relay.call(&nova, None, "POST /v1/send", Some(body)).await.0, status, "{name} {to}");
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(tg.left(), [""; 0], "{name}");
        let (_, view) = relay.call(&relay.key(""), None, "GET /v1/connectors", None).await;
        let problems = view["problems"].as_array().unwrap();
        let told = told.replace("ID", ATLAS_GROUP);
        assert!(
            problems.iter().any(|p| p["message"].as_str().unwrap().contains(&told)),
            "{name}: {problems:?}"
        );
        relay.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_group_hears_that_its_only_bot_is_off() {
    // Atlas is off, and no other bot is on either connection.
    let alone = |t: String| {
        let t = t.replacen("name = \"Atlas\"", "name = 7", 1);
        t.replace("bot = \"nova\"", "bot = \"atlas\"")
    };
    let relay = relay_with("alone", alone, |_| {}).await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    // WhatsApp does not deliver it again: it is refused for good and the group is told, once.
    for id in ["1", "2"] {
        let m = in_group(message(id, WA_GROUP, "15550100100", "anyone?"), true);
        assert!(wa.send(m).await.unwrap_err().is_client_error());
    }
    eventually(|| !wa.texts().is_empty()).await;
    // Telegram does, so nothing is said and it comes again.
    let e = tg.send(in_group(message("3", ATLAS_GROUP, "42", "anyone?"), true)).await.unwrap_err();
    assert!(!e.is_client_error(), "{e}");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let told = wa.texts();
    assert!(told.len() == 1 && told[0].0 == WA_GROUP, "{told:?}");
    assert!(told[0].1.contains("cannot receive messages right now"));
    assert_eq!(tg.count(), 0);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_whose_section_has_a_mistake_keeps_its_files() {
    let wide = |t: String| {
        let t = t.replacen("name = \"Nova\"", "name = \"Nova\"\nsend_dirs = [\".\"]", 1);
        t.replacen("name = \"Atlas\"", "name = 7\nstate_dir = \"elsewhere\"\ninbox_dir = \"received\"", 1)
    };
    let files = |dir: &Path| {
        for folder in ["bots/atlas/inbox", "elsewhere", "received", "bots/nova"] {
            std::fs::create_dir_all(dir.join(folder)).unwrap();
            std::fs::write(dir.join(folder).join("notes.txt"), "x").unwrap();
        }
        std::fs::write(dir.join("report.txt"), "x").unwrap();
    };
    let relay = relay_with("closed", wide, files).await;
    let nova = relay.key("nova");
    let send = |path: &'static str| {
        let body = json!({"channel": "telegram", "chatId": "42", "files": [relay.dir.join(path)]});
        let (relay, nova) = (&relay, &nova);
        async move { relay.call(nova, None, "POST /v1/send", Some(body)).await.0 }
    };
    for path in ["bots/atlas/inbox/notes.txt", "elsewhere/notes.txt", "received/notes.txt"] {
        assert_eq!(send(path).await, 400, "{path}");
    }
    for path in ["report.txt", "bots/nova/notes.txt"] {
        assert_eq!(send(path).await, 200, "{path}");
    }
    // A section that breaks while the relay runs: the places it had stay closed.
    let file = relay.dir.join("relay.toml");
    let text = std::fs::read_to_string(&file).unwrap();
    let owner = relay.key("");
    let put = || relay.call(&owner, None, "PUT /v1/bots/nova", Some(json!({"quietMs": 50})));
    std::fs::write(&file, text.replacen("name = 7", "name = \"Atlas\"", 1)).unwrap();
    assert_eq!(put().await.0, 200);
    let broken = text.replace("state_dir = \"elsewhere\"\ninbox_dir = \"received\"", "state_dir = 7");
    std::fs::write(&file, broken).unwrap();
    assert_eq!(put().await.0, 200);
    assert_eq!((send("received/notes.txt").await, send("elsewhere/notes.txt").await), (400, 400));
    assert_eq!(send("report.txt").await, 200);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_edit_that_says_everything_opens_a_closed_group() {
    let group = |more: &str| format!("\n[[connection.group]]\nid = \"-1009\"\n{more}\n");
    // Listed twice, a key that is not known, a value that is not, a bot that is not there.
    for mistake in [
        group("bot = \"nova\"") + &group("bot = \"atlas\""),
        group("bott = \"nova\""),
        group("bot = \"nova\"\nread = \"some\""),
        group("bot = \"comet\""),
    ] {
        let at_tg = |t: String| {
            let at = t.find("[[connection]]").unwrap() + 1;
            let end = t[at..].find("[[connection]]").map_or(t.len(), |n| n + at);
            format!("{}{mistake}\n{}", &t[..end], &t[end..])
        };
        let relay = relay_with("reopen", at_tg, |_| {}).await;
        let owner = relay.key("");
        let of = |view: &Value| {
            let connectors = view["connectors"].as_array().unwrap().iter();
            let mut routes = connectors
                .flat_map(|c| c["routes"].as_array().unwrap().iter().map(|r| (c["id"].clone(), r.clone())));
            routes.find(|(_, r)| r["id"] == "-1009").unwrap()
        };
        let (_, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
        let (connection, before) = of(&view);
        assert_eq!(before["closed"], true, "{mistake}");
        let edit = json!({"routes": [{"id": "-1009", "bot": "atlas", "read": "all", "senders": "allowed"}]});
        let path = format!("PUT /v1/connectors/{}", connection.as_str().unwrap());
        let (status, body) = relay.call(&owner, None, &path, Some(edit)).await;
        assert_eq!(status, 200, "{mistake}: {body}");
        let (_, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
        assert_eq!(
            of(&view).1,
            json!({"id": "-1009", "bot": "atlas", "read": "all", "senders": "allowed"}),
            "{mistake}"
        );
        assert_eq!(view["problems"], json!([]), "{mistake}");
        relay.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_comes_and_goes_without_the_others_noticing() {
    // Nova has no webhook, so its messages wait.
    let relay =
        relay_with("come", |t| t.replacen("[bot.webhook]\nurl", "[bot.webhook]\n# url", 1), |_| {}).await;
    let (tg, wa) = (&relay.mocks["tg"], &relay.mocks["wa"]);
    let owner = relay.key("");
    let atlas = relay.key("atlas");
    let outbox = relay.dir.join("comet-outbox");
    let new = json!({"id": "comet", "name": "Comet", "sendDirs": [outbox]});
    // Only the owner adds one, and only once.
    assert_eq!(relay.call(&atlas, None, "POST /v1/bots", Some(new.clone())).await.0, 403);
    let (status, body) = relay.call(&owner, None, "POST /v1/bots", Some(new.clone())).await;
    assert_eq!((status, &body["restarting"]), (200, &json!(false)), "{body}");
    assert_eq!(relay.call(&owner, None, "POST /v1/bots", Some(new)).await.0, 409);
    assert_eq!(relay.call(&owner, None, "POST /v1/bots", Some(json!({"id": " "}))).await.0, 400);
    let relative = json!({"id": "lyra", "sendDirs": ["outbox"]});
    assert_eq!(relay.call(&owner, None, "POST /v1/bots", Some(relative)).await.0, 400);
    let text = std::fs::read_to_string(relay.dir.join("relay.toml")).unwrap();
    assert!(text.contains("comet-outbox"));
    // Its tools find a key, and it answers where the owner puts it.
    assert_ne!(relay.key("comet"), atlas);
    let route = json!({"routes": [{"id": FREE_GROUP, "bot": "comet"}]});
    assert_eq!(relay.call(&owner, None, "PUT /v1/connectors/tg", Some(route)).await.0, 200);

    // Nova leaves with a message waiting: it reaches nobody, and nobody is told.
    tg.send(message("1", "42", "42", "for nova")).await.unwrap();
    let nova_dir = relay.dir.join("bots").join("nova");
    assert!(nova_dir.join("relay.db").exists());
    assert_eq!(relay.call(&atlas, None, "DELETE /v1/bots/nova", None).await.0, 403);
    let (status, body) = relay.call(&owner, None, "DELETE /v1/bots/nova", None).await;
    assert_eq!((status, body), (200, json!({"ok": true, "restarting": false})));
    assert!(!nova_dir.exists());
    assert_eq!(relay.call(&owner, None, "DELETE /v1/bots/nova", None).await.0, 404);
    let (_, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
    let bots: Vec<&str> =
        view["bots"].as_array().unwrap().iter().map(|b| b["id"].as_str().unwrap()).collect();
    assert_eq!(bots, ["atlas", "comet"]);
    assert_eq!(view["problems"], json!([]));
    let of =
        |id: &str| view["connectors"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap().clone();
    assert_eq!(of("tg")["bot"], Value::Null);
    let routes = of("tg")["routes"].clone();
    let bot_in = |g: &str| routes.as_array().unwrap().iter().find(|r| r["id"] == g).unwrap()["bot"].clone();
    assert_eq!(
        (bot_in(NOVA_GROUP), bot_in(ATLAS_GROUP), bot_in(FREE_GROUP)),
        (Value::Null, json!("atlas"), json!("comet"))
    );
    // Its chats are nobody's now, not another bot's.
    let _ = tg.send(message("2", "42", "42", "anyone?")).await;
    tg.send(in_group(message("3", ATLAS_GROUP, "42", "still here"), true)).await.unwrap();
    assert_eq!(relay.atlas.wait(1).await[0]["text"], "still here");
    assert!(relay.nova.calls().is_empty() && tg.texts().is_empty());
    assert_eq!((tg.starts.load(Ordering::SeqCst), wa.starts.load(Ordering::SeqCst)), (1, 1));

    // Added again, it starts with nothing of before.
    let again = json!({"id": "nova", "name": "Nova"});
    assert_eq!(relay.call(&owner, None, "POST /v1/bots", Some(again)).await.0, 200);
    let (_, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
    let nova = view["bots"].as_array().unwrap().iter().find(|b| b["id"] == "nova").unwrap();
    assert_eq!((&nova["running"], &nova["pending"]["buffered"]), (&json!(true), &json!(0)));
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_wait_while_an_update_is_checked() {
    // One message was left by the version before.
    let marker = |dir: &Path| dir.join("checking-update");
    let relay = relay_with(
        "trial",
        |t| t,
        |dir| {
            waiting(dir, "nova", "telegram", &message("1", "42", "42", "from before"), 0);
            std::fs::write(marker(dir), "").unwrap();
        },
    )
    .await;
    let (tg, wa) = (relay.mocks["tg"].clone(), &relay.mocks["wa"]);
    // WhatsApp does not offer a message again, so it is kept, and its connection is still heard.
    assert!(wa.send(message("w1", WA_CHAT, "15550100100", "meanwhile")).await.unwrap().accepted);
    // Whoever checks sees the connections; the bots get nothing, old or new.
    let sent = tokio::spawn({
        let tg = tg.clone();
        async move { tg.send(message("2", "42", "42", "new")).await }
    });
    wa.connected().await;
    let owner = relay.key("");
    for _ in 0..100 {
        let (_, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
        let wa = view["connectors"].as_array().unwrap().iter().find(|c| c["id"] == "wa").unwrap().clone();
        if wa["state"] == "connected" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!sent.is_finished() && relay.nova.calls().is_empty() && relay.atlas.calls().is_empty());

    std::fs::remove_file(marker(&relay.dir)).unwrap();
    assert!(sent.await.unwrap().unwrap().accepted);
    eventually(|| {
        let texts: String = relay.nova.calls().iter().map(|c| c["text"].to_string()).collect();
        texts.contains("from before") && texts.contains("new")
    })
    .await;
    assert_eq!(relay.atlas.wait(1).await[0]["text"], "meanwhile");
    assert!(!relay.dir.join("arrived-while-checking.jsonl").exists());
    relay.stop().await;

    // Stopped before a decision: the message was not taken, and the file says so.
    let mut relay = relay_with("trial-back", |t| t, |dir| std::fs::write(marker(dir), "").unwrap()).await;
    let tg = relay.mocks["tg"].clone();
    let sent = tokio::spawn(async move { tg.send(message("3", "42", "42", "too early")).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let _ = relay.stop.take().unwrap().send(());
    relay.done.await.unwrap().unwrap();
    assert!(sent.await.unwrap().is_err());
    assert!(marker(&relay.dir).exists() && relay.nova.calls().is_empty());
    let _ = std::fs::remove_dir_all(&relay.dir);
}

/// A relay that checked an update while Atlas was off, and keeps a message for it.
async fn kept_for_atlas(name: &str) -> Relay {
    let marker = |dir: &Path| dir.join("checking-update");
    let off = |t: String| t.replacen("name = \"Atlas\"", "name = 7", 1);
    let relay = relay_with(name, off, |dir| std::fs::write(marker(dir), "").unwrap()).await;
    let first = message("w1", WA_CHAT, "15550100100", "for Atlas only");
    assert!(relay.mocks["wa"].send(first).await.unwrap().accepted);
    std::fs::remove_file(marker(&relay.dir)).unwrap();
    // Taken once the check is over.
    relay.mocks["tg"].send(message("1", "42", "42", "for Nova")).await.unwrap();
    assert_eq!(relay.nova.wait(1).await[0]["text"], "for Nova");
    relay
}

fn edit_file(dir: &Path, edit: impl FnOnce(String) -> String) {
    let file = dir.join("relay.toml");
    let text = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, edit(text.replacen("name = 7", "name = \"Atlas\"", 1))).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_that_is_turned_on_gets_what_was_kept_for_it() {
    let relay = kept_for_atlas("kept-on").await;
    edit_file(&relay.dir, |t| t);
    let owner = relay.key("");
    let body = Some(json!({"quietMs": 50}));
    assert_eq!(relay.call(&owner, None, "PUT /v1/bots/atlas", body).await.0, 200);
    assert_eq!(relay.atlas.wait(1).await[0]["text"], "for Atlas only");
    assert!(!relay.dir.join("arrived-while-checking.jsonl").exists());
    assert_eq!(relay.nova.calls().len(), 1);
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_kept_for_a_bot_never_goes_to_another() {
    let (dir, nova, atlas) = kept_for_atlas("kept-given").await.end().await;
    // The chat is Nova's from now on.
    edit_file(&dir, |t| {
        let at = t.find("id = \"wa\"").unwrap();
        format!("{}{}", &t[..at], t[at..].replacen("bot = \"atlas\"", "bot = \"nova\"", 1))
    });
    let relay = run_in(dir, nova, atlas).await;
    assert_eq!(relay.atlas.wait(1).await[0]["text"], "for Atlas only");
    let next = message("w2", WA_CHAT, "15550100100", "for Nova now");
    assert!(relay.mocks["wa"].send(next).await.unwrap().accepted);
    assert_eq!(relay.nova.wait(2).await[1]["text"], "for Nova now");
    assert_eq!((relay.nova.calls().len(), relay.atlas.calls().len()), (2, 1));
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_update_that_goes_back_loses_no_message() {
    let marker = |dir: &Path| dir.join("checking-update");
    let relay = relay_with("trial-kept", |t| t, |dir| std::fs::write(marker(dir), "").unwrap()).await;
    let (tg, wa) = (relay.mocks["tg"].clone(), relay.mocks["wa"].clone());
    // The databases as they were copied before the update.
    let copies: Vec<(PathBuf, Vec<u8>)> = ["connections.db", "bots/nova/relay.db", "bots/atlas/relay.db"]
        .map(|f| relay.dir.join(f))
        .into_iter()
        .map(|f| {
            // Everything in the one file.
            let store = relay_store::Store::open(&f).unwrap();
            drop(store);
            let bytes = std::fs::read(&f).unwrap();
            (f, bytes)
        })
        .collect();
    let telegram = tokio::spawn(async move { tg.send(message("1", "42", "42", "on Telegram")).await });
    let private = with_file(&wa, message("w1", WA_CHAT, "15550100100", "a file"), "a.txt", "content");
    assert!(wa.send(private).await.unwrap().accepted);
    let group = in_group(message("w2", WA_GROUP, "15550100100", "in the group"), true);
    assert!(wa.send(group).await.unwrap().accepted);
    // What the connection says after a message is heard: a broken update must not look sound.
    let sink = wa.sink.lock().unwrap().clone().unwrap();
    sink.status(Status::new(ConnectorState::LoggedOut, None)).await;
    let owner = relay.key("");
    let mut state = Value::Null;
    for _ in 0..100 {
        let (_, view) = relay.call(&owner, None, "GET /v1/connectors", None).await;
        let list = view["connectors"].as_array().unwrap().clone();
        state = list.iter().find(|c| c["id"] == "wa").unwrap()["state"].clone();
        if state == "loggedOut" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(state, "loggedOut");
    let (dir, nova, atlas) = relay.end().await;
    assert!(telegram.await.unwrap().is_err(), "Telegram offers it again");
    assert!(marker(&dir).exists() && nova.calls().is_empty() && atlas.calls().is_empty());

    // The version before, with the copies.
    for (file, bytes) in copies {
        eventually(|| !relay_store::Store::in_use(&file).unwrap()).await;
        for more in ["db-wal", "db-shm"] {
            let _ = std::fs::remove_file(file.with_extension(more));
        }
        std::fs::write(&file, bytes).unwrap();
    }
    std::fs::remove_file(marker(&dir)).unwrap();
    let relay = run_in(dir, nova, atlas).await;
    let got = relay.atlas.wait(1).await;
    assert_eq!(got[0]["text"], "a file");
    let path = got[0]["attachments"][0]["path"].as_str().unwrap_or_else(|| panic!("{got:?}"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "content");
    assert_eq!(relay.nova.wait(1).await[0]["text"], "in the group");
    // Once.
    let (dir, nova, atlas) = relay.end().await;
    let relay = run_in(dir, nova, atlas).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!((relay.nova.calls().len(), relay.atlas.calls().len()), (1, 1));
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_the_relay_did_not_make_stays_when_its_bot_goes() {
    let elsewhere =
        |t: String| t.replacen("name = \"Atlas\"", "name = \"Atlas\"\nstate_dir = \"elsewhere\"", 1);
    // A folder left from a removal that could not finish goes at the start.
    let left = |dir: &Path| {
        std::fs::create_dir_all(dir.join("bots/old/inbox")).unwrap();
        std::fs::write(dir.join("bots/old/removed"), "").unwrap();
        std::fs::write(dir.join("bots/old/inbox/a.txt"), "x").unwrap();
    };
    let relay = relay_with("folder", elsewhere, left).await;
    assert!(!relay.dir.join("bots/old").exists());
    let (status, body) = relay.call(&relay.key(""), None, "DELETE /v1/bots/atlas", None).await;
    assert_eq!((status, &body["folder"]), (200, &json!(relay.dir.join("elsewhere"))));
    assert!(relay.dir.join("elsewhere/relay.db").exists());
    relay.stop().await;
}

/// The starts of a relay that ended unexpectedly three times just now.
fn crashed(dir: &Path) {
    let now = relay_core::time::now_ms();
    let starts = json!([now - 3000, now - 2000, now - 1000]);
    std::fs::write(dir.join("starts.json"), starts.to_string()).unwrap();
}

/// A message a bot has waiting, with the attempts it has behind it.
fn waiting(dir: &Path, bot: &str, channel: &str, message: &Inbound, attempts: usize) {
    let dir = dir.join("bots").join(bot);
    std::fs::create_dir_all(&dir).unwrap();
    let store = relay_store::Store::open(&dir.join("relay.db")).unwrap();
    store.buffer_add(channel, message).unwrap();
    for _ in 0..attempts {
        store.buffer_attempt(channel, message).unwrap();
    }
}

/// A voice note or picture whose file the connection still has.
fn with_reference(mut m: Inbound) -> Inbound {
    let mut media = Media::default();
    media.reference = Some("later".into());
    media.mime = "image/jpeg".into();
    m.kind = MessageKind::Image;
    m.media = Some(media);
    m
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_that_waited_through_the_crashes_are_delivered() {
    let relay = relay_with(
        "waited",
        |t| t,
        |dir| {
            crashed(dir);
            waiting(dir, "nova", "telegram", &message("1", "42", "42", "still here"), 3);
            waiting(dir, "nova", "telegram", &with_reference(message("2", NOVA_GROUP, "42", "a picture")), 3);
        },
    )
    .await;
    let owner = relay.key("");
    assert_eq!(relay.call(&owner, None, "DELETE /v1/held/bots/nova", None).await.0, 200);
    assert_eq!(relay.nova.wait(1).await[0]["text"], "still here");
    // The one whose file its connection has waits for that.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(relay.nova.texts(), ["still here"]);
    assert_eq!(relay.call(&owner, None, "DELETE /v1/held/connectors/tg", None).await.0, 200);
    assert_eq!(relay.nova.wait(2).await[1]["text"], "a picture");
    assert_eq!(relay.mocks["tg"].texts(), [], "nobody is told that something was dropped");
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_message_that_was_worked_on_is_given_up() {
    let breaks = with_reference(message("1", "42", "42", "breaks it"));
    let innocent = with_reference(message("2", NOVA_GROUP, "42", "innocent"));
    let relay = relay_with(
        "culprit",
        |t| t,
        |dir| {
            crashed(dir);
            waiting(dir, "nova", "telegram", &breaks, 3);
            waiting(dir, "nova", "telegram", &innocent, 3);
        },
    )
    .await;
    let tg = &relay.mocks["tg"];
    tg.downloads_hang.store(true, Ordering::SeqCst);
    let owner = relay.key("");
    for part in ["DELETE /v1/held/connectors/tg", "DELETE /v1/held/bots/nova"] {
        assert_eq!(relay.call(&owner, None, part, None).await.0, 200);
    }
    eventually(|| tg.count() == 1).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let store = relay_store::Store::open(&relay.dir.join("bots").join("nova").join("relay.db")).unwrap();
    let mut attempts: Vec<i64> = store.buffered().unwrap().iter().map(|b| b.attempts).collect();
    attempts.sort();
    assert_eq!(attempts, [0, 1], "one at a time, and only that one counts");
    drop(store);
    relay.done.abort();
    let _ = std::fs::remove_dir_all(&relay.dir);

    // After it ended the relay twice more it has no attempt left, and gets no new ones.
    let relay = relay_with(
        "culprit-again",
        |t| t,
        |dir| {
            crashed(dir);
            waiting(dir, "nova", "telegram", &breaks, 3);
            waiting(dir, "nova", "telegram", &innocent, 0);
            let store = relay_store::Store::open(&dir.join("bots").join("nova").join("relay.db")).unwrap();
            store.set_kv("relay:recounted", "1").unwrap();
        },
    )
    .await;
    let tg = &relay.mocks["tg"];
    let owner = relay.key("");
    assert_eq!(relay.call(&owner, None, "DELETE /v1/held/bots/nova", None).await.0, 200);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(tg.count(), 0);
    // The chat hears of it once its connection is there.
    assert_eq!(relay.call(&owner, None, "DELETE /v1/held/connectors/tg", None).await.0, 200);
    eventually(|| !tg.texts().is_empty()).await;
    assert_eq!(relay.nova.wait(1).await[0]["text"], "innocent");
    let told = tg.texts();
    assert!(told.len() == 1 && told[0].0 == "42" && told[0].1.contains("was dropped"), "{told:?}");
    relay.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_requested_stop_never_counts_however_long_it_takes() {
    let mut relay = relay("slow-stop").await;
    relay.nova.hangs.store(true, Ordering::SeqCst);
    relay.mocks["tg"].send(message("1", "42", "42", "on its way")).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let starts = relay.dir.join("starts.json");
    assert!(starts.exists());
    let _ = relay.stop.take().unwrap().send(());
    eventually(|| !starts.exists()).await;
    assert!(!relay.done.is_finished(), "it still waits for the webhook");
    // Whoever asked loses patience.
    relay.done.abort();
    let _ = (&mut relay.done).await;
    assert!(!starts.exists());
    let _ = std::fs::remove_dir_all(&relay.dir);
}
