use serde_json::{Value, json};

/// What went wrong in a connector call. Maps 1:1 to the protocol's JSON-RPC error codes and
/// `data.kind`, and from there to the relay API's HTTP status.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ErrorKind {
    /// The connector (or platform) cannot do this. HTTP 400.
    Unsupported,
    /// A file or message that does not exist. HTTP 400.
    NotFound,
    /// The platform asked to slow down. HTTP 502.
    RateLimited { retry_after_ms: Option<u64> },
    /// A file over the platform's limit. HTTP 400.
    TooLarge,
    /// The connector is not connected (starting, restarting, logged out). HTTP 502.
    NotConnected,
    /// Bad params. HTTP 400.
    Invalid,
    /// The method does not exist (an older connector). HTTP 400 as `unsupported`.
    MethodNotFound,
    /// Anything else. HTTP 502.
    Failed,
}

/// An error from a connector call.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct ConnectorError {
    pub kind: ErrorKind,
    pub message: String,
}

pub const CODE_FAILED: i64 = -32000;
pub const CODE_UNSUPPORTED: i64 = -32001;
pub const CODE_NOT_FOUND: i64 = -32002;
pub const CODE_RATE_LIMITED: i64 = -32003;
pub const CODE_TOO_LARGE: i64 = -32004;
pub const CODE_NOT_CONNECTED: i64 = -32005;
pub const CODE_INVALID_REQUEST: i64 = -32600;
pub const CODE_METHOD_NOT_FOUND: i64 = -32601;
pub const CODE_INVALID_PARAMS: i64 = -32602;

impl ConnectorError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    pub fn unsupported(what: impl std::fmt::Display) -> Self {
        Self::new(ErrorKind::Unsupported, format!("unsupported: {what}"))
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotFound, message)
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Invalid, message)
    }

    pub fn too_large(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::TooLarge, message)
    }

    pub fn not_connected(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotConnected, message)
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Failed, message)
    }

    /// Whether the relay API answers 400 (the request cannot work as asked) rather than 502.
    pub fn is_client_error(&self) -> bool {
        matches!(
            self.kind,
            ErrorKind::Unsupported
                | ErrorKind::NotFound
                | ErrorKind::TooLarge
                | ErrorKind::Invalid
                | ErrorKind::MethodNotFound
        )
    }

    /// The JSON-RPC error object.
    pub fn to_rpc(&self) -> Value {
        let (code, kind) = match &self.kind {
            ErrorKind::Unsupported => (CODE_UNSUPPORTED, "unsupported"),
            ErrorKind::NotFound => (CODE_NOT_FOUND, "notFound"),
            ErrorKind::RateLimited { .. } => (CODE_RATE_LIMITED, "rateLimited"),
            ErrorKind::TooLarge => (CODE_TOO_LARGE, "tooLarge"),
            ErrorKind::NotConnected => (CODE_NOT_CONNECTED, "notConnected"),
            ErrorKind::Invalid => (CODE_INVALID_PARAMS, "invalid"),
            ErrorKind::MethodNotFound => {
                return json!({"code": CODE_METHOD_NOT_FOUND, "message": self.message});
            }
            ErrorKind::Failed => (CODE_FAILED, "failed"),
        };
        let mut data = json!({ "kind": kind });
        if let ErrorKind::RateLimited { retry_after_ms: Some(ms) } = self.kind {
            data["retryAfterMs"] = json!(ms);
        }
        json!({ "code": code, "message": self.message, "data": data })
    }

    /// Reads a JSON-RPC error object.
    pub fn from_rpc(error: &Value) -> Self {
        let code = error.get("code").and_then(Value::as_i64).unwrap_or(CODE_FAILED);
        let message = error.get("message").and_then(Value::as_str).unwrap_or("connector error").to_string();
        let data = error.get("data");
        let kind_name = data.and_then(|d| d.get("kind")).and_then(Value::as_str);
        let kind = match (kind_name, code) {
            (Some("unsupported"), _) | (None, CODE_UNSUPPORTED) => ErrorKind::Unsupported,
            (Some("notFound"), _) | (None, CODE_NOT_FOUND) => ErrorKind::NotFound,
            (Some("rateLimited"), _) | (None, CODE_RATE_LIMITED) => ErrorKind::RateLimited {
                retry_after_ms: data.and_then(|d| d.get("retryAfterMs")).and_then(Value::as_u64),
            },
            (Some("tooLarge"), _) | (None, CODE_TOO_LARGE) => ErrorKind::TooLarge,
            (Some("notConnected"), _) | (None, CODE_NOT_CONNECTED) => ErrorKind::NotConnected,
            (Some("invalid"), _) | (None, CODE_INVALID_PARAMS | CODE_INVALID_REQUEST) => ErrorKind::Invalid,
            (_, CODE_METHOD_NOT_FOUND) => ErrorKind::MethodNotFound,
            _ => ErrorKind::Failed,
        };
        Self { kind, message }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_every_kind() {
        for kind in [
            ErrorKind::Unsupported,
            ErrorKind::NotFound,
            ErrorKind::RateLimited { retry_after_ms: Some(1500) },
            ErrorKind::TooLarge,
            ErrorKind::NotConnected,
            ErrorKind::Invalid,
            ErrorKind::MethodNotFound,
            ErrorKind::Failed,
        ] {
            let err = ConnectorError::new(kind, "x");
            assert_eq!(ConnectorError::from_rpc(&err.to_rpc()), err);
        }
    }

    #[test]
    fn method_not_found_is_a_client_error() {
        let err = ConnectorError::from_rpc(&json!({"code": -32601, "message": "nope"}));
        assert_eq!(err.kind, ErrorKind::MethodNotFound);
        assert!(err.is_client_error());
        assert!(!ConnectorError::failed("x").is_client_error());
    }
}
