//! The relay with an external connector over stdio. Runs when `RELAY_TEST_CONNECTOR` holds the
//! command; run it with `RELAY_CONFORMANCE=1` in the environment (the child inherits it), which
//! puts the connector in its conformance mode so nothing reaches WhatsApp.

use std::sync::Arc;
use std::time::Duration;

use relay_server::RunOptions;
use relay_server::config::{ConnectorConfig, Env};
use serde_json::{Value, json};

const TOKEN: &str = "0123456789abcdef0123456789abcdef";

#[tokio::test(flavor = "multi_thread")]
async fn sends_through_an_external_connector() {
    let Ok(program) = std::env::var("RELAY_TEST_CONNECTOR") else {
        eprintln!("RELAY_TEST_CONNECTOR is not set; skipped");
        return;
    };
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dir = std::env::temp_dir().join(format!("relay-external-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let env: Env = [
        ("RELAY_PORT", port.to_string()),
        ("RELAY_STATE_DIR", dir.to_string_lossy().into_owned()),
        ("RELAY_API_TOKEN", TOKEN.into()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let mut config = relay_server::config::load(None, &env, &dir).unwrap();
    config.connectors.push(ConnectorConfig {
        id: "whatsapp".into(),
        kind: "external".into(),
        channel: "whatsapp".into(),
        command: program.split_whitespace().map(String::from).collect(),
        settings: json!({"allowed": ["15551234567"]}),
        enabled: true,
        ..Default::default()
    });
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory: Arc::new(|_| None), legacy_telegram: None, discovery: None },
        async move {
            let _ = stopped.await;
        },
    ));
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let mut answer = Value::Null;
    for _ in 0..100 {
        if let Ok(res) = client
            .post(format!("{base}/v1/send"))
            .bearer_auth(TOKEN)
            .json(&json!({"channel": "whatsapp", "chatId": "15551234567@s.whatsapp.net", "text": "hello", "replyTo": "ABC"}))
            .send()
            .await
        {
            answer = res.json().await.unwrap_or(Value::Null);
            if answer["ok"] == true {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(answer["messageId"].as_str().unwrap().starts_with("FAKE"));
    // Not advertised by the WhatsApp connectors: refused before reaching them.
    let res = client
        .post(format!("{base}/v1/send"))
        .bearer_auth(TOKEN)
        .json(&json!({"channel": "whatsapp", "chatId": "15551234567@s.whatsapp.net", "poll": {"question": "Q", "options": ["a", "b"]}}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 400);
    let status: Value = client
        .get(format!("{base}/v1/status"))
        .bearer_auth(TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["connectors"][0]["state"], "connected");
    let _ = stop.send(());
    done.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// A connector that fails its first start is retried until it comes up (the relay used to give
/// up until restarted). Needs `RELAY_TEST_CONNECTOR` to be a single program path.
#[tokio::test(flavor = "multi_thread")]
async fn retries_a_connector_that_failed_to_start() {
    let Ok(program) = std::env::var("RELAY_TEST_CONNECTOR") else {
        eprintln!("RELAY_TEST_CONNECTOR is not set; skipped");
        return;
    };
    if program.split_whitespace().count() != 1 {
        eprintln!("RELAY_TEST_CONNECTOR has arguments; skipped");
        return;
    }
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dir = std::env::temp_dir().join(format!("relay-late-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let late = dir.join(format!("late-connector{}", std::env::consts::EXE_SUFFIX));
    let env: Env = [
        ("RELAY_PORT", port.to_string()),
        ("RELAY_STATE_DIR", dir.join("state").to_string_lossy().into_owned()),
        ("RELAY_API_TOKEN", TOKEN.into()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let mut config = relay_server::config::load(None, &env, &dir).unwrap();
    config.connectors.push(ConnectorConfig {
        id: "whatsapp".into(),
        kind: "external".into(),
        channel: "whatsapp".into(),
        command: vec![late.to_string_lossy().into_owned()],
        settings: json!({"allowed": ["15551234567"]}),
        enabled: true,
        ..Default::default()
    });
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory: Arc::new(|_| None), legacy_telegram: None, discovery: None },
        async move {
            let _ = stopped.await;
        },
    ));
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let status = || async {
        let s: Value = client
            .get(format!("{base}/v1/status"))
            .bearer_auth(TOKEN)
            .send()
            .await
            .ok()?
            .json()
            .await
            .ok()?;
        Some(s)
    };
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(status().await.unwrap()["connectors"][0]["started"], false);
    std::fs::copy(&program, &late).unwrap();
    let mut started = false;
    for _ in 0..60 {
        if status().await.is_some_and(|s| s["connectors"][0]["started"] == true) {
            started = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(started, "the connector was not retried");
    let _ = stop.send(());
    done.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
