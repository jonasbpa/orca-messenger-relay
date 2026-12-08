//! Bot API transport. The real one goes through frankenstein's `Bot` client (which keeps the
//! token out of error messages); the fake one answers in memory for the conformance suite.

use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use frankenstein::AsyncTelegramApi;
use frankenstein::client_reqwest::Bot;
use frankenstein::response::MethodResponse;
use serde_json::{Value, json};

/// A failed Bot API call. The token never appears in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TgError {
    pub method: String,
    pub code: Option<u64>,
    pub description: String,
    pub retry_after: Option<u64>,
}

impl std::fmt::Display for TgError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.code {
            Some(code) => write!(f, "telegram {} failed ({code}): {}", self.method, self.description),
            None => write!(f, "telegram {} failed: {}", self.method, self.description),
        }
    }
}

#[async_trait]
pub trait TgApi: Send + Sync {
    /// Calls a method with JSON params; returns `result`.
    async fn call(&self, method: &str, params: Value) -> Result<Value, TgError>;
    /// Calls a method uploading `path` as the multipart field `field`.
    async fn upload(&self, method: &str, field: &str, params: Value, path: PathBuf)
    -> Result<Value, TgError>;
    /// Downloads a file by its `file_path` (from `getFile`).
    async fn download(&self, file_path: &str) -> Result<Vec<u8>, TgError>;
}

pub struct RealApi {
    bot: Bot,
    file_base: String,
    client: reqwest::Client,
}

impl RealApi {
    pub fn new(api_url: &str, token: &str) -> Result<Self, String> {
        let base = api_url.trim_end_matches('/');
        // Long polling waits up to 50 s; uploads can take longer.
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|e| e.to_string())?;
        let bot = Bot::builder().api_url(format!("{base}/bot{token}")).client(client.clone()).build();
        Ok(Self { bot, file_base: format!("{base}/file/bot{token}"), client })
    }
}

fn map_error(method: &str, e: frankenstein::Error) -> TgError {
    match e {
        frankenstein::Error::Api(r) => TgError {
            method: method.into(),
            code: Some(r.error_code),
            description: r.description,
            retry_after: r.parameters.and_then(|p| p.retry_after).map(|s| s as u64),
        },
        // Network errors are already stripped of the URL (and so the token) by frankenstein.
        other => {
            TgError { method: method.into(), code: None, description: other.to_string(), retry_after: None }
        }
    }
}

#[async_trait]
impl TgApi for RealApi {
    async fn call(&self, method: &str, params: Value) -> Result<Value, TgError> {
        let res: MethodResponse<Value> =
            self.bot.request(method, Some(params)).await.map_err(|e| map_error(method, e))?;
        Ok(res.result)
    }

    async fn upload(
        &self,
        method: &str,
        field: &str,
        params: Value,
        path: PathBuf,
    ) -> Result<Value, TgError> {
        let res: MethodResponse<Value> = self
            .bot
            .request_with_form_data(method, params, vec![(field, path)])
            .await
            .map_err(|e| map_error(method, e))?;
        Ok(res.result)
    }

    async fn download(&self, file_path: &str) -> Result<Vec<u8>, TgError> {
        let err =
            |d: String| TgError { method: "download".into(), code: None, description: d, retry_after: None };
        let res = self
            .client
            .get(format!("{}/{file_path}", self.file_base))
            .send()
            .await
            .map_err(|e| err(e.without_url().to_string()))?;
        if !res.status().is_success() {
            return Err(TgError {
                method: "download".into(),
                code: Some(u64::from(res.status().as_u16())),
                description: res.status().to_string(),
                retry_after: None,
            });
        }
        Ok(res.bytes().await.map_err(|e| err(e.without_url().to_string()))?.to_vec())
    }
}

/// In-memory Bot API for conformance mode: every call succeeds with plausible results.
#[derive(Default)]
pub struct FakeApi {
    next: AtomicI64,
    pub calls: Mutex<Vec<(String, Value)>>,
}

#[async_trait]
impl TgApi for FakeApi {
    async fn call(&self, method: &str, params: Value) -> Result<Value, TgError> {
        if let Ok(mut c) = self.calls.lock() {
            c.push((method.into(), params.clone()));
        }
        let id = 1000 + self.next.fetch_add(1, Ordering::Relaxed);
        Ok(match method {
            "getUpdates" => {
                tokio::time::sleep(Duration::from_secs(3600)).await;
                json!([])
            }
            "getFile" => json!({"file_id": params["file_id"], "file_path": "files/fixture.bin"}),
            "sendPoll" => {
                json!({"message_id": id, "poll": {"id": format!("poll{id}"), "question": params["question"]}})
            }
            m if m.starts_with("send") => json!({"message_id": id}),
            _ => json!(true),
        })
    }

    async fn upload(
        &self,
        method: &str,
        _field: &str,
        params: Value,
        _path: PathBuf,
    ) -> Result<Value, TgError> {
        self.call(method, params).await
    }

    async fn download(&self, _file_path: &str) -> Result<Vec<u8>, TgError> {
        Ok(b"conformance placeholder".to_vec())
    }
}
