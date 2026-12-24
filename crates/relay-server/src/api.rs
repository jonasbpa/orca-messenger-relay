//! The bot-facing HTTP API. `/v1/*` is the current path; `/internal/*` stays as a permanent
//! alias, so scripts written for the TypeScript relay keep working.

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequest, Multipart, Path as UrlPath, Query, Request, State,
};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use relay_core::history::{HistoryEntry, parse_before};
use relay_core::request::{parse_delete, parse_edit, parse_history, parse_react, parse_send, parse_typing};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tracing::warn;

use crate::bot::Bot;
use crate::bots::BotSlot;
use crate::core::{Core, VERSION};
use crate::files::{resolve, safe_name};
use crate::send::SendError;

/// Uploads through `/v1/send` (multipart) may be this big in total.
const UPLOAD_LIMIT: usize = 100 << 20;

type AppState = Arc<Core>;

/// The address of the client of a request (plain or TLS listener).
#[derive(Clone, Copy, Debug)]
pub struct Peer(pub std::net::SocketAddr);

impl<'a> axum::extract::connect_info::Connected<axum::serve::IncomingStream<'a, tokio::net::TcpListener>>
    for Peer
{
    fn connect_info(stream: axum::serve::IncomingStream<'a, tokio::net::TcpListener>) -> Self {
        Peer(*stream.remote_addr())
    }
}

/// An error answer: `{ok: false, error}`.
struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"ok": false, "error": self.1}))).into_response()
    }
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message.into())
}

impl From<SendError> for ApiError {
    fn from(e: SendError) -> Self {
        match e {
            SendError::Request(m) => bad(m),
            SendError::Channel(m) => {
                warn!("send failed: {m}");
                ApiError(StatusCode::BAD_GATEWAY, "send failed".into())
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Send,
    Admin,
    /// Reading and editing connectors: only the admin token, and only when one is set, so the
    /// bot's own token can never change who may talk to it.
    Config,
}

/// Constant-time check of `Authorization: Bearer <token>`.
fn bearer(headers: &HeaderMap, token: &str) -> bool {
    let got = headers.get(header::AUTHORIZATION).map(|v| v.as_bytes()).unwrap_or_default();
    let expected = format!("Bearer {token}");
    got.len() == expected.len() && bool::from(got.ct_eq(expected.as_bytes()))
}

/// Whether the request may use an endpoint. No token configured, no access.
fn authorized(core: &Core, headers: &HeaderMap, scope: Scope) -> bool {
    let matches = |token: &Option<String>| token.as_ref().is_some_and(|t| bearer(headers, t));
    let api = &core.config.api;
    // The session token of the discovery file opens everything (it is as private as relay.toml).
    if session(core, headers) {
        return true;
    }
    match scope {
        Scope::Send => matches(&api.token),
        Scope::Admin => matches(&api.admin_token) || (api.admin_token.is_none() && matches(&api.token)),
        Scope::Config => matches(&api.admin_token),
    }
}

/// Whether the request carries the session token of the discovery file: a program of the
/// relay's own user on its own machine.
fn session(core: &Core, headers: &HeaderMap) -> bool {
    bearer(headers, &core.session_token)
}

fn guard(core: &Core, headers: &HeaderMap, scope: Scope) -> Result<(), ApiError> {
    if authorized(core, headers, scope) { Ok(()) } else { Err(forbidden()) }
}

/// Names the bot an owner's key speaks for, in a relay with several bots.
const BOT_HEADER: &str = "x-relay-bot";

fn forbidden() -> ApiError {
    ApiError(StatusCode::FORBIDDEN, "Forbidden resource".into())
}

fn named_bot(headers: &HeaderMap) -> Option<&str> {
    headers.get(BOT_HEADER)?.to_str().ok().map(str::trim).filter(|id| !id.is_empty())
}

/// A slot's bot, or why it does not run (only for its own key or the owner's).
fn running(slot: &BotSlot) -> Result<Arc<Bot>, ApiError> {
    slot.running().cloned().ok_or_else(|| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "this bot is off in the relay; see its Messenger Relay panel".into(),
        )
    })
}

/// The bot a send, history or file call is for. With several bots the key alone decides it:
/// each opens one bot, and nothing in the request can name another. The owner's keys open no
/// bot by themselves, so a tool that holds one cannot act as a bot by mistake: they name it in
/// `x-relay-bot`.
fn caller(core: &Core, headers: &HeaderMap) -> Result<Arc<Bot>, ApiError> {
    if !core.central() {
        guard(core, headers, Scope::Send)?;
        return running(&core.bots.only());
    }
    let mut own = None;
    for slot in core.bots.all() {
        let token = slot.config.as_ref().and_then(|c| c.token.as_ref());
        // Every key is compared, whichever matches.
        if bearer(headers, &slot.key) | token.is_some_and(|t| bearer(headers, t)) {
            own = Some(slot);
        }
    }
    if let Some(slot) = own {
        if named_bot(headers).is_some_and(|id| id != slot.id) {
            return Err(forbidden());
        }
        return running(&slot);
    }
    guard(core, headers, Scope::Config)?;
    addressed(core, headers)
}

/// The bot an owner's call is about: the only one, or the one `x-relay-bot` names.
fn addressed(core: &Core, headers: &HeaderMap) -> Result<Arc<Bot>, ApiError> {
    if !core.central() {
        return running(&core.bots.only());
    }
    let id = named_bot(headers).ok_or_else(|| {
        ApiError(StatusCode::FORBIDDEN, format!("this relay serves several bots: name one in the {BOT_HEADER} header, or use that bot's own key"))
    })?;
    let slot = core
        .bots
        .get(id)
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "this relay does not have that bot".into()))?;
    running(&slot)
}

/// The calls of a bot, on every address.
fn bot_calls() -> Router<AppState> {
    let mut app = Router::new().route("/healthz", get(healthz)).route("/v1/files/{id}", get(file));
    for prefix in ["/v1", "/internal"] {
        app = app
            .route(&format!("{prefix}/send"), post(send).layer(DefaultBodyLimit::max(UPLOAD_LIMIT)))
            .route(&format!("{prefix}/react"), post(react))
            .route(&format!("{prefix}/typing"), post(typing))
            .route(&format!("{prefix}/edit"), post(edit))
            .route(&format!("{prefix}/delete"), post(delete))
            .route(&format!("{prefix}/history"), get(history));
    }
    app
}

/// The old address of a bot that moved here (`moves.rs`). Its old API token and the bot's own key
/// open that bot's calls, and nothing else is answered.
pub(crate) fn door(core: Arc<Core>, bot: String, token: Option<String>) -> Router {
    let who = Arc::new(OldAddress { core: core.clone(), bot, token });
    bot_calls()
        .route("/v1/status", get(bot_status))
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "not found".into()) })
        .with_state(core)
        .layer(axum::middleware::from_fn_with_state(who, only_its_bot))
}

struct OldAddress {
    core: Arc<Core>,
    bot: String,
    /// The API token of the relay that was there.
    token: Option<String>,
}

async fn only_its_bot(
    State(who): State<Arc<OldAddress>>,
    mut req: Request,
    next: axum::middleware::Next,
) -> Response {
    let OldAddress { core, bot, token } = &*who;
    if req.uri().path() == "/healthz" {
        return next.run(req).await;
    }
    let headers = req.headers();
    let slot = core.bots.get(bot);
    let opens = |key: &str| bearer(headers, key);
    let known = slot.as_ref().is_some_and(|s| opens(&s.key)) | token.as_ref().is_some_and(|t| opens(t));
    // From here on the call is the bot's own, as on the relay's address.
    let own = slot.filter(|_| known).and_then(|s| format!("Bearer {}", s.key).parse().ok());
    let Some(own) = own else { return forbidden().into_response() };
    req.headers_mut().insert(header::AUTHORIZATION, own);
    req.headers_mut().remove(BOT_HEADER);
    next.run(req).await
}

pub fn router(core: Arc<Core>) -> Router {
    bot_calls()
        .route("/v1/status", get(status))
        .route("/v1/shutdown", post(shutdown))
        .route("/v1/connectors", get(connectors))
        .route("/v1/connectors/{id}", axum::routing::put(edit_connector).delete(remove_connector))
        .route("/v1/custom/review", post(review_custom))
        .route("/v1/custom/jobs", post(start_job))
        .route("/v1/custom/jobs/{id}", get(show_job).delete(cancel_job))
        .route("/v1/settings", axum::routing::put(edit_settings))
        .route("/v1/bots", post(add_bot))
        .route("/v1/bots/{id}", axum::routing::put(edit_bot).delete(remove_bot))
        .route("/v1/events", get(events))
        .route("/v1/connectors/{id}/pairing", get(pairing))
        .route("/v1/connectors/{id}/invites", post(new_invite))
        .route("/v1/connectors/{id}/invites/{invite}", axum::routing::delete(drop_invite))
        .route("/v1/connectors/{id}/requests", axum::routing::put(mark_request))
        .route("/v1/held/{kind}/{id}", axum::routing::delete(release))
        .route("/v1/outbox", get(outbox))
        .route("/v1/outbox/{id}/done", post(outbox_done))
        .route("/v1/test", post(test_message))
        .route("/v1/moves", post(move_here))
        .route("/v1/moves/{id}", axum::routing::delete(move_back))
        .route("/v1/moves/{id}/old-address", axum::routing::delete(close_old_address))
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "not found".into()) })
        .with_state(core)
}

/// Unauthenticated, so it only answers on the relay's own machine (also inside a container,
/// where the health check connects over loopback). A reverse proxy on the same machine connects
/// over loopback too, but names the client it forwards: such requests are not local.
async fn healthz(
    State(core): State<AppState>,
    ConnectInfo(Peer(peer)): ConnectInfo<Peer>,
    headers: axum::http::HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"]
        .iter()
        .any(|h| headers.contains_key(*h));
    if !peer.ip().to_canonical().is_loopback() || forwarded {
        return Err(ApiError(StatusCode::NOT_FOUND, "not found".into()));
    }
    Ok(Json(json!({"ok": true, "bootId": core.boot_id})))
}

fn parse_json(bytes: &Bytes) -> Result<Value, ApiError> {
    serde_json::from_slice(bytes).map_err(|_| bad("expected a JSON body"))
}

/// The folder of one multipart send: created exclusively, removed when the send is done (or
/// failed), so uploads never pile up and two requests never share a file.
pub struct UploadDir(Option<std::path::PathBuf>);

impl UploadDir {
    /// Keeps the uploaded files that were sent (the history points at them) and removes the
    /// others; with none sent, the whole folder goes when the guard drops.
    fn keep_only(&mut self, delivered: &[String]) {
        let Some(dir) = &self.0 else { return };
        let delivered: Vec<std::path::PathBuf> =
            delivered.iter().filter_map(|p| std::fs::canonicalize(p).ok()).collect();
        let mut kept = false;
        // Each file has its own subfolder: <dir>/<n>/<name>.
        for sub in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let sent = std::fs::read_dir(sub.path())
                .into_iter()
                .flatten()
                .flatten()
                .any(|f| std::fs::canonicalize(f.path()).is_ok_and(|p| delivered.contains(&p)));
            if sent {
                kept = true;
            } else {
                let _ = std::fs::remove_dir_all(sub.path());
            }
        }
        if kept {
            self.0 = None;
        }
    }
}

impl Drop for UploadDir {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

static UPLOADS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn new_upload_dir(root: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    std::fs::create_dir_all(root)?;
    loop {
        let n = UPLOADS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = root.join(format!("{}-{}-{n}", relay_core::time::now_ms(), std::process::id()));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
}

/// The JSON body of a send, from `application/json` or from the `request` field of a
/// `multipart/form-data` upload. File fields are saved and added to `files`; a field named
/// `sticker` becomes the sticker.
async fn send_body(bot: &Bot, req: Request) -> Result<(Value, UploadDir), ApiError> {
    let multipart = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("multipart/form-data"));
    if !multipart {
        let bytes = Bytes::from_request(req, &()).await.map_err(|_| bad("could not read the body"))?;
        return Ok((parse_json(&bytes)?, UploadDir(None)));
    }
    let mut form = Multipart::from_request(req, &()).await.map_err(|_| bad("invalid multipart body"))?;
    let store_error = || ApiError(StatusCode::INTERNAL_SERVER_ERROR, "cannot store the upload".into());
    let dir = new_upload_dir(&bot.uploads_dir).map_err(|_| store_error())?;
    let guard = UploadDir(Some(dir.clone()));
    let mut body: Option<Value> = None;
    let mut uploaded: Vec<String> = Vec::new();
    let mut sticker: Option<String> = None;
    while let Some(field) =
        form.next_field().await.map_err(|e| bad(format!("invalid multipart body: {e}")))?
    {
        let name = field.name().unwrap_or("").to_string();
        if name == "request" {
            let bytes = field.bytes().await.map_err(|_| bad("could not read the request field"))?;
            body = Some(parse_json(&bytes)?);
            continue;
        }
        let file_name = safe_name(field.file_name().unwrap_or("upload.bin"));
        let file_dir = dir.join(format!("{}", uploaded.len() + usize::from(sticker.is_some())));
        tokio::fs::create_dir(&file_dir).await.map_err(|_| store_error())?;
        let path = file_dir.join(&file_name);
        // Written as it arrives, never held whole in memory (the body limit bounds the total).
        let mut field = field;
        let mut file = tokio::fs::File::create(&path).await.map_err(|_| store_error())?;
        while let Some(chunk) = field.chunk().await.map_err(|_| bad("could not read an uploaded file"))? {
            tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.map_err(|_| store_error())?;
        }
        tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(|_| store_error())?;
        drop(file);
        let path = path.to_string_lossy().into_owned();
        if name == "sticker" {
            sticker = Some(path);
        } else {
            uploaded.push(path);
        }
    }
    let mut body = body.ok_or_else(|| bad("multipart sends need a `request` field with the JSON body"))?;
    let obj = body.as_object_mut().ok_or_else(|| bad("expected a JSON object"))?;
    if !uploaded.is_empty() {
        let files = obj.entry("files").or_insert_with(|| json!([]));
        let list = files.as_array_mut().ok_or_else(|| bad("files: expected an array of absolute paths"))?;
        list.extend(uploaded.into_iter().map(Value::String));
    }
    if let Some(path) = sticker {
        obj.insert("sticker".into(), json!({ "path": path }));
    }
    Ok((body, guard))
}

async fn send(State(core): State<AppState>, req: Request) -> Result<Json<Value>, ApiError> {
    let bot = caller(&core, req.headers())?;
    // The upload folder lives until the send is done. Then the files that went out stay (the
    // history points at them) and the others go, whatever the answer.
    let (body, mut uploads) = send_body(&bot, req).await?;
    let parsed = parse_send(&body, &bot.config.all_label).map_err(bad)?;
    let channel = parsed.target.channel.clone();
    let files = parsed.files.len();
    let mut delivered = Vec::new();
    let result = bot.send_tracked(parsed, &mut delivered).await;
    uploads.keep_only(&delivered);
    let ids = result?;
    bot.audit.write("relay-send", json!({"channel": channel, "files": files}));
    let mut out = json!({"ok": true});
    if let Some(first) = ids.first() {
        out["messageId"] = json!(first);
    }
    out["messageIds"] = json!(ids);
    Ok(Json(out))
}

async fn react(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let bot = caller(&core, &headers)?;
    let req = parse_react(&parse_json(&body)?).map_err(bad)?;
    bot.react(req).await?;
    Ok(Json(json!({"ok": true})))
}

async fn typing(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let bot = caller(&core, &headers)?;
    let req = parse_typing(&parse_json(&body)?).map_err(bad)?;
    bot.typing(req).await?;
    Ok(Json(json!({"ok": true})))
}

async fn edit(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let bot = caller(&core, &headers)?;
    let req = parse_edit(&parse_json(&body)?).map_err(bad)?;
    bot.edit(req).await?;
    Ok(Json(json!({"ok": true})))
}

async fn delete(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let bot = caller(&core, &headers)?;
    let req = parse_delete(&parse_json(&body)?).map_err(bad)?;
    bot.delete(req).await?;
    Ok(Json(json!({"ok": true})))
}

/// The latest messages of a chat (oldest first), inbound and sent.
async fn history(
    State(core): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let bot = caller(&core, &headers)?;
    let q = parse_history(&query).map_err(bad)?;
    let before = q.before.as_deref().map(parse_before);
    let records = bot
        .store
        .list(&q.target.channel, &q.target.chat_id, q.limit, before.as_ref())
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let messages: Vec<HistoryEntry> = records
        .into_iter()
        .map(|mut r| {
            r.from = bot.config.webhook.label(&r.from);
            HistoryEntry::from(r)
        })
        .collect();
    Ok(Json(json!({"ok": true, "messages": messages})))
}

/// Stops the relay as Ctrl+C does (`orca-relay service stop` uses it where the service manager
/// cannot signal the process). The answer goes out before the relay stops.
async fn shutdown(State(core): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Admin)?;
    core.request_stop();
    Ok(Json(json!({"ok": true})))
}

fn connector_status(h: &crate::core::Handle, channel: &str) -> Value {
    let s = h.snapshot();
    json!({
        "id": h.config.id,
        "channel": channel,
        "kind": h.config.kind,
        "connector": s.info,
        "started": s.started,
        "state": s.status.state,
        "detail": s.status.detail,
        "pairing": s.pairing.is_some(),
        "lastInbound": s.last_inbound.map(relay_core::time::iso_ms),
        "capabilities": s.caps,
    })
}

fn status_of(bot: &Bot) -> Value {
    let (buffered, history) = bot.store.counts().unwrap_or((0, 0));
    let mut webhook = webhook_view(bot);
    webhook.as_object_mut().map(|w| w.remove("orcaHookId"));
    json!({
        "webhook": webhook,
        "pending": {"buffered": buffered},
        "history": {"messages": history},
        "transcription": {"ready": bot.transcriber.unavailable().is_none(), "problem": bot.transcriber.unavailable()},
    })
}

/// `/v1/status` on the old address of a bot: what a relay of its own would say.
async fn bot_status(State(core): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, ApiError> {
    let bot = caller(&core, &headers)?;
    let handles = core.handles();
    let mine = handles.iter().filter(|h| h.serves(&bot.config.id));
    let connectors: Vec<Value> = mine.map(|h| connector_status(h, &h.name_for(&bot.config))).collect();
    let mut out = json!({"ok": true, "version": VERSION, "connectors": connectors});
    add(&mut out, status_of(&bot));
    Ok(Json(out))
}

async fn status(State(core): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Admin)?;
    let connectors: Vec<Value> =
        core.handles().iter().map(|h| connector_status(h, &h.config.channel)).collect();
    let mut out = json!({"ok": true, "version": VERSION, "connectors": connectors});
    if core.central() {
        let slots = core.bots.all();
        let bots = slots.iter().map(|slot| {
            let mut v = slot.running().map_or_else(|| json!({}), |b| status_of(b));
            v["id"] = json!(slot.id);
            v["name"] = json!(slot.name);
            v["running"] = json!(slot.running().is_some());
            v
        });
        out["bots"] = bots.collect();
    } else if let Some(bot) = core.bots.only().running() {
        add(&mut out, status_of(bot));
    }
    Ok(Json(out))
}

/// Puts the keys of one JSON object into another.
fn add(out: &mut Value, more: Value) {
    if let (Some(out), Value::Object(more)) = (out.as_object_mut(), more) {
        out.extend(more);
    }
}

/// How the calls of a bot's webhook go. Its URL is never shown.
fn webhook_view(bot: &Bot) -> Value {
    let last = bot.last_webhook.lock().ok().and_then(|l| *l);
    let rejected = last.is_some_and(|(_, r)| r == crate::forward::Delivery::CredentialsRejected);
    json!({
        "configured": bot.config.webhook.url.is_some(),
        "orcaHookId": bot.config.webhook.url.as_deref().and_then(crate::manage::orca_hook_id),
        "lastAttempt": last.map(|(ts, _)| relay_core::time::iso_ms(ts)),
        "lastDelivered": last.map(|(_, result)| result == crate::forward::Delivery::Delivered),
        "credentialsRejected": bot.outbox.has_credential_failures() || rejected,
    })
}

/// What `GET /v1/connectors` says about a bot and its settings.
fn bot_view(core: &Core, bot: &Bot, here: bool) -> Value {
    let (buffered, _) = bot.store.counts().unwrap_or((0, 0));
    json!({
        "settings": crate::manage::describe_settings(&core.config, &bot.config),
        "transcription": bot.transcriber.settings(here),
        "delivery": delivery(bot),
        "webhook": webhook_view(bot),
        "pending": {"buffered": buffered},
    })
}

/// The relay's connectors as configured, disabled ones included, with their state. No secret
/// goes out: `secrets` only says which are set.
async fn connectors(State(core): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let here = session(&core, &headers);
    let configured = core.connectors();
    // What the manifests of the owner's own connectors say, while their approval holds.
    let mut own = HashMap::new();
    for c in configured.iter().filter(|c| c.kind == "external" && crate::manage::preset_of(c).is_none()) {
        let found = match c.approved {
            Some(_) => core.reviews.manifest(&c.id, crate::connectors::launch_of(c)).await,
            None => Ok(None),
        };
        let mut v = crate::manage::describe_custom(c, found.as_ref().ok().and_then(|m| m.as_ref()), here);
        v["problem"] = json!(found.err());
        own.insert(c.id.clone(), v);
    }
    let list: Vec<Value> = configured
        .iter()
        .map(|c| {
            let mut v = crate::manage::describe(&core.config, c);
            if core.central() {
                v["held"] = json!(core.held.has(crate::recovery::Kind::Connection, &c.id));
            }
            v["custom"] = json!(own.get(&c.id));
            if let Some(h) = core.by_id(&c.id) {
                let s = h.snapshot();
                v["started"] = json!(s.started);
                v["state"] = json!(s.status.state);
                v["detail"] = json!(s.status.detail);
                v["pairing"] = json!(s.pairing.is_some());
                v["lastInbound"] = json!(s.last_inbound.map(relay_core::time::iso_ms));
                v["groupsSupported"] = json!(s.caps.groups == Some(true));
                let seen = h.seen_groups.lock().map(|g| g.clone()).unwrap_or_default();
                v["seenGroups"] = json!(seen);
                v["account"] = json!(s.account());
                v["problem"] = json!(s.problem);
                v["platform"] = json!(s.info.as_ref().map(|i| &i.platform));
                v["strangersSupported"] = json!(s.caps.strangers == Some(true));
                v["leaveGroupsSupported"] = json!(s.caps.leave_groups == Some(true));
                let requests = h.requests.lock().map(|r| r.clone()).unwrap_or_default();
                v["requests"] = json!(requests);
                let now = relay_core::time::now_ms();
                let invites: Vec<Value> = h
                    .invites
                    .lock()
                    .map(|i| i.iter().filter(|i| i.expires > now).map(invite_view).collect())
                    .unwrap_or_default();
                v["invites"] = json!(invites);
                if let Ok(contacts) = h.contacts.lock() {
                    v["contacts"] = json!(
                        contacts
                            .iter()
                            .filter(|(id, _)| h.allowed.contains(id))
                            .collect::<std::collections::BTreeMap<_, _>>()
                    );
                }
            }
            if let Some(d) = crate::core::auto_leave(c) {
                v["autoLeaveMinutes"] = json!(d.as_secs() / 60);
            } else {
                v["autoLeaveMinutes"] = Value::Null;
            }
            v
        })
        .collect();
    let read_only = crate::manage::read_only(&core.config);
    let mut out = json!({
        "ok": true,
        "version": VERSION,
        "editable": read_only.is_none(),
        "readOnly": read_only,
        "connectors": list,
        "build": crate::core::build_info(here),
    });
    if core.central() {
        let slots = core.bots.all();
        let bots = slots.iter().map(|slot| {
            let mut v = slot.running().map_or_else(|| json!({}), |b| bot_view(&core, b, here));
            v["id"] = json!(slot.id);
            v["name"] = json!(slot.name);
            v["running"] = json!(slot.running().is_some());
            v["problem"] = json!(slot.problem());
            v["held"] = json!(core.held.has(crate::recovery::Kind::Bot, &slot.id));
            // The name it knows each of its connections by.
            let handles = core.handles();
            let mine = slot.config.iter().flat_map(|c| {
                handles
                    .iter()
                    .filter(|h| h.serves(&c.id))
                    .map(|h| (h.config.id.clone(), json!(h.name_for(c))))
            });
            v["channels"] = Value::Object(mine.collect());
            v
        });
        out["bots"] = bots.collect();
        out["problems"] = json!(core.problems.read().map(|p| p.clone()).unwrap_or_default());
        if here {
            out["moves"] = crate::moves::describe(&core);
        }
    } else if let Some(bot) = core.bots.only().running() {
        out["botName"] = json!(bot.config.name);
        add(&mut out, bot_view(&core, bot, here));
    }
    Ok(Json(out))
}

/// Adds a connector from a preset or changes one (`enabled`, `allowed`, the Telegram token),
/// writes `relay.toml` and restarts the relay with it. The answer goes out before the restart.
async fn edit_connector(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    // serde's message can quote a value (a token sent with the wrong type): only an unknown
    // field is named.
    let mut edit: crate::manage::Edit = serde_json::from_value(parse_json(&body)?).map_err(|e| {
        let e = e.to_string();
        match e.strip_prefix("unknown field ") {
            Some(rest) => bad(format!("unknown field {}", rest.split(',').next().unwrap_or(""))),
            None => bad("expected {preset?, enabled?, allowed?: [string], token?: string}"),
        }
    })?;
    // A command line runs a program: only a program on the relay's own machine, with the
    // session token, may add one; the admin token can reach the relay from elsewhere.
    if edit.review.is_none() && edit.custom() && !session(&core, &headers) {
        return Err(bad(
            "command: a connector of your own is added on the relay's machine (orca-relay or the Orca plugin there)",
        ));
    }
    if edit.review.is_some() || edit.settings.is_some() {
        local(&core, &headers)?;
    }
    if let Some(digest) = &edit.review {
        let shown = core.reviews.get(digest).ok_or_else(|| {
            ApiError(StatusCode::CONFLICT, "Look at the connector again before you connect it.".into())
        })?;
        let now = crate::custom::review_again(&shown).await.map_err(refused)?;
        edit.reviewed = Some(now);
    }
    let _one = core.edit_lock.lock().await;
    if edit.reviewed.is_none()
        && let Some(c) = core.connectors().into_iter().find(|c| c.id == id && c.approved.is_some())
    {
        let found = core.reviews.manifest(&id, crate::connectors::launch_of(&c)).await;
        if edit.settings.is_some() {
            edit.manifest = found.map_err(refused)?;
        } else if let Ok(m) = found {
            edit.manifest = m;
        }
    }
    if let Some(p) = edit.preset.as_deref().and_then(|n| crate::manage::PRESETS.iter().find(|p| p.name == n))
    {
        let c = crate::config::ConnectorConfig { id: id.clone(), kind: p.kind.into(), ..Default::default() };
        if let Err(e) = crate::connectors::create(&core.factory, &core.config.base_dir, &c) {
            return Err(ApiError(StatusCode::CONFLICT, e.to_string()));
        }
    }
    if core.restart_requested() || core.stopping() {
        return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
    }
    crate::manage::write(&core.config, &core.connectors(), &id, &edit).map_err(not_edited)?;
    core.audit.write("connector-edited", json!({"connector": id}));
    applied(&core)
}

/// Removes a connector from `relay.toml`, then restarts the connectors like an edit.
async fn remove_connector(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let _one = core.edit_lock.lock().await;
    if core.restart_requested() || core.stopping() {
        return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
    }
    crate::manage::remove(&core.config, &core.connectors(), &id).map_err(not_edited)?;
    core.audit.write("connector-removed", json!({"connector": id}));
    applied(&core)
}

/// Puts the edited file to work: only the connectors it changes restart. Older clients wait for
/// the relay to come back when `restarting` is true.
fn applied(core: &Arc<Core>) -> Result<Json<Value>, ApiError> {
    core.reviews.forget();
    let restarting = core.reload_connectors().is_err();
    if restarting {
        core.request_restart();
    }
    Ok(Json(json!({"ok": true, "restarting": restarting})))
}

/// Turns on a bot (`bots`) or a connection (`connectors`) that waits after repeated crashes.
async fn release(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath((kind, id)): UrlPath<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    use crate::recovery::Kind;
    guard(&core, &headers, Scope::Config)?;
    let _one = core.edit_lock.lock().await;
    let released = match kind.as_str() {
        "bots" => core.held.release(Kind::Bot, &id),
        "connectors" => core.release(&id).await,
        _ => false,
    };
    if !released {
        return Err(ApiError(StatusCode::NOT_FOUND, "that part is not held".into()));
    }
    core.audit.write("part-released", json!({"kind": kind, "id": id}));
    if kind == "bots" {
        return applied(&core);
    }
    Ok(Json(json!({"ok": true, "restarting": false})))
}

/// Why a connector of the owner's own was refused.
fn refused(p: relay_connector::Problem) -> ApiError {
    ApiError(StatusCode::CONFLICT, p.message)
}

/// Only for a program of the relay's own user on its own machine: what follows reads folders
/// and starts programs there.
fn local(core: &Core, headers: &HeaderMap) -> Result<(), ApiError> {
    guard(core, headers, Scope::Config)?;
    if session(core, headers) {
        return Ok(());
    }
    Err(ApiError(
        StatusCode::FORBIDDEN,
        "Your own connectors are added and set up on the relay's computer.".into(),
    ))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewBody {
    path: std::path::PathBuf,
    #[serde(default)]
    args: Vec<String>,
}

/// Looks at a connector folder or program, starting nothing: what it is, what it would run and
/// what it needs. A connector that cannot be added answers `{ok: false, problem}`.
async fn review_custom(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    local(&core, &headers)?;
    let body: ReviewBody =
        serde_json::from_value(parse_json(&body)?).map_err(|_| bad("expected {path, args?: [string]}"))?;
    let found = tokio::task::spawn_blocking(move || crate::custom::review(&body.path, &body.args))
        .await
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let review = match found {
        Ok(r) => r,
        Err(p) => return Ok(Json(json!({"ok": false, "error": p.message, "problem": p}))),
    };
    core.reviews.keep(&review);
    let connectors = core.connectors();
    let stem = review.command.first().and_then(|p| std::path::Path::new(p).file_stem());
    let stem = stem.map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
    let plain: String = stem.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(36).collect();
    let plain = if plain.is_empty() { "custom".to_string() } else { plain };
    let (id, channel) = match &review.manifest {
        Some(m) => (m.id.clone(), m.channel.clone()),
        None => (plain.clone(), plain),
    };
    let free = |name: &str, taken: &dyn Fn(&str) -> bool| {
        let base: String = name.chars().take(36).collect();
        std::iter::once(name.to_string())
            .chain((2..).map(|n| format!("{base}-{n}")))
            .find(|n| !taken(n))
            .unwrap_or_default()
    };
    // Every id there ever was may still have a login in the state folder.
    let states = core.config.state_dir.join("connectors");
    let suggest = json!({
        "id": free(&id, &|n| connectors.iter().any(|c| c.id.eq_ignore_ascii_case(n))),
        "channel": free(&channel, &|n| connectors.iter().any(|c| c.channel == n)),
    });
    let known = states.join(suggest["id"].as_str().unwrap_or_default()).is_dir();
    Ok(Json(json!({
        "ok": true,
        "review": review,
        "suggest": suggest,
        // A login from before is still there, and is used again.
        "returning": known,
    })))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct JobBody {
    kind: String,
    review: String,
}

/// Starts the install or the quick check of a reviewed connector.
async fn start_job(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    local(&core, &headers)?;
    let body: JobBody =
        serde_json::from_value(parse_json(&body)?).map_err(|_| bad("expected {kind, review}"))?;
    let kind = match body.kind.as_str() {
        "install" => crate::jobs::Kind::Install,
        "check" => crate::jobs::Kind::Check,
        _ => return Err(bad("kind: install or check")),
    };
    let shown = core
        .reviews
        .get(&body.review)
        .ok_or_else(|| ApiError(StatusCode::CONFLICT, "Look at the connector again first.".into()))?;
    // What runs is what the owner sees: the folder is read again first.
    let review = crate::custom::review_again(&shown).await.map_err(refused)?;
    if core.stopping() || *core.stream_stop.borrow() {
        return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
    }
    let job = core
        .jobs
        .start(kind, review)
        .ok_or_else(|| ApiError(StatusCode::CONFLICT, "Another install or check is running.".into()))?;
    core.audit.write("connector-job", json!({"kind": body.kind}));
    Ok(Json(json!({"ok": true, "job": job})))
}

async fn show_job(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    local(&core, &headers)?;
    let job = core.jobs.get(&id).ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "no such job".into()))?;
    Ok(Json(json!({"ok": true, "job": job})))
}

async fn cancel_job(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    local(&core, &headers)?;
    let job = core.jobs.cancel(&id).ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "no such job".into()))?;
    Ok(Json(json!({"ok": true, "job": job})))
}

/// What changes, as server-sent events (`data:` lines of JSON), until the client goes or the
/// relay stops. A client that falls behind skips what it missed and gets a `lagged` event.
async fn events(
    State(core): State<AppState>,
    headers: HeaderMap,
) -> Result<
    axum::response::sse::Sse<
        impl futures_util::Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>,
    >,
    ApiError,
> {
    use axum::response::sse::{Event, KeepAlive, Sse};
    use tokio::sync::broadcast::error::RecvError;
    guard(&core, &headers, Scope::Config)?;
    let rx = core.events_out.subscribe();
    let stop = core.stream_stop.subscribe();
    let stream =
        futures_util::stream::unfold((rx, stop, core, false), |(mut rx, mut stop, core, done)| async move {
            if done {
                return None;
            }
            let (value, done) = tokio::select! {
                biased;
                _ = stop.wait_for(|stopped| *stopped) => {
                    (json!({"type": "stopping", "restart": core.restart_requested()}), true)
                }
                event = rx.recv() => match event {
                    Ok(v) => (v, false),
                    Err(RecvError::Lagged(n)) => (json!({"type": "lagged", "missed": n}), false),
                    Err(RecvError::Closed) => return None,
                },
            };
            Some((Ok(Event::default().data(value.to_string())), (rx, stop, core, done)))
        });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15))))
}

#[cfg(test)]
#[tokio::test]
async fn an_event_stream_opened_during_shutdown_ends() {
    let dir = std::env::temp_dir().join(format!("relay-late-sse-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let env = crate::config::Env::from([("RELAY_STATE_DIR".into(), dir.to_string_lossy().into_owned())]);
    let config = crate::config::load(None, &env, &dir).unwrap();
    let core = crate::build(
        config,
        crate::RunOptions { factory: Arc::new(|_| None), legacy_telegram: None, discovery: None },
    )
    .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(header::AUTHORIZATION, format!("Bearer {}", core.session_token).parse().unwrap());
    core.stream_stop.send_replace(true);
    let body = events(State(core.clone()), headers).await.ok().unwrap().into_response().into_body();
    let text = tokio::time::timeout(std::time::Duration::from_secs(1), axum::body::to_bytes(body, 1024))
        .await
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&text).contains("\"type\":\"stopping\""));
    drop(core);
    std::fs::remove_dir_all(dir).unwrap();
}

/// Changes relay-wide behavior (`echo`, `quietMs`), writes `relay.toml` and restarts the relay.
async fn edit_settings(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let edit = settings_edit(&core, &headers, &body)?;
    let _one = core.edit_lock.lock().await;
    if core.restart_requested() || core.stopping() {
        return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
    }
    crate::manage::write_settings(&core.config, &edit).map_err(not_edited)?;
    core.audit.write("settings-edited", json!({}));
    if core.central() {
        // Only the bots start again with the new programs; the connections stay.
        return applied(&core);
    }
    core.request_restart();
    Ok(Json(json!({"ok": true, "restarting": true})))
}

/// Changes one bot of a relay with several. Only that bot starts again: its connections and the
/// other bots do not notice.
async fn edit_bot(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let edit = settings_edit(&core, &headers, &body)?;
    let _one = core.edit_lock.lock().await;
    if core.restart_requested() || core.stopping() {
        return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
    }
    if core.central() && core.bots.get(&id).is_none() {
        return Err(ApiError(StatusCode::NOT_FOUND, "this relay does not have that bot".into()));
    }
    crate::manage::write_bot(&core.config, &id, &edit).map_err(not_edited)?;
    core.audit.write("bot-edited", json!({"bot": id}));
    applied(&core)
}

/// Adds a bot to a relay with several. Nothing else starts again.
async fn add_bot(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let bot: crate::manage::NewBot =
        serde_json::from_value(parse_json(&body)?).map_err(|_| bad("expected {id, name?, sendDirs?}"))?;
    if bot.send_dirs.is_some() && !session(&core, &headers) {
        return Err(ApiError(StatusCode::FORBIDDEN, "sendDirs is set on the relay's computer".into()));
    }
    let _one = core.edit_lock.lock().await;
    if core.restart_requested() || core.stopping() {
        return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
    }
    crate::manage::add_bot(&core.config, &bot).map_err(not_edited)?;
    core.audit.write("bot-added", json!({"bot": bot.id.trim()}));
    applied(&core)
}

/// Takes a bot out of a relay with several: its section, its data and the messages that wait.
/// The connections stay, with nobody who answers there. `folder` names a data folder the relay
/// did not make, which is left.
async fn remove_bot(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let _one = core.edit_lock.lock().await;
    if core.restart_requested() || core.stopping() {
        return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
    }
    if core.central() && core.bots.get(&id).is_none() {
        return Err(ApiError(StatusCode::NOT_FOUND, "this relay does not have that bot".into()));
    }
    let folder = core.drop_bot(&id).await.map_err(not_edited)?;
    core.audit.write("bot-removed", json!({"bot": id}));
    let mut out = json!({"ok": true, "restarting": false});
    if let Some(folder) = folder.filter(|_| session(&core, &headers)) {
        out["folder"] = json!(folder);
    }
    Ok(Json(out))
}

/// The owner's program on this computer: a move reads and moves files here.
fn mover(core: &Core, headers: &HeaderMap) -> Result<(), ApiError> {
    if session(core, headers) { Ok(()) } else { Err(forbidden()) }
}

/// Runs to its end also when the caller stops waiting: half a move helps nobody.
async fn to_the_end<F>(core: &Arc<Core>, work: F) -> Result<Json<Value>, ApiError>
where
    F: Future<Output = Result<Value, crate::manage::EditError>> + Send + 'static,
{
    let hub = core.clone();
    let run = async move {
        let _one = hub.edit_lock.lock().await;
        if hub.restart_requested() || hub.stopping() {
            return Err(ApiError(StatusCode::CONFLICT, "the relay is restarting; try again".into()));
        }
        hub.reviews.forget();
        work.await.map(Json).map_err(not_edited)
    };
    let failed = |_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "the move ended unexpectedly".into());
    tokio::spawn(run).await.map_err(failed)?
}

/// Takes in the relay of one bot, which has to be stopped, or only checks whether that works.
async fn move_here(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    mover(&core, &headers)?;
    let ask: crate::moves::Ask = serde_json::from_value(parse_json(&body)?)
        .map_err(|_| bad("expected {config, bot?: {id, name?, sendDirs?}, check?}"))?;
    let hub = core.clone();
    to_the_end(&core, async move { crate::moves::bring(&hub, &ask).await }).await
}

/// Undoes a move: the bot goes back to its own relay.
async fn move_back(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    mover(&core, &headers)?;
    let hub = core.clone();
    to_the_end(&core, async move { crate::moves::undo(&hub, &id).await }).await
}

async fn close_old_address(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    mover(&core, &headers)?;
    let hub = core.clone();
    to_the_end(&core, async move { crate::moves::drop_door(&hub, &id) }).await
}

fn not_edited(e: crate::manage::EditError) -> ApiError {
    match e {
        crate::manage::EditError::Invalid(m) => bad(m),
        crate::manage::EditError::Conflict(m) => ApiError(StatusCode::CONFLICT, m),
    }
}

fn settings_edit(
    core: &Core,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<crate::manage::SettingsEdit, ApiError> {
    let edit: crate::manage::SettingsEdit = serde_json::from_value(parse_json(body)?).map_err(|e| {
        let e = e.to_string();
        match e.strip_prefix("unknown field ") {
            Some(rest) => bad(format!("unknown field {}", rest.split(',').next().unwrap_or(""))),
            None => bad("expected {echo?, quietMs?, orcaBotId?, botName?, webhookUrl?, webhookToken?, webhookSigningKey?, clearOrcaHook?, transcription?}"),
        }
    })?;
    if edit.transcription.as_ref().is_some_and(crate::manage::TranscriptionEdit::changes_paths)
        && !session(core, headers)
    {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "Transcription paths can only be changed on the relay host.".into(),
        ));
    }
    Ok(edit)
}

async fn pairing(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Admin)?;
    let handle =
        core.by_id(&id).ok_or_else(|| ApiError(StatusCode::NOT_FOUND, format!("unknown connector {id}")))?;
    let s = handle.snapshot();
    // A QR code also comes drawn, as SVG path data of its dark modules, so a client needs no QR
    // library to show it.
    let qr = s.pairing.as_ref().filter(|p| p.kind == "qr").and_then(|p| qr_path(&p.value));
    let mut body = json!({"ok": true, "state": s.status.state, "pairing": s.pairing});
    if let Some((size, path)) = qr {
        body["qr"] = json!({"size": size, "path": path});
    }
    Ok(Json(body))
}

/// An invite as the API lists it: never its code.
fn invite_view(i: &crate::requests::Invite) -> Value {
    json!({
        "id": &i.hash[..12],
        "hint": i.hint,
        "created": relay_core::time::iso_ms(i.created),
        "expires": relay_core::time::iso_ms(i.expires),
    })
}

/// A one-time invite for a connector. The code is in this answer only (kept as its hash), with
/// the link that carries it when the connector named its account: `t.me/<bot>?start=<code>` on
/// Telegram, or a prefilled WhatsApp message via `wa.me`.
async fn new_invite(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let handle =
        core.by_id(&id).ok_or_else(|| ApiError(StatusCode::NOT_FOUND, format!("unknown connector {id}")))?;
    let hours = if body.is_empty() { None } else { parse_json(&body)?.get("hours").and_then(Value::as_u64) };
    let ttl =
        hours.map(|h| h.clamp(1, 24 * 30) as i64 * 3600 * 1000).unwrap_or(crate::requests::INVITE_TTL_MS);
    let code = crate::requests::new_code()
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let now = relay_core::time::now_ms();
    let invite = crate::requests::Invite {
        hash: crate::requests::hash(&code),
        hint: code[code.len() - 4..].to_string(),
        created: now,
        expires: now + ttl,
        redeeming: None,
    };
    let _edit = core.edit_lock.lock().await;
    {
        let mut list =
            handle.invites.lock().map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "busy".into()))?;
        list.retain(|i| i.expires > now);
        if list.len() >= crate::requests::MAX_INVITES {
            return Err(ApiError(StatusCode::CONFLICT, "too many open invites: revoke one first".into()));
        }
        list.push(invite.clone());
    }
    core.save_invites(&handle);
    core.audit.write("relay-invite-made", json!({"connector": id}));
    let state = handle.snapshot();
    // By platform: a connector of the owner's own may serve WhatsApp under another channel.
    let platform = state.info.as_ref().map_or(handle.config.platform(), |i| i.platform.as_str());
    let link = match (platform, state.account()) {
        ("telegram", Some(a)) => Some(format!("https://t.me/{}?start={code}", a.trim_start_matches('@'))),
        ("whatsapp", Some(a)) if !a.is_empty() && a.bytes().all(|b| b.is_ascii_digit()) => {
            reqwest::Url::parse(&format!("https://wa.me/{a}")).ok().map(|mut url| {
                url.query_pairs_mut()
                    .append_pair("text", &format!("{}{code}", crate::requests::WHATSAPP_INVITE_PREFIX));
                url.into()
            })
        }
        _ => None,
    };
    let mut out = json!({"ok": true, "code": code, "invite": invite_view(&invite), "link": link});
    if let Some((size, path)) = link.as_deref().and_then(qr_path) {
        out["qr"] = json!({"size": size, "path": path});
    }
    Ok(Json(out))
}

async fn drop_invite(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath((id, invite)): UrlPath<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let _edit = core.edit_lock.lock().await;
    let handle =
        core.by_id(&id).ok_or_else(|| ApiError(StatusCode::NOT_FOUND, format!("unknown connector {id}")))?;
    let removed = handle
        .invites
        .lock()
        .map(|mut l| {
            let before = l.len();
            l.retain(|i| !i.hash.starts_with(&invite) || invite.len() < 8);
            before != l.len()
        })
        .unwrap_or(false);
    if !removed {
        return Err(ApiError(StatusCode::NOT_FOUND, "no such invite".into()));
    }
    core.save_invites(&handle);
    Ok(Json(json!({"ok": true})))
}

/// Ignores a request (it stays, quiet), takes the ignore back, or forgets it:
/// `{ kind, id, ignored? , forget? }`.
async fn mark_request(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    let handle =
        core.by_id(&id).ok_or_else(|| ApiError(StatusCode::NOT_FOUND, format!("unknown connector {id}")))?;
    let body = parse_json(&body)?;
    let (Some(kind), Some(who)) =
        (body.get("kind").and_then(Value::as_str), body.get("id").and_then(Value::as_str))
    else {
        return Err(bad("expected {kind, id, ignored?, forget?}"));
    };
    let found = handle
        .requests
        .lock()
        .map(|mut l| {
            if body.get("forget").and_then(Value::as_bool) == Some(true) {
                let before = l.len();
                l.retain(|r| !(r.kind == kind && r.id == who));
                return before != l.len();
            }
            match l.iter_mut().find(|r| r.kind == kind && r.id == who) {
                Some(r) => {
                    r.ignored = body.get("ignored").and_then(Value::as_bool).unwrap_or(true);
                    true
                }
                None => false,
            }
        })
        .unwrap_or(false);
    if !found {
        return Err(ApiError(StatusCode::NOT_FOUND, "no such request".into()));
    }
    core.save_requests(&handle);
    core.publish(json!({"type": "request", "connector": id, "kind": kind}));
    Ok(Json(json!({"ok": true})))
}

/// How messages reach the bot now: `webhook`, `outbox` (they wait until a webhook is set) or
/// `none` (no webhook and no Orca bot: they are dropped).
fn delivery(bot: &Bot) -> Value {
    let mode = match (&bot.config.webhook.url, &bot.config.orca_bot_id) {
        (Some(_), _) => "webhook",
        (None, Some(_)) => "outbox",
        (None, None) => "none",
    };
    json!({"mode": mode, "outbox": bot.outbox.len()})
}

/// Batches waiting for the Orca plugin while the bot has no webhook (see `outbox.rs`).
async fn outbox(State(core): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    Ok(Json(json!({"ok": true, "items": addressed(&core, &headers)?.outbox.list()})))
}

/// The plugin delivered a batch: the relay is done with it. An unknown id is a `404` (already
/// done, or a relay that restarted and has not put it back yet).
async fn outbox_done(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    if !addressed(&core, &headers)?.outbox.done(&id) {
        return Err(ApiError(StatusCode::NOT_FOUND, format!("no batch {id} in the outbox")));
    }
    Ok(Json(json!({"ok": true})))
}

/// A test message through the path messages take now (webhook or outbox).
async fn test_message(State(core): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, ApiError> {
    guard(&core, &headers, Scope::Config)?;
    match addressed(&core, &headers)?.send_test().await {
        Ok(via) => Ok(Json(json!({"ok": true, "via": via}))),
        Err(e) => Err(ApiError(StatusCode::BAD_GATEWAY, e)),
    }
}

/// A QR code as SVG path data: one `M x y h n v1 h -n z` rectangle per run of dark modules in a
/// row, on a grid of `size` modules (no quiet zone).
pub fn qr_path(value: &str) -> Option<(usize, String)> {
    let code = qrcode::QrCode::new(value.as_bytes()).ok()?;
    let size = code.width();
    let mut path = String::new();
    for y in 0..size {
        let mut x = 0;
        while x < size {
            if code[(x, y)] != qrcode::Color::Dark {
                x += 1;
                continue;
            }
            let start = x;
            while x < size && code[(x, y)] == qrcode::Color::Dark {
                x += 1;
            }
            path.push_str(&format!("M{start} {y}h{}v1h-{}z", x - start, x - start));
        }
    }
    Some((size, path))
}

/// A received file, for bots on another machine (inbox only).
async fn file(
    State(core): State<AppState>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> Result<Response, ApiError> {
    let bot = caller(&core, &headers)?;
    let path = resolve(&bot.config.inbox_dir, &id)
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "not found".into()))?;
    let data =
        tokio::fs::read(&path).await.map_err(|_| ApiError(StatusCode::NOT_FOUND, "not found".into()))?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mime = relay_core::mime::mime_for(&name);
    Ok((
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", safe_name(&name))),
        ],
        data,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::qr_path;

    #[test]
    fn draws_a_qr_code_as_path_data() {
        let (size, path) = qr_path("2@abc,def,ghi").unwrap();
        // Version 1 is 21 modules wide; finder patterns start at the corners.
        assert_eq!(size, 21);
        assert!(path.starts_with("M0 0h7v1h-7z"), "{path}");
        assert!(path.split('z').filter(|s| !s.is_empty()).all(|r| r.starts_with('M') && r.contains('h')));
    }
}
