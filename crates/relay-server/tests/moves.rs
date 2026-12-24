//! A relay for one bot moves into the one for several, and back: its history, its login and its
//! settings, with nothing lost when a step fails or the relay stops halfway.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::State;
use axum::routing::post;
use relay_connector::{
    Capabilities, Command, CommandResult, Connector, ConnectorContext, ConnectorError, ConnectorInfo,
    ConnectorState, EventSink, Inbound, InitializeResult, Status, TextCaps,
};
use relay_server::config::Env;
use relay_server::{ConnectorFactory, Exit, RunOptions};
use serde_json::{Value, json};

/// The accounts behind the logins: a WhatsApp connection has the one its folder names.
#[derive(Default)]
struct World {
    /// Connections started, by the folder of each.
    sinks: Mutex<HashMap<String, EventSink>>,
    settings: Mutex<HashMap<String, Value>>,
    /// Logins that do not work any more.
    broken: Mutex<bool>,
    /// A file that is there as soon as the moved connection starts: its way back is taken.
    in_the_way: Mutex<Option<PathBuf>>,
}

struct Mock {
    kind: String,
    world: Arc<World>,
}

#[async_trait]
impl Connector for Mock {
    fn kind(&self) -> &str {
        "mock"
    }

    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError> {
        let id = ctx.params.instance.clone();
        let platform = if self.kind == "telegram" { "telegram" } else { "whatsapp" };
        self.world.settings.lock().unwrap().insert(id.clone(), ctx.params.settings.clone());
        self.world.sinks.lock().unwrap().insert(id.clone(), ctx.events.clone());
        if id == "whatsapp-2"
            && let Some(file) = self.world.in_the_way.lock().unwrap().take()
        {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x").unwrap();
        }
        let login = std::fs::read_to_string(Path::new(&ctx.params.state_dir).join("login"));
        let broken = *self.world.broken.lock().unwrap();
        let mut status = match (platform, login) {
            ("telegram", _) => Status::new(ConnectorState::Connected, None),
            (_, Ok(_)) if !broken => Status::new(ConnectorState::Connected, None),
            _ => Status::new(ConnectorState::LoggedOut, None),
        };
        status.account = Some(if platform == "telegram" { "nova_bot" } else { "15550100999" }.to_string());
        let events = ctx.events.clone();
        tokio::spawn(async move { events.status(status).await });
        let mut caps = Capabilities::default();
        caps.text = Some(TextCaps::new(4000, "whatsapp"));
        caps.groups = Some(true);
        caps.files = Some(relay_connector::FileCaps::new(1 << 20, true, true));
        Ok(InitializeResult::new(ConnectorInfo::new("mock", platform, "0"), caps))
    }

    async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        Ok(match command {
            Command::SendText(_) | Command::SendFile(_) => CommandResult::sent(Some("900".into())),
            _ => CommandResult::Empty,
        })
    }

    async fn shutdown(&self) -> Result<(), ConnectorError> {
        Ok(())
    }
}

type Bodies = Arc<Mutex<Vec<String>>>;

async fn hook() -> (String, Bodies) {
    let bodies = Bodies::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/hook", listener.local_addr().unwrap());
    let take = |State(b): State<Bodies>, body: String| async move { b.lock().unwrap().push(body) };
    let app = axum::Router::new().route("/hook", post(take)).with_state(bodies.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, bodies)
}

async fn eventually(mut done: impl FnMut() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("did not happen in time");
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

const API_TOKEN: &str = "nova-0123456789abcdef0123456789ab";
const GROUP: &str = "120300000000000001@g.us";

struct Running {
    base: String,
    world: Arc<World>,
    instances: PathBuf,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    done: tokio::task::JoinHandle<anyhow::Result<Exit>>,
}

/// Runs the relay of a settings file, again after each restart it asks for.
async fn run(file: &Path, world: &Arc<World>, instances: &Path) -> Running {
    let base_dir = file.parent().unwrap().to_path_buf();
    let load = {
        let (file, dir) = (file.to_path_buf(), base_dir);
        move || relay_server::config::load(Some(&file), &Env::new(), &dir).unwrap()
    };
    let config = load();
    let base = format!("http://{}", config.api.listen);
    let name = if config.central.is_some() {
        "shared.json".to_string()
    } else {
        format!("relay-{}.json", config.api.listen.port())
    };
    let (world, seen) = (world.clone(), world.clone());
    let factory: ConnectorFactory = Arc::new(move |c| {
        Some(Arc::new(Mock { kind: c.kind.clone(), world: world.clone() }) as Arc<dyn Connector>)
    });
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let stopped = futures_util::FutureExt::shared(stopped);
    let discovery = instances.to_path_buf();
    let done = tokio::spawn(async move {
        let mut config = config;
        loop {
            let options = RunOptions {
                factory: factory.clone(),
                legacy_telegram: None,
                discovery: Some(discovery.clone()),
            };
            let stopped = stopped.clone();
            let end = relay_server::run(config, options, async move {
                let _ = stopped.await;
            })
            .await?;
            if end == Exit::Stopped {
                return Ok(end);
            }
            config = load();
        }
    });
    let there = instances.join(name);
    eventually(|| there.exists() || done.is_finished()).await;
    assert!(there.exists(), "{:?}", done.await);
    Running { base, world: seen, instances: instances.to_path_buf(), stop: Some(stop), done }
}

impl Running {
    fn owner(&self) -> String {
        let v: Value =
            serde_json::from_slice(&std::fs::read(self.instances.join("shared.json")).unwrap()).unwrap();
        v["token"].as_str().unwrap().into()
    }

    async fn call(&self, path: &str, body: Option<Value>) -> (u16, Value) {
        ask(&self.base, &self.owner(), path, body).await
    }

    async fn stop(mut self) {
        let _ = self.stop.take().unwrap().send(());
        self.done.await.unwrap().unwrap();
        // The next relay has connections of the same names: `send` waits for those.
        self.world.sinks.lock().unwrap().clear();
    }
}

async fn ask(base: &str, key: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let (method, path) = path.split_once(' ').unwrap();
    let mut req =
        reqwest::Client::new().request(method.parse().unwrap(), format!("{base}{path}")).bearer_auth(key);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.unwrap();
    (res.status().as_u16(), res.json().await.unwrap_or_default())
}

fn message(id: &str, chat: &str, sender: &str, text: &str) -> Inbound {
    let mut m = Inbound::new(id, chat, sender, relay_core::time::now_ms());
    m.text = text.into();
    m
}

struct Setup {
    dir: PathBuf,
    old: PathBuf,
    shared: PathBuf,
    instances: PathBuf,
    world: Arc<World>,
    bodies: Bodies,
    old_port: u16,
}

/// Nova's own relay, which ran and has a history, and the settings of a relay for several with
/// Atlas in it.
async fn setup(name: &str) -> Setup {
    let dir = std::env::temp_dir().join(format!("relay-moves-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    for part in ["old/config", "old/data/connectors/whatsapp", "shared", "instances"] {
        std::fs::create_dir_all(dir.join(part)).unwrap();
    }
    let dir = std::fs::canonicalize(&dir).unwrap();
    let (url, bodies) = hook().await;
    let (old_port, port) = (free_port(), free_port());
    std::fs::write(dir.join("old/config/secret.txt"), "webhook-token\n").unwrap();
    std::fs::write(dir.join("old/data/connectors/whatsapp/login"), "the login").unwrap();
    let data = dir.join("old").join("data").to_string_lossy().replace('\\', "/");
    let old = dir.join("old/config/relay.toml");
    std::fs::write(
        &old,
        format!(
            r#"# Nova's relay.
bot_name = "Nova"
orca_bot_id = "nova"
state_dir = "{data}"

[api]
listen = "127.0.0.1:{old_port}"
token = "{API_TOKEN}"
restrict_files = true
send_dirs = ["{data}/outbox"]

[webhook]
url = "{url}"
token_file = "secret.txt"

[debounce]
quiet_ms = 100

[[connector]]
id = "telegram"
kind = "telegram"
[connector.settings]
token = "123:abc"
allowed = ["42"]

[[connector]]
id = "whatsapp"
kind = "whatsapp-rust"
channel = "whatsapp"
[connector.settings]
db = "{data}/connectors/whatsapp/login"
allowed = "15550100100, 15550100101"
groups = "all"
allowedGroups = ["{GROUP}"]
groupSenders = "anyone"
autoLeave = true
"#
        ),
    )
    .unwrap();
    let shared = dir.join("shared/relay.toml");
    std::fs::write(
        &shared,
        format!(
            r#"version = 2
state_dir = "data"

[api]
listen = "127.0.0.1:{port}"

[[bot]]
id = "atlas"
name = "Atlas"

[[connection]]
id = "whatsapp"
kind = "whatsapp-rust"
channel = "whatsapp"
bot = "atlas"
enabled = false
people = []
"#
        ),
    )
    .unwrap();
    let s =
        Setup { instances: dir.join("instances"), dir, old, shared, world: Arc::default(), bodies, old_port };
    let own = run(&s.old, &s.world, &s.instances).await;
    s.send("whatsapp", message("1", "15550100100@s.whatsapp.net", "15550100100", "first")).await;
    eventually(|| s.texts().len() == 1).await;
    // How far Telegram was read, as its connector keeps it.
    let store = relay_store::Store::open(&s.dir.join("old/data/relay.db")).unwrap();
    store.connector_state("telegram").set("offset", "77");
    own.stop().await;
    s
}

impl Setup {
    async fn send(&self, connection: &str, m: Inbound) {
        // The relay answers before its connections started.
        eventually(|| self.world.sinks.lock().unwrap().contains_key(connection)).await;
        let sink = self.world.sinks.lock().unwrap().get(connection).cloned().unwrap();
        assert!(sink.inbound(m).await.unwrap().accepted);
    }

    fn texts(&self) -> Vec<String> {
        let bodies = self.bodies.lock().unwrap();
        bodies
            .iter()
            .map(|b| serde_json::from_str::<Value>(b).unwrap()["text"].as_str().unwrap().to_string())
            .collect()
    }

    fn offset(&self, database: &str, id: &str) -> Option<String> {
        let store = relay_store::Store::open(&self.dir.join(database)).unwrap();
        store.connector_state(id).get("offset").filter(|v| !v.is_empty())
    }

    fn ask(&self) -> Value {
        json!({"config": self.old})
    }

    fn login(&self, folder: &str) -> bool {
        self.dir.join(folder).join("login").exists()
    }

    fn retired(&self) -> PathBuf {
        self.old.with_file_name("relay.toml.moved")
    }
}

fn connection<'a>(view: &'a Value, id: &str) -> &'a Value {
    view["connectors"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_relay_moves_with_everything_and_back_with_what_changed() {
    let s = setup("there-and-back").await;
    let before = std::fs::read_to_string(&s.old).unwrap();
    let relay = run(&s.shared, &s.world, &s.instances).await;

    // Asking changes nothing.
    let mut check = s.ask();
    check["check"] = json!(true);
    let (status, plan) = relay.call("POST /v1/moves", Some(check)).await;
    assert_eq!((status, &plan["bot"]["name"]), (200, &json!("Nova")), "{plan}");
    assert_eq!(plan["connections"], json!(["telegram", "whatsapp-2"]));
    assert!(s.old.exists() && s.login("old/data/connectors/whatsapp"));

    let (status, moved) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert_eq!(status, 200, "{moved}");
    let (status, again) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert_eq!((status, &again["error"]), (409, &json!("That relay is in the shared one already.")));
    assert!(s.login("shared/data/connectors/whatsapp-2") && !s.login("old/data/connectors/whatsapp"));
    assert!(!s.old.exists() && s.retired().exists());
    assert_eq!(s.offset("shared/data/connections.db", "telegram").as_deref(), Some("77"));
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!(view["problems"], json!([]));
    let bot = view["bots"].as_array().unwrap().iter().find(|b| b["id"] == "nova").unwrap().clone();
    assert_eq!((&bot["running"], &bot["webhook"]["configured"]), (&json!(true), &json!(true)));
    let wa = connection(&view, "whatsapp-2");
    assert_eq!((&wa["state"], &wa["bot"]), (&json!("connected"), &json!("nova")), "{wa}");
    // A path in the connection's folder went with it.
    let db = s.world.settings.lock().unwrap()["whatsapp-2"]["db"].as_str().unwrap().replace('\\', "/");
    assert!(db.ends_with("shared/data/connectors/whatsapp-2/login"), "{db}");
    let this = &view["moves"][0];
    assert_eq!((&this["undoBlocked"], &this["unfinished"]), (&Value::Null, &json!(false)));

    // Messages arrive, a group still reads everyone, and the bot finds its old messages.
    s.send("whatsapp-2", message("2", "15550100101@s.whatsapp.net", "15550100101", "second")).await;
    let mut m = message("3", GROUP, "15550100777", "in the group");
    m.group = Some(relay_connector::Group::named(None));
    s.send("whatsapp-2", m).await;
    eventually(|| s.texts().len() == 3).await;

    // The old address answers with the old token, for this bot only.
    let door = format!("http://127.0.0.1:{}", s.old_port);
    let history = "GET /v1/history?channel=whatsapp&chatId=15550100100@s.whatsapp.net";
    let (status, found) = ask(&door, API_TOKEN, history, None).await;
    assert_eq!((status, &found["messages"][0]["text"]), (200, &json!("first")), "{found}");
    let old_file: Value = serde_json::from_slice(
        &std::fs::read(s.instances.join(format!("relay-{}.json", s.old_port))).unwrap(),
    )
    .unwrap();
    assert_eq!((&old_file["orcaBotId"], &old_file["movedTo"]), (&json!("nova"), &json!("shared.json")));
    let key = old_file["token"].as_str().unwrap();
    let (status, own) = ask(&door, key, "GET /v1/status", None).await;
    assert_eq!((status, own["connectors"].as_array().unwrap().len()), (200, 2));
    assert_eq!(own["connectors"][1]["channel"], "whatsapp");
    for (key, path) in [
        (relay.owner().as_str(), "GET /v1/status"),
        (key, "GET /v1/connectors"),
        (API_TOKEN, "POST /v1/shutdown"),
        ("wrong", history),
    ] {
        let (status, _) = ask(&door, key, path, None).await;
        assert!(matches!(status, 403 | 404), "{path}: {status}");
    }
    assert_eq!(ask(&relay.base, API_TOKEN, history, None).await.0, 403);

    // It is all there after a restart too.
    relay.stop().await;
    assert!(!s.instances.join(format!("relay-{}.json", s.old_port)).exists());
    let relay = run(&s.shared, &s.world, &s.instances).await;
    assert_eq!(ask(&door, API_TOKEN, history, None).await.0, 200);

    // People and groups change; while another bot answers there, the move cannot be undone.
    let edit =
        json!({"addAllowed": ["15550100102"], "routes": [{"id": "120300000000000002@g.us", "bot": "atlas"}]});
    let (status, said) = relay.call("PUT /v1/connectors/whatsapp-2", Some(edit)).await;
    assert_eq!(status, 200, "{said}");
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    let this = view["moves"][0].clone();
    assert!(this["undoBlocked"].as_str().unwrap().starts_with("Atlas also answers"), "{this}");
    let undo = format!("DELETE /v1/moves/{}", this["id"].as_str().unwrap());
    assert_eq!(relay.call(&undo, None).await.0, 409);
    let edit = json!({"routes": [{"id": "120300000000000002@g.us", "bot": "nova", "read": "all", "senders": "anyone"}]});
    assert_eq!(relay.call("PUT /v1/connectors/whatsapp-2", Some(edit)).await.0, 200);
    s.send("telegram", message("4", "42", "42", "third")).await;
    eventually(|| s.texts().len() == 4).await;

    let (status, said) = relay.call(&undo, None).await;
    assert_eq!((status, &said["notes"]), (200, &json!([])), "{said}");
    assert!(s.login("old/data/connectors/whatsapp") && !s.login("shared/data/connectors/whatsapp-2"));
    assert!(s.old.exists() && !s.retired().exists());
    let after = std::fs::read_to_string(&s.old).unwrap();
    assert!(after.contains("15550100102") && after.contains("120300000000000002@g.us"));
    // Nothing else changed in the file.
    let same = |t: &str| t.lines().filter(|l| !l.contains("allowed")).map(String::from).collect::<Vec<_>>();
    assert_eq!(same(&before), same(&after));
    assert_eq!(s.offset("old/data/relay.db", "telegram").as_deref(), Some("77"));
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!((view["bots"].as_array().unwrap().len(), &view["moves"]), (1, &json!([])));
    // Its own relay runs again next to the shared one, with every message.
    let own = run(&s.old, &s.world, &s.instances).await;
    s.send("whatsapp", message("5", "15550100102@s.whatsapp.net", "15550100102", "back")).await;
    eventually(|| s.texts().len() == 5).await;
    let (_, found) = ask(&own.base, API_TOKEN, "GET /v1/history?channel=telegram&chatId=42", None).await;
    assert_eq!(found["messages"][0]["text"], "third", "{found}");
    own.stop().await;
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_move_that_fails_goes_back_by_itself() {
    let s = setup("fails").await;
    let settings = std::fs::read_to_string(&s.old).unwrap();
    let relay = run(&s.shared, &s.world, &s.instances).await;
    let shared = std::fs::read_to_string(&s.shared).unwrap();

    // The old relay still runs: its port says so.
    let taken = std::net::TcpListener::bind(("127.0.0.1", s.old_port)).unwrap();
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert!(status == 409 && said["error"].as_str().unwrap().contains("still runs"), "{said}");
    drop(taken);

    *s.world.broken.lock().unwrap() = true;
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert_eq!((status, &said["error"]), (409, &json!("Its connection whatsapp asked to be linked again.")));
    assert_eq!(std::fs::read_to_string(&s.old).unwrap(), settings);
    assert!(s.login("old/data/connectors/whatsapp") && !s.login("shared/data/connectors/whatsapp-2"));
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!((view["bots"].as_array().unwrap().len(), &view["moves"]), (1, &json!([])));
    assert_eq!(std::fs::read_to_string(&s.shared).unwrap().trim(), shared.trim());

    // The next try works, under the same names.
    *s.world.broken.lock().unwrap() = false;
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert_eq!(status, 200, "{said}");
    assert!(s.login("shared/data/connectors/whatsapp-2"));

    // A bot that leaves for good takes the move and the old address with it.
    assert_eq!(relay.call("DELETE /v1/bots/nova", None).await.0, 200);
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!(view["moves"], json!([]));
    eventually(|| std::net::TcpListener::bind(("127.0.0.1", s.old_port)).is_ok()).await;
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_move_the_relay_was_stopped_in_goes_back_at_the_next_start() {
    let s = setup("halfway").await;
    let relay = run(&s.shared, &s.world, &s.instances).await;
    assert_eq!(relay.call("POST /v1/moves", Some(s.ask())).await.0, 200);
    relay.stop().await;
    // As if the end of the move was never written down.
    let mut notes = std::fs::read_dir(s.dir.join("shared/data/moves")).unwrap().map(|f| f.unwrap().path());
    let record = notes.find(|f| f.extension().is_some_and(|e| e == "json")).unwrap();
    let text = std::fs::read_to_string(&record).unwrap();
    std::fs::write(&record, text.replace("\"here\"", "\"going\"")).unwrap();

    let relay = run(&s.shared, &s.world, &s.instances).await;
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!((view["bots"].as_array().unwrap().len(), &view["moves"]), (1, &json!([])));
    assert!(s.old.exists() && s.login("old/data/connectors/whatsapp"));
    assert_eq!(s.offset("old/data/relay.db", "telegram").as_deref(), Some("77"));
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_relay_of_a_bot_brings_only_its_connections() {
    let s = setup("second").await;
    let relay = run(&s.shared, &s.world, &s.instances).await;
    // Atlas is here already, and this relay named no bot of its own.
    let text = std::fs::read_to_string(&s.old).unwrap();
    std::fs::write(&s.old, text.replace("orca_bot_id = \"nova\"\n", "")).unwrap();
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert!(status == 400 && said["error"].as_str().unwrap().contains("which one"), "{said}");
    let mut ask = s.ask();
    ask["bot"] = json!({"id": "atlas", "name": "Atlas"});
    let (status, said) = relay.call("POST /v1/moves", Some(ask)).await;
    assert_eq!(status, 200, "{said}");
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!(view["bots"].as_array().unwrap().len(), 1);
    let bot = &view["bots"][0];
    assert_eq!(bot["webhook"]["configured"], false);
    assert_eq!(connection(&view, "whatsapp-2")["bot"], "atlas");
    let undo = format!("DELETE /v1/moves/{}", view["moves"][0]["id"].as_str().unwrap());
    let (status, said) = relay.call(&undo, None).await;
    assert_eq!(status, 200, "{said}");
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!(
        (view["bots"].as_array().unwrap().len(), view["connectors"].as_array().unwrap().len()),
        (1, 1)
    );
    assert!(s.login("old/data/connectors/whatsapp"));
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

async fn move_id(relay: &Running) -> String {
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    view["moves"][0]["id"].as_str().unwrap().to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn trying_a_failed_undo_again_keeps_what_the_old_relay_knew() {
    let s = setup("undo-twice").await;
    let relay = run(&s.shared, &s.world, &s.instances).await;
    assert_eq!(relay.call("POST /v1/moves", Some(s.ask())).await.0, 200);
    let undo = format!("DELETE /v1/moves/{}", move_id(&relay).await);
    // The settings file cannot be written: something else is there.
    std::fs::create_dir_all(s.old.join("in the way")).unwrap();
    let (status, said) = relay.call(&undo, None).await;
    assert!(status == 409 && said["error"].as_str().unwrap().contains("could not be put back"), "{said}");
    std::fs::remove_dir_all(&s.old).unwrap();
    let (status, said) = relay.call(&undo, None).await;
    assert_eq!(status, 200, "{said}");
    assert_eq!(s.offset("old/data/relay.db", "telegram").as_deref(), Some("77"));
    assert_eq!(s.offset("shared/data/connections.db", "telegram"), None);
    assert!(s.login("old/data/connectors/whatsapp") && s.old.is_file());
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_record_hides_no_move() {
    let s = setup("damaged").await;
    let relay = run(&s.shared, &s.world, &s.instances).await;
    assert_eq!(relay.call("POST /v1/moves", Some(s.ask())).await.0, 200);
    let id = move_id(&relay).await;
    let folder = s.dir.join("shared/data/moves");
    let record = folder.join(format!("{id}.json"));
    // The undo stops halfway, and then its record is damaged.
    std::fs::create_dir_all(s.old.join("in the way")).unwrap();
    assert_eq!(relay.call(&format!("DELETE /v1/moves/{id}"), None).await.0, 409);
    std::fs::write(&record, "").unwrap();
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!((&view["moves"][0]["id"], &view["moves"][0]["unfinished"]), (&json!(id), &json!(true)));
    // The next start still cannot finish it, and writes the record again.
    relay.stop().await;
    let relay = run(&s.shared, &s.world, &s.instances).await;
    assert!(std::fs::read_to_string(&record).unwrap().contains("\"back\""));
    std::fs::write(&record, "\0\0\0").unwrap();
    std::fs::remove_dir_all(&s.old).unwrap();
    let (status, said) = relay.call(&format!("DELETE /v1/moves/{id}"), None).await;
    assert_eq!(status, 200, "{said}");
    assert_eq!(s.offset("old/data/relay.db", "telegram").as_deref(), Some("77"));
    assert!(s.login("old/data/connectors/whatsapp") && s.old.is_file());
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0, "neither the record nor its copy stays");
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_relay_that_is_still_ending_does_not_move() {
    let s = setup("still-ending").await;
    let relay = run(&s.shared, &s.world, &s.instances).await;
    // Its port is free already; its connections and its database are still open.
    let ending = relay_store::Store::open(&s.dir.join("old/data/relay.db")).unwrap();
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert!(status == 409 && said["error"].as_str().unwrap().contains("still ending"), "{said}");
    assert!(s.old.exists() && s.login("old/data/connectors/whatsapp"));
    let (_, view) = relay.call("GET /v1/connectors", None).await;
    assert_eq!((view["bots"].as_array().unwrap().len(), &view["moves"]), (1, &json!([])));
    // One that ends in time moves.
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(700)).await;
        drop(ending);
    });
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert_eq!(status, 200, "{said}");
    assert!(s.login("shared/data/connectors/whatsapp-2"));
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_move_goes_back_without_its_settings_file() {
    let s = setup("no-file").await;
    let settings = std::fs::read_to_string(&s.old).unwrap();
    let relay = run(&s.shared, &s.world, &s.instances).await;
    let obstacle = s.dir.join("old/data/connectors/whatsapp/other");
    *s.world.broken.lock().unwrap() = true;
    *s.world.in_the_way.lock().unwrap() = Some(obstacle.clone());
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert!(status == 409 && said["error"].as_str().unwrap().contains("Going back failed too"), "{said}");
    // Whoever made the file for the move deleted it.
    std::fs::remove_file(&s.old).unwrap();
    std::fs::remove_dir_all(obstacle.parent().unwrap()).unwrap();
    let (status, said) = relay.call(&format!("DELETE /v1/moves/{}", move_id(&relay).await), None).await;
    assert_eq!(status, 200, "{said}");
    assert!(s.login("old/data/connectors/whatsapp") && !s.login("shared/data/connectors/whatsapp-2"));
    assert_eq!(std::fs::read_to_string(&s.old).unwrap(), settings);
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_sends_what_a_move_left_behind() {
    let s = setup("wide").await;
    let folder = s.dir.to_string_lossy().replace('\\', "/");
    let text = std::fs::read_to_string(&s.shared).unwrap();
    let text = text
        .replace("name = \"Atlas\"", &format!("name = \"Atlas\"\nsend_dirs = [\"{folder}\"]"))
        .replace("enabled = false\npeople = []", "people = [\"15550100100\"]");
    std::fs::write(&s.shared, text).unwrap();
    let relay = run(&s.shared, &s.world, &s.instances).await;
    let (status, said) = relay.call("POST /v1/moves", Some(s.ask())).await;
    assert_eq!(status, 200, "{said}");
    let id = move_id(&relay).await;
    let shared: Value =
        serde_json::from_slice(&std::fs::read(s.instances.join("shared.json")).unwrap()).unwrap();
    let bots = shared["bots"].as_array().unwrap().clone();
    let atlas = bots.iter().find(|b| b["id"] == "atlas").unwrap()["token"].as_str().unwrap().to_string();
    std::fs::write(s.dir.join("report.txt"), "x").unwrap();
    std::fs::write(s.dir.join("old/config/relay.toml.moved.bak"), "x").unwrap();
    let send = async |path: &str| {
        let body = json!({"channel": "whatsapp", "chatId": "15550100100@s.whatsapp.net", "files": [s.dir.join(path)]});
        ask(&relay.base, &atlas, "POST /v1/send", Some(body)).await
    };
    let (status, said) = send("report.txt").await;
    assert_eq!(status, 200, "{said}");
    let record = format!("shared/data/moves/{id}.json");
    let copy = format!("{record}.copy");
    let aside = "moves-set-aside/1/login";
    std::fs::create_dir_all(s.dir.join("moves-set-aside/1")).unwrap();
    std::fs::write(s.dir.join(aside), "x").unwrap();
    let left = [
        record.as_str(),
        copy.as_str(),
        aside,
        "old/config/relay.toml.moved",
        "old/config/relay.toml.moved.bak",
        "old/config/secret.txt",
        "old/data/relay.db",
    ];
    for path in left {
        assert!(s.dir.join(path).is_file(), "{path}");
        assert_eq!(send(path).await.0, 400, "{path}");
    }
    // The settings stay when the bot leaves for good, and stay closed.
    assert_eq!(relay.call("DELETE /v1/bots/nova", None).await.0, 200);
    assert_eq!(send("old/config/relay.toml.moved").await.0, 400);
    relay.stop().await;
    let _ = std::fs::remove_dir_all(&s.dir);
}
