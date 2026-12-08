//! JSON-RPC 2.0 over newline-delimited JSON: the transport of external connectors.
//!
//! [`RpcPeer`] writes requests, notifications and responses and matches incoming responses to
//! their requests. The caller owns the read loop: it feeds each line to
//! [`RpcPeer::handle_line`] and serves the requests that come back.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, oneshot};

use crate::error::{ConnectorError, ErrorKind};

type Writer = Box<dyn AsyncWrite + Send + Unpin>;
type Pending = HashMap<u64, oneshot::Sender<Result<Value, Value>>>;

/// A line read from the other side.
#[derive(Debug, PartialEq)]
pub enum Incoming {
    /// A request to serve; answer with [`RpcPeer::respond`].
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    /// An answer to one of our requests (already delivered to its caller).
    Response,
    /// Not a JSON-RPC 2.0 message.
    Invalid(String),
}

/// One end of a JSON-RPC connection.
#[derive(Clone)]
pub struct RpcPeer {
    writer: Arc<Mutex<Option<Writer>>>,
    pending: Arc<std::sync::Mutex<Pending>>,
    next_id: Arc<AtomicU64>,
}

impl RpcPeer {
    pub fn new(writer: impl AsyncWrite + Send + Unpin + 'static) -> Self {
        Self {
            writer: Arc::new(Mutex::new(Some(Box::new(writer)))),
            pending: Arc::default(),
            next_id: Arc::new(AtomicU64::new(1)),
        }
    }

    async fn write(&self, message: Value) -> Result<(), ConnectorError> {
        let mut line = serde_json::to_vec(&message).map_err(|e| ConnectorError::failed(e.to_string()))?;
        line.push(b'\n');
        let mut guard = self.writer.lock().await;
        let writer =
            guard.as_mut().ok_or_else(|| ConnectorError::not_connected("connector pipe is closed"))?;
        let result = async {
            writer.write_all(&line).await?;
            writer.flush().await
        }
        .await;
        result.map_err(|e| ConnectorError::not_connected(format!("connector pipe: {e}")))
    }

    /// Sends a request and waits for its answer (`timeout` bounds the wait).
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, ConnectorError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.lock_pending().insert(id, tx);
        // The write counts against the time limit too: a peer that stops reading cannot hold
        // the caller forever.
        let write = self.write(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        let written = tokio::time::timeout(timeout, write).await.unwrap_or_else(|_| {
            Err(ConnectorError::not_connected(format!("{method}: the connector stopped reading")))
        });
        if let Err(e) = written {
            self.lock_pending().remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(error))) => Err(ConnectorError::from_rpc(&error)),
            Ok(Err(_)) => Err(ConnectorError::not_connected("connector exited")),
            Err(_) => {
                self.lock_pending().remove(&id);
                Err(ConnectorError::new(
                    ErrorKind::Failed,
                    format!("{method} timed out after {}s", timeout.as_secs()),
                ))
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), ConnectorError> {
        self.write(json!({"jsonrpc": "2.0", "method": method, "params": params})).await
    }

    /// Answers a request: `Ok(result)` or `Err(error object)`.
    pub async fn respond(
        &self,
        id: Value,
        result: Result<Value, ConnectorError>,
    ) -> Result<(), ConnectorError> {
        let message = match result {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": error.to_rpc()}),
        };
        self.write(message).await
    }

    /// Parses one incoming line; answers to our requests are delivered to their callers.
    pub fn handle_line(&self, line: &str) -> Incoming {
        let Ok(Value::Object(mut msg)) = serde_json::from_str::<Value>(line) else {
            return Incoming::Invalid(line.to_string());
        };
        if msg.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Incoming::Invalid(line.to_string());
        }
        let id = msg.remove("id").filter(|id| !id.is_null());
        let params = msg.remove("params").unwrap_or(Value::Null);
        match (msg.remove("method"), id) {
            (Some(Value::String(method)), Some(id)) => Incoming::Request { id, method, params },
            (Some(Value::String(method)), None) => Incoming::Notification { method, params },
            (None, Some(id)) => {
                let Some(id) = id.as_u64() else { return Incoming::Invalid(line.to_string()) };
                let outcome = match (msg.remove("result"), msg.remove("error")) {
                    (_, Some(error)) => Err(error),
                    (Some(result), None) => Ok(result),
                    (None, None) => return Incoming::Invalid(line.to_string()),
                };
                if let Some(tx) = self.lock_pending().remove(&id) {
                    let _ = tx.send(outcome);
                }
                Incoming::Response
            }
            _ => Incoming::Invalid(line.to_string()),
        }
    }

    /// The other side is gone: fails every waiting request and refuses further writes.
    pub async fn close(&self) {
        self.lock_pending().clear();
        if let Some(mut writer) = self.writer.lock().await.take() {
            let _ = writer.shutdown().await;
        }
    }

    fn lock_pending(&self) -> std::sync::MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Longest protocol line accepted (files never travel over the pipe, so lines stay small).
pub const MAX_LINE: usize = 16 << 20;

/// One line read with [`read_line`].
#[derive(Debug, PartialEq, Eq)]
pub enum Line {
    Text(String),
    /// Longer than the limit: skipped without being kept in memory.
    TooLong,
}

/// Reads one `\n`-terminated line of at most `max` bytes; `None` at end of input.
pub async fn read_line<R: AsyncBufRead + Unpin>(reader: &mut R, max: usize) -> std::io::Result<Option<Line>> {
    let mut buf = Vec::new();
    let mut too_long = false;
    loop {
        let chunk = reader.fill_buf().await?;
        if chunk.is_empty() {
            if buf.is_empty() && !too_long {
                return Ok(None);
            }
            break;
        }
        let (take, done) = match chunk.iter().position(|b| *b == b'\n') {
            Some(i) => (i + 1, true),
            None => (chunk.len(), false),
        };
        if !too_long {
            if buf.len() + take > max + 1 {
                too_long = true;
                buf = Vec::new();
            } else {
                buf.extend_from_slice(&chunk[..take]);
            }
        }
        reader.consume(take);
        if done {
            break;
        }
    }
    if too_long {
        return Ok(Some(Line::TooLong));
    }
    while buf.last().is_some_and(|b| *b == b'\n' || *b == b'\r') {
        buf.pop();
    }
    Ok(Some(Line::Text(String::from_utf8_lossy(&buf).into_owned())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};

    #[tokio::test]
    async fn request_response_round_trip() {
        let (a, b) = tokio::io::duplex(4096);
        let (a_read, a_write) = tokio::io::split(a);
        let (b_read, b_write) = tokio::io::split(b);
        let client = RpcPeer::new(a_write);
        let server = RpcPeer::new(b_write);

        // Server: answer every request with its params.
        tokio::spawn(async move {
            let mut lines = BufReader::new(b_read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Incoming::Request { id, method, params } = server.handle_line(&line) {
                    let result =
                        if method == "fail" { Err(ConnectorError::unsupported("x")) } else { Ok(params) };
                    server.respond(id, result).await.unwrap();
                }
            }
        });
        let reader_peer = client.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(a_read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                reader_peer.handle_line(&line);
            }
        });

        let echoed = client.request("echo", json!({"a": 1}), Duration::from_secs(5)).await.unwrap();
        assert_eq!(echoed, json!({"a": 1}));
        let err = client.request("fail", json!({}), Duration::from_secs(5)).await.unwrap_err();
        assert_eq!(err.kind, ErrorKind::Unsupported);
    }

    #[tokio::test]
    async fn reads_bounded_lines() {
        let input = format!("short\n{}\nnext\r\nlast", "x".repeat(50));
        let mut r = tokio::io::BufReader::with_capacity(8, input.as_bytes());
        assert_eq!(read_line(&mut r, 20).await.unwrap(), Some(Line::Text("short".into())));
        assert_eq!(read_line(&mut r, 20).await.unwrap(), Some(Line::TooLong));
        assert_eq!(read_line(&mut r, 20).await.unwrap(), Some(Line::Text("next".into())));
        assert_eq!(read_line(&mut r, 20).await.unwrap(), Some(Line::Text("last".into())));
        assert_eq!(read_line(&mut r, 20).await.unwrap(), None);
    }

    #[test]
    fn classifies_lines() {
        let (a, _b) = tokio::io::duplex(64);
        let peer = RpcPeer::new(a);
        assert!(matches!(peer.handle_line("hello"), Incoming::Invalid(_)));
        assert!(matches!(peer.handle_line(r#"{"id":1,"method":"x"}"#), Incoming::Invalid(_)));
        assert_eq!(
            peer.handle_line(r#"{"jsonrpc":"2.0","method":"status","params":{"state":"connected"}}"#),
            Incoming::Notification { method: "status".into(), params: json!({"state": "connected"}) }
        );
        assert!(matches!(
            peer.handle_line(r#"{"jsonrpc":"2.0","id":"7","method":"inbound","params":{}}"#),
            Incoming::Request { .. }
        ));
    }
}
