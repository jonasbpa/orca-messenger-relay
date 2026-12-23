//! A settings file for one bot, as version 0.4.0 reads it. The expected texts were written by
//! that version: its bots and connectors must see no difference.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use relay_connector::{
    Capabilities, Command, CommandResult, Connector, ConnectorContext, ConnectorError, ConnectorInfo,
    EventSink, Group, Inbound, InitializeResult, Media, MessageKind, Quoted, TextCaps,
};
use relay_server::config::Env;
use relay_server::{ConnectorFactory, RunOptions};
use serde_json::Value;

type Started = Arc<Mutex<Vec<(String, EventSink, Value, String)>>>;

struct Mock(Started);

#[async_trait]
impl Connector for Mock {
    fn kind(&self) -> &str {
        "mock"
    }

    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError> {
        let p = &ctx.params;
        self.0.lock().unwrap().push((
            p.instance.clone(),
            ctx.events.clone(),
            p.settings.clone(),
            p.inbox_dir.clone(),
        ));
        let mut caps = Capabilities::default();
        caps.text = Some(TextCaps::new(4000, "whatsapp"));
        Ok(InitializeResult::new(ConnectorInfo::new("mock", "mock", "0"), caps))
    }

    async fn call(&self, _: Command) -> Result<CommandResult, ConnectorError> {
        Ok(CommandResult::sent(Some("101".into())))
    }

    async fn shutdown(&self) -> Result<(), ConnectorError> {
        Ok(())
    }
}

type Bodies = Arc<Mutex<Vec<String>>>;

async fn hook(axum::extract::State(bodies): axum::extract::State<Bodies>, body: String) {
    bodies.lock().unwrap().push(body);
}

fn message(id: &str, chat: &str, sender: &str, text: &str) -> Inbound {
    let mut m = Inbound::new(id, chat, sender, 1_700_000_000);
    m.text = text.into();
    m.kind = MessageKind::Text;
    m.sender_name = Some("Ana".into());
    m
}

/// The body without what differs in each run: the test's folder and the event id.
fn steady(body: &str, dir: &std::path::Path) -> String {
    let folder = serde_json::to_string(dir).unwrap();
    let body = body.replace(folder.trim_matches('"'), "<dir>").replace("\\\\", "/");
    let (before, rest) = body.split_once("\"eventId\":\"msg_").expect("an event id");
    let (id, after) = rest.split_once('"').unwrap();
    assert_eq!(id.len(), 32);
    format!("{before}\"eventId\":\"msg_*\"{after}")
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{what}: not in time");
}

#[tokio::test(flavor = "multi_thread")]
async fn bots_and_connectors_see_what_they_saw_before() {
    let dir = std::env::temp_dir().join(format!("relay-one-bot-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let bodies = Bodies::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/hook", listener.local_addr().unwrap());
    let app = axum::Router::new().route("/hook", axum::routing::post(hook)).with_state(bodies.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let file = dir.join("relay.toml");
    let text = format!(
        r#"bot_name = "Nova"
orca_bot_id = "nova"
state_dir = "data"

[api]
listen = "127.0.0.1:{port}"
token = "0123456789abcdef0123456789abcdef"

[webhook]
url = "{url}"

[debounce]
quiet_ms = 1000

[[connector]]
id = "telegram"
kind = "telegram"
[connector.settings]
token = "111:invented"
allowed = [42, "43"]
groups = "all"
allowedGroups = ["-1001"]
autoLeave = true

[[connector]]
id = "second"
kind = "whatsapp-rust"
channel = "whatsapp"
[connector.settings]
allowed = ["+1 555 010 0100"]
"#
    );
    std::fs::write(&file, text).unwrap();
    let config = relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap();
    let started = Started::default();
    let mocks = started.clone();
    let factory: ConnectorFactory = Arc::new(move |_| Some(Arc::new(Mock(mocks.clone())) as _));
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let run = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory, legacy_telegram: None, discovery: None },
        async move {
            let _ = stopped.await;
        },
    ));
    until("start", || started.lock().unwrap().len() == 2).await;
    let connectors: Vec<(String, EventSink, String)> = started
        .lock()
        .unwrap()
        .iter()
        .map(|(id, sink, settings, inbox)| {
            assert_eq!(std::path::Path::new(inbox), dir.join("data").join("inbox"));
            (id.clone(), sink.clone(), settings.to_string())
        })
        .collect();

    let sink = |id: &str| connectors.iter().find(|c| c.0 == id).unwrap().1.clone();
    let inbox = dir.join("data").join("inbox");
    std::fs::create_dir_all(&inbox).unwrap();
    std::fs::write(inbox.join("note.txt"), "a note").unwrap();
    sink("telegram").inbound(message("1", "42", "42", "first")).await.unwrap();
    let mut second = message("2", "42", "42", "second");
    let mut quoted = Quoted::default();
    quoted.id = "1".into();
    second.quoted = Some(quoted);
    sink("telegram").inbound(second).await.unwrap();
    until("the burst", || bodies.lock().unwrap().len() == 1).await;
    let mut group = message("3", "-1001", "43", "in the group");
    group.group = Some(Group::named(Some("Team".into())));
    sink("telegram").inbound(group).await.unwrap();
    until("the group", || bodies.lock().unwrap().len() == 2).await;
    let mut document = message("A1", "15550100100@s.whatsapp.net", "15550100100", "");
    document.kind = MessageKind::Document;
    let mut media = Media::new("text/plain");
    media.path = Some(inbox.join("note.txt").to_string_lossy().into_owned());
    document.media = Some(media);
    sink("second").inbound(document).await.unwrap();
    until("the file", || bodies.lock().unwrap().len() == 3).await;
    let mut got: Vec<String> = connectors.iter().map(|c| c.2.clone()).collect();
    let sent = bodies.lock().unwrap().clone();
    got.extend(sent.iter().map(|b| steady(b, &dir)));
    assert_eq!(got, EXPECTED);
    stop.send(()).unwrap();
    run.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// The settings each connector got, then the webhook bodies (an event id is random per relay).
const EXPECTED: [&str; 5] = [
    r#"{"allowed":[42,"43"],"allowedGroups":["-1001"],"autoLeave":true,"groups":"all","token":"111:invented"}"#,
    r#"{"allowed":["+1 555 010 0100"]}"#,
    r#"{"channel":"telegram","chatId":"42","from":"42","fromName":"Ana","messageId":"2","text":"first\nsecond","replyTo":"1","attachments":[],"ts":"2023-11-14T22:13:20.000Z","eventId":"msg_*","messages":[{"channel":"telegram","chatId":"42","from":"42","fromName":"Ana","messageId":"1","text":"first","attachments":[],"ts":"2023-11-14T22:13:20.000Z"},{"channel":"telegram","chatId":"42","from":"42","fromName":"Ana","messageId":"2","text":"second","replyTo":"1","attachments":[],"ts":"2023-11-14T22:13:20.000Z"}]}"#,
    r#"{"channel":"telegram","chatId":"-1001","from":"43","fromName":"Ana","messageId":"3","text":"in the group","attachments":[],"ts":"2023-11-14T22:13:20.000Z","group":{"name":"Team"},"eventId":"msg_*","messages":[{"channel":"telegram","chatId":"-1001","from":"43","fromName":"Ana","messageId":"3","text":"in the group","attachments":[],"ts":"2023-11-14T22:13:20.000Z","group":{"name":"Team"}}]}"#,
    r#"{"channel":"whatsapp","chatId":"15550100100@s.whatsapp.net","from":"15550100100","fromName":"Ana","messageId":"A1","text":"","attachments":[{"path":"<dir>/data/inbox/note.txt","mime":"text/plain","name":"note.txt"}],"ts":"2023-11-14T22:13:20.000Z","eventId":"msg_*","messages":[{"channel":"whatsapp","chatId":"15550100100@s.whatsapp.net","from":"15550100100","fromName":"Ana","messageId":"A1","text":"","attachments":[{"path":"<dir>/data/inbox/note.txt","mime":"text/plain","name":"note.txt"}],"ts":"2023-11-14T22:13:20.000Z"}]}"#,
];
