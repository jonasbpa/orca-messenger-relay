//! Built-in HTTPS: a client that opens a connection and never handshakes must not hold up other
//! clients. The certificate in tests/fixtures is a self-signed test-only pair for localhost.
#![cfg(feature = "tls")]

use std::sync::Arc;
use std::time::{Duration, Instant};

use relay_server::RunOptions;
use relay_server::config::Env;

#[tokio::test(flavor = "multi_thread")]
async fn a_stalled_handshake_does_not_block_other_clients() {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures");
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let dir = std::env::temp_dir().join(format!("relay-tls-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let env: Env = [
        ("RELAY_PORT", port.to_string()),
        ("RELAY_STATE_DIR", dir.to_string_lossy().into_owned()),
        ("RELAY_TLS_CERT", fixtures.join("test-cert.pem").to_string_lossy().into_owned()),
        ("RELAY_TLS_KEY", fixtures.join("test-key.pem").to_string_lossy().into_owned()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect();
    let config = relay_server::config::load(None, &env, &dir).unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let done = tokio::spawn(relay_server::run(
        config,
        RunOptions { factory: Arc::new(|_| None), legacy_telegram: None, discovery: None },
        async move {
            let _ = stopped.await;
        },
    ));
    let client = reqwest::Client::builder().danger_accept_invalid_certs(true).build().unwrap();
    let url = format!("https://127.0.0.1:{port}/healthz");
    for _ in 0..100 {
        if client.get(&url).send().await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // A client that connects and never says anything.
    let _stalled = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let started = Instant::now();
    // A new client, so the request needs a new connection and its own handshake.
    let fresh = reqwest::Client::builder().danger_accept_invalid_certs(true).build().unwrap();
    let res = fresh.get(&url).timeout(Duration::from_secs(5)).send().await.unwrap();
    assert_eq!(res.status().as_u16(), 200);
    assert!(started.elapsed() < Duration::from_secs(3), "waited {:?}", started.elapsed());
    let _ = stop.send(());
    done.await.unwrap().unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
