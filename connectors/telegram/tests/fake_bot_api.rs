//! The real transport (frankenstein's client) against a local fake Bot API: long polling and
//! the offset, the private-bot notice, HTML with plain-text fallback, uploads, downloads into
//! the inbox, and button taps. No real token, no network beyond loopback.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Path, State};
use axum::routing::{get, post};
use relay_connector::{
    Command, Connector, ConnectorContext, Event, EventSink, InboundResult, InitializeParams, MediaDownload,
    MemoryState, SendFile, SendText, StateStore,
};
use relay_connector_telegram::TelegramConnector;
use serde_json::{Value, json};

#[derive(Clone, Default)]
struct Fake {
    calls: Arc<Mutex<Vec<(String, Value)>>>,
    updates: Arc<Mutex<Vec<Value>>>,
}

async fn method(
    State(f): State<Fake>,
    Path((bot, name)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> (axum::http::StatusCode, axum::Json<Value>) {
    assert_eq!(bot, "botTEST:token");
    let params: Value = serde_json::from_slice(&body)
        .unwrap_or_else(|_| json!({"multipart": String::from_utf8_lossy(&body)}));
    f.calls.lock().unwrap().push((name.clone(), params.clone()));
    let result = match name.as_str() {
        "getUpdates" => {
            let offset = params["offset"].as_i64().unwrap_or(0);
            let pending: Vec<Value> = f
                .updates
                .lock()
                .unwrap()
                .iter()
                .filter(|u| u["update_id"].as_i64().unwrap() >= offset)
                .cloned()
                .collect();
            if pending.is_empty() {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            json!(pending)
        }
        "sendMessage"
            if params["parse_mode"] == "HTML" && params["text"].as_str().unwrap_or("").contains("BROKEN") =>
        {
            let err =
                json!({"ok": false, "error_code": 400, "description": "Bad Request: can't parse entities"});
            return (axum::http::StatusCode::BAD_REQUEST, axum::Json(err));
        }
        "getFile" => json!({"file_id": params["file_id"], "file_path": "voice/file_7.oga", "file_size": 5}),
        "getChat" if params["chat_id"] == 42 => {
            json!({"id": 42, "type": "private", "first_name": "Ana", "last_name": "Lee", "username": "analee"})
        }
        m if m.starts_with("send") => json!({"message_id": 500}),
        _ => json!(true),
    };
    (axum::http::StatusCode::OK, axum::Json(json!({"ok": true, "result": result})))
}

async fn file(Path((_bot, _a, _b)): Path<(String, String, String)>) -> &'static [u8] {
    b"OggS!"
}

async fn start_fake() -> (String, Fake) {
    let fake = Fake::default();
    let app = axum::Router::new()
        .route("/{bot}/{method}", post(method))
        .route("/file/{bot}/{a}/{b}", get(file))
        .with_state(fake.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), fake)
}

fn calls(f: &Fake, name: &str) -> Vec<Value> {
    f.calls.lock().unwrap().iter().filter(|(n, _)| n == name).map(|(_, p)| p.clone()).collect()
}

async fn eventually(mut check: impl FnMut() -> bool) {
    for _ in 0..100 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("condition not met in time");
}

#[tokio::test(flavor = "multi_thread")]
async fn talks_to_a_bot_api_server() {
    let (url, fake) = start_fake().await;
    fake.updates.lock().unwrap().extend([
        json!({"update_id": 10, "message": {"message_id": 1, "date": 1, "chat": {"id": 42, "type": "private"}, "from": {"id": 42, "first_name": "Ana"}, "text": "hi"}}),
        json!({"update_id": 11, "message": {"message_id": 2, "date": 1, "chat": {"id": 7, "type": "private"}, "from": {"id": 7, "first_name": "Eve"}, "text": "hello"}}),
        json!({"update_id": 12, "message": {"message_id": 3, "date": 1, "chat": {"id": 42, "type": "private"}, "from": {"id": 42}, "voice": {"file_id": "VOICE", "duration": 2, "file_size": 5}}}),
        json!({"update_id": 13, "callback_query": {"id": "cb1", "data": "a:0:0", "from": {"id": 42, "first_name": "Ana"}, "message": {"message_id": 9, "date": 1, "chat": {"id": 42, "type": "private"}}}}),
    ]);
    let dir = std::env::temp_dir().join(format!("tg-fake-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let (sink, mut rx) = EventSink::channel("telegram", 64);
    let state = Arc::new(MemoryState::default());
    let mut params = InitializeParams::default();
    params.protocol = "1.0".into();
    params.instance = "telegram".into();
    params.state_dir = dir.to_string_lossy().into_owned();
    params.inbox_dir = dir.join("inbox").to_string_lossy().into_owned();
    params.settings = json!({"token": "TEST:token", "apiUrl": url, "allowed": ["42"]});
    let connector = TelegramConnector::new();
    connector.start(ConnectorContext { params, events: sink, state: state.clone() }).await.unwrap();
    assert_eq!(
        connector.private_chat_profile("42").await,
        Some((Some("Ana Lee".into()), Some("analee".into())))
    );
    assert_eq!(connector.private_chat_profile("7").await, None);
    assert_eq!(connector.private_chat_profile("@analee").await, None);

    // The "relay": accept inbound messages, answer taps.
    let inbound = Arc::new(Mutex::new(Vec::new()));
    let seen = inbound.clone();
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            match ev.event {
                Event::Inbound { message, reply } => {
                    seen.lock().unwrap().push(message);
                    let mut r = InboundResult::default();
                    r.accepted = true;
                    let _ = reply.send(Ok(r));
                }
                Event::Answer { answer, reply } => {
                    assert_eq!(answer.data.as_deref(), Some("a:0:0"));
                    let mut r = relay_connector::AnswerResult::default();
                    r.toast = Some("✅ Yes".into());
                    r.edit = Some(relay_connector::EditView::new(Some("*Q*\n\n✅ Yes".into()), vec![]));
                    let _ = reply.send(Ok(r));
                }
                _ => {}
            }
        }
    });

    eventually(|| inbound.lock().unwrap().len() == 2).await;
    eventually(|| state.get("offset").as_deref() == Some("14")).await;
    let got = inbound.lock().unwrap().clone();
    assert_eq!(got[0].text, "hi");
    assert_eq!(got[1].media.as_ref().unwrap().reference.as_deref(), Some("VOICE"));
    // The stranger was told their id, once.
    eventually(|| {
        calls(&fake, "sendMessage")
            .iter()
            .any(|p| p["text"].as_str().unwrap_or("").contains("Your Telegram user id is 7"))
    })
    .await;
    // The tap was acknowledged and the question edited (as HTML).
    eventually(|| calls(&fake, "answerCallbackQuery").iter().any(|p| p["text"] == "✅ Yes")).await;
    eventually(|| calls(&fake, "editMessageText").iter().any(|p| p["text"] == "<b>Q</b>\n\n✅ Yes")).await;

    // Download the voice note into the inbox.
    let mut dl = MediaDownload::default();
    dl.chat = "42".into();
    dl.message_id = "3".into();
    dl.reference = "VOICE".into();
    dl.mime = "audio/ogg".into();
    let path = match connector.call(Command::MediaDownload(dl)).await.unwrap() {
        relay_connector::CommandResult::Downloaded(d) => d.path,
        other => panic!("{other:?}"),
    };
    assert!(path.ends_with("tg-3.oga"));
    assert_eq!(std::fs::read(&path).unwrap(), b"OggS!");

    // Markup Telegram cannot parse goes again as plain text.
    let mut text = SendText::default();
    text.chat = "42".into();
    text.text = "BROKEN *markup*".into();
    text.reply_to = Some("1".into());
    let sent = connector.call(Command::SendText(text)).await.unwrap();
    assert_eq!(sent.message_id(), Some("500"));
    let last = calls(&fake, "sendMessage").last().cloned().unwrap();
    assert_eq!(last["text"], "BROKEN *markup*");
    assert!(last.get("parse_mode").is_none());
    assert_eq!(last["reply_parameters"]["message_id"], 1);

    // Uploads go as multipart.
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("report.pdf");
    std::fs::write(&doc, b"%PDF").unwrap();
    let mut file = SendFile::default();
    file.chat = "42".into();
    file.path = doc.to_string_lossy().into_owned();
    file.mime = "application/pdf".into();
    file.name = "report.pdf".into();
    connector.call(Command::SendFile(file)).await.unwrap();
    let upload = calls(&fake, "sendDocument").last().cloned().unwrap();
    assert!(upload["multipart"].as_str().unwrap().contains("report.pdf"));

    connector.shutdown().await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Migration 2 as an earlier build of this relay shipped it (it dropped the previous relay's
/// question and poll tables and wrote no poll lookup for the connector).
const HISTORICAL_MIGRATION_2: &str = "
ALTER TABLE relay_buffer ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE TABLE questions (
  channel TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL, text TEXT NOT NULL,
  spec TEXT NOT NULL, answers TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (channel, chat_id, message_id)
);
INSERT INTO questions
  SELECT 'telegram', chat_id, CAST(message_id AS TEXT), text, spec, answers, created_at FROM telegram_questions;
DROP TABLE telegram_questions;
CREATE TABLE polls (
  channel TEXT NOT NULL, poll_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
  question TEXT NOT NULL, options TEXT NOT NULL, multi INTEGER NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  PRIMARY KEY (channel, poll_id)
);
INSERT INTO polls
  SELECT 'telegram', poll_id, chat_id, CAST(message_id AS TEXT), question, options, multi, answered, created_at
  FROM telegram_polls;
DROP TABLE telegram_polls;
INSERT OR IGNORE INTO kv(key, value)
  SELECT 'connector:telegram:offset', value FROM kv WHERE key = 'telegram_offset';
PRAGMA user_version = 2;
";

#[tokio::test(flavor = "multi_thread")]
async fn a_poll_carried_over_by_an_earlier_build_is_still_closed_on_telegram() {
    let dir = std::env::temp_dir().join(format!("tg-historical-poll-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("relay.db");
    {
        // The previous relay's database with an open poll, upgraded by that earlier build.
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(relay_store::BASELINE).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 1;
             INSERT INTO telegram_polls VALUES ('p1', '42', 120, 'Where?', '[\"a\",\"b\"]', 0, 0, 1);",
        )
        .unwrap();
        conn.execute_batch(HISTORICAL_MIGRATION_2).unwrap();
    }
    let store = relay_store::Store::open(&db).unwrap();

    let (url, fake) = start_fake().await;
    fake.updates.lock().unwrap().push(json!({"update_id": 20, "poll_answer": {
        "poll_id": "p1", "user": {"id": 42, "first_name": "Ana"}, "option_ids": [0]
    }}));
    let (sink, mut rx) = EventSink::channel("telegram", 64);
    let mut params = InitializeParams::default();
    params.protocol = "1.0".into();
    params.instance = "telegram".into();
    params.state_dir = dir.to_string_lossy().into_owned();
    params.inbox_dir = dir.join("inbox").to_string_lossy().into_owned();
    params.settings = json!({"token": "TEST:token", "apiUrl": url, "allowed": ["42"]});
    let connector = TelegramConnector::new();
    connector
        .start(ConnectorContext { params, events: sink, state: store.connector_state("telegram") })
        .await
        .unwrap();
    // The "relay": the vote is the poll's first answer, so the poll closes.
    let votes = Arc::new(Mutex::new(0));
    let seen = votes.clone();
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            if let Event::Answer { answer, reply } = ev.event {
                assert_eq!(answer.poll_id.as_deref(), Some("p1"));
                *seen.lock().unwrap() += 1;
                let mut r = relay_connector::AnswerResult::default();
                r.close_poll = true;
                let _ = reply.send(Ok(r));
            }
        }
    });
    eventually(|| *votes.lock().unwrap() == 1).await;
    eventually(|| calls(&fake, "stopPoll").iter().any(|p| p["chat_id"] == "42" && p["message_id"] == 120))
        .await;
    connector.shutdown().await.unwrap();
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}
