//! A connector of the owner's own from its folder to a running channel, with the template
//! connector (an invented channel) and the API the Orca panel uses. Needs Node.js; without it
//! (never in CI) the tests say so and pass.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use relay_server::config::Env;
use relay_server::{Exit, RunOptions};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const ADMIN: &str = "fedcba9876543210fedcba9876543210";
const PASSPHRASE: &str = "invented passphrase 1234";

struct Panel {
    dir: PathBuf,
    folder: PathBuf,
    base: String,
    session: String,
    hook: mpsc::UnboundedReceiver<Value>,
    done: Option<tokio::task::JoinHandle<anyhow::Result<Exit>>>,
    client: reqwest::Client,
}

fn node() -> bool {
    let found = relay_server::process::find_on_path("node").is_some();
    if !found {
        assert!(std::env::var_os("CI").is_none(), "CI must have Node.js");
        eprintln!("skipped: Node.js is not installed");
    }
    found
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(e.file_name());
        if e.path().is_dir() {
            copy_dir(&e.path(), &target);
        } else {
            std::fs::copy(e.path(), target).unwrap();
        }
    }
}

async fn start(name: &str) -> Panel {
    let dir = std::env::temp_dir().join(format!("relay custom & {name} {}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    // A path with spaces and a character shells treat as special.
    let folder = dir.join("my connectors").join("planes & co");
    copy_dir(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../connectors/template"), &folder);
    let (tx, hook) = mpsc::unbounded_channel();
    let app = axum::Router::new()
        .route(
            "/hook",
            axum::routing::post(
                |State(tx): State<mpsc::UnboundedSender<Value>>, body: axum::Json<Value>| async move {
                    let _ = tx.send(body.0);
                },
            ),
        )
        .with_state(tx);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/hook", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    std::fs::write(
        dir.join("relay.toml"),
        format!(
            "state_dir = \"state\"\n[api]\nlisten = \"127.0.0.1:0\"\ntoken = \"0123456789abcdef0123456789abcdef\"\nadmin_token = \"{ADMIN}\"\n[webhook]\nurl = \"{url}\"\n[debounce]\nquiet_ms = 100\nmax_wait_ms = 500\n"
        ),
    )
    .unwrap();
    let mut p = Panel {
        dir,
        folder,
        base: String::new(),
        session: String::new(),
        hook,
        done: None,
        client: reqwest::Client::new(),
    };
    p.run().await;
    p
}

impl Panel {
    async fn run(&mut self) {
        let discovery = self.dir.join("instances");
        let _ = std::fs::remove_dir_all(&discovery);
        let config =
            relay_server::config::load(Some(&self.dir.join("relay.toml")), &Env::new(), &self.dir).unwrap();
        self.done = Some(tokio::spawn(relay_server::run(
            config,
            RunOptions {
                factory: Arc::new(|_| None),
                legacy_telegram: None,
                discovery: Some(discovery.clone()),
            },
            std::future::pending(),
        )));
        for _ in 0..200 {
            let found = std::fs::read_dir(&discovery)
                .ok()
                .and_then(|mut d| d.next())
                .and_then(|f| std::fs::read(f.ok()?.path()).ok())
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
            if let Some(v) = found
                && let (Some(url), Some(token)) = (v["url"].as_str(), v["token"].as_str())
                && reqwest::get(format!("{url}/healthz")).await.is_ok_and(|r| r.status().is_success())
            {
                (self.base, self.session) = (url.into(), token.into());
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the relay did not start");
    }

    async fn call_as(&self, token: &str, method: &str, path: &str, body: Value) -> (u16, Value) {
        let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
        let mut req = self.client.request(method, format!("{}{path}", self.base)).bearer_auth(token);
        if !body.is_null() {
            req = req.json(&body);
        }
        let res = req.send().await.unwrap();
        (res.status().as_u16(), res.json().await.unwrap_or_default())
    }

    async fn call(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        self.call_as(&self.session, method, path, body).await
    }

    async fn review(&self) -> Value {
        self.call("POST", "/v1/custom/review", json!({"path": self.folder})).await.1
    }

    async fn job(&self, kind: &str, digest: &Value) -> Value {
        let (status, started) =
            self.call("POST", "/v1/custom/jobs", json!({"kind": kind, "review": digest})).await;
        assert_eq!(status, 200, "{started}");
        let path = format!("/v1/custom/jobs/{}", started["job"]["id"].as_str().unwrap());
        for _ in 0..600 {
            let (_, v) = self.call("GET", &path, Value::Null).await;
            if v["job"]["state"] != "running" {
                return v["job"].clone();
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the job did not end");
    }

    async fn connector(&self, id: &str) -> Value {
        let (_, v) = self.call("GET", "/v1/connectors", Value::Null).await;
        v["connectors"].as_array().unwrap().iter().find(|c| c["id"] == id).cloned().unwrap_or_default()
    }

    async fn until(&self, id: &str, what: &str, ok: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..300 {
            let c = self.connector(id).await;
            if ok(&c) {
                return c;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("not {what}: {}", self.connector(id).await);
    }

    async fn add(&self, id: &str, channel: &str) {
        let review = self.review().await;
        let (status, v) = self
            .call(
                "PUT",
                &format!("/v1/connectors/{id}"),
                json!({
                    "review": review["review"]["digest"], "channel": channel, "allowed": ["amelia"],
                    "settings": {"passphrase": PASSPHRASE, "folder": self.dir.join(id)},
                }),
            )
            .await;
        assert_eq!(status, 200, "{v}");
        self.until(id, "connected", |c| c["state"] == "connected").await;
    }

    async fn stop(&mut self) {
        let (status, _) = self.call("POST", "/v1/shutdown", Value::Null).await;
        assert_eq!(status, 200);
        let done = self.done.take().unwrap();
        tokio::time::timeout(Duration::from_secs(20), done).await.unwrap().unwrap().unwrap();
    }

    fn land(&self, id: &str, name: &str, text: &str) {
        let dir = self.dir.join(id).join("to-bot");
        std::fs::write(dir.join(format!("{name}.part")), text).unwrap();
        std::fs::rename(dir.join(format!("{name}.part")), dir.join(name)).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_becomes_a_channel_and_survives_a_restart() {
    if !node() {
        return;
    }
    let mut p = start("flow").await;
    // Looking runs nothing, and only a program on this machine may look.
    for (method, path) in
        [("POST", "/v1/custom/review"), ("POST", "/v1/custom/jobs"), ("GET", "/v1/custom/jobs/job-1")]
    {
        let body = if method == "GET" { Value::Null } else { json!({"path": p.folder}) };
        assert_eq!(p.call_as(ADMIN, method, path, body).await.0, 403, "{path}");
    }
    let r = p.review().await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["suggest"], json!({"id": "paper-planes", "channel": "paper-planes"}));
    let command = r["review"]["command"].as_array().unwrap();
    assert!(Path::new(command[0].as_str().unwrap()).is_absolute());
    assert_eq!(command[1], "src/main.js");
    let digest = r["review"]["digest"].clone();
    assert!(p.connector("paper-planes").await.is_null());

    let checked = p.job("check", &digest).await;
    assert_eq!(checked["state"], "done", "{checked}");

    // The remote admin token can neither add it nor change its settings.
    let body = json!({"review": digest, "channel": "paper-planes"});
    assert_eq!(p.call_as(ADMIN, "PUT", "/v1/connectors/paper-planes", body).await.0, 403);
    p.add("paper-planes", "paper-planes").await;
    let body = json!({"settings": {"paper": "signed"}});
    assert_eq!(p.call_as(ADMIN, "PUT", "/v1/connectors/paper-planes", body.clone()).await.0, 403);

    p.land("paper-planes", "amelia--1.txt", "hello from above");
    let got = tokio::time::timeout(Duration::from_secs(10), p.hook.recv()).await.unwrap().unwrap();
    assert_eq!(
        (got["channel"].as_str(), got["text"].as_str()),
        (Some("paper-planes"), Some("hello from above"))
    );
    // The relay gives every call its own id, whatever the connector.
    p.land("paper-planes", "amelia--2.txt", "and again");
    let next = tokio::time::timeout(Duration::from_secs(10), p.hook.recv()).await.unwrap().unwrap();
    let ids = [&got, &next].map(|call| call["eventId"].as_str().expect("eventId"));
    assert!(ids.iter().all(|id| id.starts_with("msg_")) && ids[0] != ids[1], "{ids:?}");

    // Someone new is a request, and the secret never comes back out.
    p.land("paper-planes", "bessie--1.txt", "may I?");
    let c = p.until("paper-planes", "asked", |c| c["requests"][0]["id"] == "bessie").await;
    assert!(!c.to_string().contains(PASSPHRASE));
    assert_eq!(c["name"], "Paper Planes");
    assert_eq!(c["custom"]["settings"][0]["set"], true);
    assert!(c["custom"]["command"].is_array());
    let (_, remote) = p.call_as(ADMIN, "GET", "/v1/connectors", Value::Null).await;
    assert!(remote["connectors"][0]["custom"]["command"].is_null());
    assert!(!std::fs::read_to_string(p.dir.join("state/audit.jsonl")).unwrap().contains(PASSPHRASE));

    // A setting restarts this connector only, and a wrong one is refused by its label.
    let bad = json!({"settings": {"paper": "gold"}});
    let (status, v) = p.call("PUT", "/v1/connectors/paper-planes", bad).await;
    assert_eq!((status, v["error"].as_str()), (400, Some("Paper: not one of the options")));
    assert_eq!(p.call("PUT", "/v1/connectors/paper-planes", body).await.0, 200);
    let sent = json!({"channel": "paper-planes", "chatId": "amelia", "text": "roger"});
    // Sent right after the change: it waits for the new connection instead of failing.
    let (status, v) = p.call("POST", "/v1/send", sent).await;
    assert_eq!(status, 200, "{v}");
    let landed = p.dir.join("paper-planes/from-bot").join(v["messageId"].as_str().unwrap());
    assert!(std::fs::read_to_string(landed).unwrap().contains("(signed by the bot)"));

    p.stop().await;
    p.run().await;
    p.until("paper-planes", "connected again", |c| c["state"] == "connected").await;

    let (status, _) = p.call("DELETE", "/v1/connectors/paper-planes", Value::Null).await;
    assert_eq!(status, 200);
    assert!(p.connector("paper-planes").await.is_null());
    p.stop().await;
    let _ = std::fs::remove_dir_all(&p.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_required_setting_is_asked_for_by_its_label() {
    if !node() {
        return;
    }
    let mut p = start("unset").await;
    let digest = p.review().await["review"]["digest"].clone();
    let body = json!({"review": digest, "channel": "paper-planes"});
    let (status, v) = p.call("PUT", "/v1/connectors/paper-planes", body).await;
    assert_eq!(status, 200, "{v}");
    let c = p.until("paper-planes", "waiting", |c| c["problem"]["code"] == "settings").await;
    assert!(c["problem"]["message"].as_str().unwrap().contains("Passphrase"));
    let body = json!({"settings": {"passphrase": PASSPHRASE}});
    assert_eq!(p.call("PUT", "/v1/connectors/paper-planes", body).await.0, 200);
    let c = p.until("paper-planes", "connected", |c| c["state"] == "connected").await;
    assert!(c["problem"].is_null(), "{c}");
    p.stop().await;
    let _ = std::fs::remove_dir_all(&p.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restricted_relay_limits_the_files_of_a_custom_connector_too() {
    if !node() {
        return;
    }
    let mut p = start("files").await;
    p.stop().await;
    // The template sends no files: this copy says it does and answers with the path it got.
    let main = p.folder.join("src/connector.js");
    let code = std::fs::read_to_string(&main).unwrap();
    let code = code
        .replacen("strangers: true", "strangers: true, files: { maxBytes: 1000, document: true }", 1)
        .replacen("case 'send.file':", "", 1)
        .replacen(
            "case 'send.text':",
            "case 'send.file': return { messageId: params.name };\n case 'send.text':",
            1,
        );
    std::fs::write(&main, code).unwrap();
    let toml = p.dir.join("relay.toml");
    let outbox = p.dir.join("outbox");
    std::fs::create_dir_all(&outbox).unwrap();
    let text = std::fs::read_to_string(&toml).unwrap();
    let limits = format!("[api]\nrestrict_files = true\nsend_dirs = [{}]", json!(outbox));
    std::fs::write(&toml, text.replacen("[api]", &limits, 1)).unwrap();
    p.run().await;
    p.add("paper-planes", "paper-planes").await;
    std::fs::write(outbox.join("report.pdf"), "x").unwrap();
    std::fs::write(p.dir.join("private.pdf"), "x").unwrap();
    let send = |path: PathBuf| json!({"channel": "paper-planes", "chatId": "amelia", "files": [path]});
    let (status, v) = p.call("POST", "/v1/send", send(outbox.join("report.pdf"))).await;
    assert_eq!((status, v["messageId"].as_str()), (200, Some("report.pdf")), "{v}");
    let (status, v) = p.call("POST", "/v1/send", send(p.dir.join("private.pdf"))).await;
    assert_eq!(status, 400, "{v}");
    assert!(v["error"].as_str().unwrap().contains("not allowed"), "{v}");
    p.stop().await;
    let _ = std::fs::remove_dir_all(&p.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_connector_waits_for_a_new_review() {
    if !node() {
        return;
    }
    let mut p = start("changed").await;
    p.add("paper-planes", "paper-planes").await;
    p.stop().await;
    let main = p.folder.join("src/main.js");
    let code = std::fs::read_to_string(&main).unwrap();
    std::fs::write(&main, format!("{code}\n// changed\n")).unwrap();
    p.run().await;
    let c = p.until("paper-planes", "stopped", |c| c["problem"]["code"] == "needsReview").await;
    assert_eq!(c["started"], false);
    // Nothing of an unapproved manifest is shown.
    assert_eq!(c["custom"]["settings"], json!([]));
    let r = p.review().await;
    let body = json!({"review": r["review"]["digest"]});
    let (status, v) = p.call("PUT", "/v1/connectors/paper-planes", body).await;
    assert_eq!(status, 200, "{v}");
    let c = p.until("paper-planes", "connected", |c| c["state"] == "connected").await;
    assert_eq!(c["custom"]["settings"][0]["set"], true, "its settings are kept");
    p.stop().await;
    let _ = std::fs::remove_dir_all(&p.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn two_connectors_on_one_account_do_not_both_run() {
    if !node() {
        return;
    }
    let mut p = start("twice").await;
    p.add("paper-planes", "paper-planes").await;
    let r = p.review().await;
    assert_eq!(r["suggest"], json!({"id": "paper-planes-2", "channel": "paper-planes-2"}));
    let body = json!({
        "review": r["review"]["digest"], "channel": "paper-planes-2", "allowed": ["amelia"],
        "settings": {"passphrase": PASSPHRASE, "folder": p.dir.join("second")},
    });
    assert_eq!(p.call("PUT", "/v1/connectors/paper-planes-2", body).await.0, 200);
    let c = p.until("paper-planes-2", "stopped", |c| c["problem"]["code"] == "sameAccount").await;
    assert!(c["problem"]["message"].as_str().unwrap().contains("Paper Planes"));
    assert_eq!(p.connector("paper-planes").await["state"], "connected");
    // Once the first is gone, the second takes over by itself.
    assert_eq!(p.call("DELETE", "/v1/connectors/paper-planes", Value::Null).await.0, 200);
    p.until("paper-planes-2", "connected", |c| c["state"] == "connected").await;
    p.stop().await;
    let _ = std::fs::remove_dir_all(&p.dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_run_says_why_and_a_job_stops_with_what_it_started() {
    if !node() {
        return;
    }
    let mut p = start("errors").await;
    let main = p.folder.join("src/main.js");
    let code = std::fs::read_to_string(&main).unwrap();

    std::fs::write(&main, "throw new Error('the wing fell off');").unwrap();
    let digest = p.review().await["review"]["digest"].clone();
    let job = p.job("check", &digest).await;
    assert_eq!(job["problem"]["code"], "crashed", "{job}");
    assert!(job["problem"]["detail"].as_str().unwrap().contains("the wing fell off"), "{job}");

    let connector = p.folder.join("src/connector.js");
    let good = std::fs::read_to_string(&connector).unwrap();
    std::fs::write(&main, &code).unwrap();
    std::fs::write(&connector, good.replace("throw unsupported(method)", "return {}")).unwrap();
    let digest = p.review().await["review"]["digest"].clone();
    let job = p.job("check", &digest).await;
    assert_eq!(job["problem"]["code"], "conformance", "{job}");
    assert!(!job["failed"].as_array().unwrap().is_empty());
    std::fs::write(&connector, good.replace("protocol: '1.3'", "protocol: '9.0'")).unwrap();
    let digest = p.review().await["review"]["digest"].clone();
    let job = p.job("check", &digest).await;
    assert_eq!(job["problem"]["code"], "protocol", "{job}");
    std::fs::write(&connector, &good).unwrap();

    // An install that starts a program of its own and never ends.
    let pid = p.dir.join("pid");
    std::fs::write(
        p.folder.join("install.cjs"),
        "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });\nrequire('node:fs').writeFileSync('../../pid', String(c.pid));\n",
    )
    .unwrap();
    let file = p.folder.join("orca-connector.json");
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    manifest["install"] = json!({"command": ["node", "install.cjs"], "creates": "node_modules"});
    std::fs::write(&file, manifest.to_string()).unwrap();
    let r = p.review().await;
    assert_eq!(r["review"]["install"]["done"], false);
    let digest = r["review"]["digest"].clone();
    let job = p.job("check", &digest).await;
    assert_eq!(job["problem"]["code"], "dependencies", "{job}");
    let (_, started) = p.call("POST", "/v1/custom/jobs", json!({"kind": "install", "review": digest})).await;
    let id = started["job"]["id"].as_str().unwrap().to_string();
    let mut child = String::new();
    for _ in 0..100 {
        child = std::fs::read_to_string(&pid).unwrap_or_default();
        if !child.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!child.is_empty());
    let (status, _) = p.call("POST", "/v1/custom/jobs", json!({"kind": "check", "review": digest})).await;
    assert_eq!(status, 409, "one job at a time");
    p.call("DELETE", &format!("/v1/custom/jobs/{id}"), Value::Null).await;
    let mut state = Value::Null;
    for _ in 0..100 {
        state = p.call("GET", &format!("/v1/custom/jobs/{id}"), Value::Null).await.1["job"]["state"].clone();
        if state != "running" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(state, "cancelled");
    let alive = std::process::Command::new("node")
        .args(["-e", "try { process.kill(Number(process.argv[1]), 0); console.log('alive') } catch { console.log('gone') }", &child])
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&alive.stdout).trim(), "gone");
    p.stop().await;
    let _ = std::fs::remove_dir_all(&p.dir);
}
