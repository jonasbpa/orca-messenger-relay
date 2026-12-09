//! Built-in HTTPS for the API (`tls` feature): for a relay a bot reaches over a private network
//! without a reverse proxy. Certificate and key are PEM files.

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::Router;
use axum::serve::Listener;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::server::TlsStream;
use tracing::debug;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Handshakes in progress at once; more connections wait in the listen backlog.
const MAX_HANDSHAKES: usize = 64;

/// Hands out connections whose TLS handshake finished. Handshakes run concurrently (at most
/// `limit` at a time), each bounded by its own timeout, so a stalled client never holds up the
/// others and a burst of them cannot pile up tasks and sockets. The accept loop ends with the
/// server.
struct TlsListener {
    ready: tokio::sync::mpsc::Receiver<(TlsStream<TcpStream>, SocketAddr)>,
    local: SocketAddr,
}

impl TlsListener {
    fn new(mut inner: TcpListener, acceptor: TlsAcceptor, limit: usize) -> io::Result<Self> {
        let local = inner.local_addr()?;
        let (tx, ready) = tokio::sync::mpsc::channel(limit.max(1));
        let slots = Arc::new(tokio::sync::Semaphore::new(limit.max(1)));
        tokio::spawn(async move {
            loop {
                // A free handshake slot first, then a connection; stop once the server is gone.
                let slot = tokio::select! {
                    _ = tx.closed() => return,
                    slot = slots.clone().acquire_owned() => match slot {
                        Ok(slot) => slot,
                        Err(_) => return,
                    },
                };
                let (stream, addr) = tokio::select! {
                    _ = tx.closed() => return,
                    conn = Listener::accept(&mut inner) => conn,
                };
                let (acceptor, ready_tx) = (acceptor.clone(), tx.clone());
                tokio::spawn(async move {
                    let handshake = tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await;
                    drop(slot);
                    match handshake {
                        Ok(Ok(tls)) => {
                            let _ = ready_tx.send((tls, addr)).await;
                        }
                        Ok(Err(e)) => debug!("TLS handshake with {addr} failed: {e}"),
                        Err(_) => debug!("TLS handshake with {addr} timed out"),
                    }
                });
            }
        });
        Ok(Self { ready, local })
    }
}

impl<'a> axum::extract::connect_info::Connected<axum::serve::IncomingStream<'a, TlsListener>>
    for crate::api::Peer
{
    fn connect_info(stream: axum::serve::IncomingStream<'a, TlsListener>) -> Self {
        crate::api::Peer(*stream.remote_addr())
    }
}

impl Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.ready.recv().await {
            Some(conn) => conn,
            // The accept task ended (the server is shutting down): wait for the shutdown.
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        Ok(self.local)
    }
}

fn server_config(cert: &Path, key: &Path) -> anyhow::Result<rustls::ServerConfig> {
    let certs = CertificateDer::pem_file_iter(cert)
        .with_context(|| format!("cannot read {}", cert.display()))?
        .collect::<Result<Vec<_>, _>>()
        .with_context(|| format!("invalid certificate in {}", cert.display()))?;
    let key = PrivateKeyDer::from_pem_file(key)
        .with_context(|| format!("invalid private key in {}", key.display()))?;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(certs, key)?;
    Ok(config)
}

/// Serves the API over HTTPS until `shutdown` resolves.
pub async fn serve(
    listener: TcpListener,
    app: Router,
    cert: &Path,
    key: &Path,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    serve_with_limit(listener, app, cert, key, shutdown, MAX_HANDSHAKES).await
}

async fn serve_with_limit(
    listener: TcpListener,
    app: Router,
    cert: &Path,
    key: &Path,
    shutdown: impl Future<Output = ()> + Send + 'static,
    limit: usize,
) -> anyhow::Result<()> {
    let acceptor = TlsAcceptor::from(Arc::new(server_config(cert, key)?));
    let listener = TlsListener::new(listener, acceptor, limit)?;
    axum::serve(listener, app.into_make_service_with_connect_info::<crate::api::Peer>())
        .with_graceful_shutdown(shutdown)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn handshakes_in_progress_are_bounded() {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route("/", axum::routing::get(|| async { "ok" }));
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let (cert, key) = (fixtures.join("test-cert.pem"), fixtures.join("test-key.pem"));
        let server = tokio::spawn(async move {
            let shutdown = async move {
                let _ = stopped.await;
            };
            serve_with_limit(listener, app, &cert, &key, shutdown, 2).await
        });
        let url = format!("https://127.0.0.1:{port}/");
        let client = || reqwest::Client::builder().danger_accept_invalid_certs(true).build().unwrap();
        for _ in 0..100 {
            if client().get(&url).send().await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // Two clients that never handshake take both places: a third waits.
        let stalled = [
            TcpStream::connect(("127.0.0.1", port)).await.unwrap(),
            TcpStream::connect(("127.0.0.1", port)).await.unwrap(),
        ];
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(client().get(&url).timeout(Duration::from_millis(1500)).send().await.is_err());
        // Once they go away, it is served.
        drop(stalled);
        let res = client().get(&url).timeout(Duration::from_secs(5)).send().await.unwrap();
        assert_eq!(res.status().as_u16(), 200);
        let _ = stop.send(());
        tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    }
}
