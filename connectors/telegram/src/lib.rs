//! Built-in Telegram connector: long polling (no public URL needed), private chats with allowed
//! users (and groups when `groups` is on), media downloaded on demand into the inbox,
//! inline-button questions, native polls, force reply, reactions, typing, edits, deletes,
//! stickers, locations and contacts.
//!
//! Settings (`[connector.settings]` or `RELAY_TELEGRAM_*`): `token`, `allowed` (user ids),
//! `apiUrl` (a self-hosted Bot API server, or tests), `groups` (`off`, `mentions`, `all`: group
//! messages are then forwarded with `group` and `mentioned`, and the relay applies the rest).

mod api;
mod classify;
mod format;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub use api::{FakeApi, RealApi, TgApi, TgError};
use async_trait::async_trait;
pub use classify::{BotIdentity, Reject, TgMessage, classify, classify_with, display_name};
use classify::{TgCallbackQuery, TgChat, TgChatMember, TgPollAnswer, TgUpdate, TgUser, extension_for};
pub use format::to_telegram_html;
use relay_connector::{
    Answer, AuditEvent, Button, Capabilities, Command, CommandResult, Connector, ConnectorContext,
    ConnectorError, ConnectorInfo, ConnectorState, Direction, Downloaded, ErrorKind, FileCaps, Group, Health,
    InitializeResult, PollCaps, PollSent, QuestionCaps, Simulated, Status, Stranger, TextCaps, TypingCaps,
};
use serde_json::{Value, json};
use tokio::task::JoinHandle;
use tracing::{info, warn};

pub const KIND: &str = "telegram";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const POLL_TIMEOUT_S: u64 = 50;
/// Telegram's typing indicator lasts about 5 s, so it is re-sent while a turn runs.
pub const TYPING_REFRESH: Duration = Duration::from_millis(4_500);
/// Typing stops by itself after this long, even if the caller never turns it off.
pub const TYPING_MAX: Duration = Duration::from_secs(120);
/// Telegram's limit is 4096 characters; leave room for HTML tags.
const MAX_CHUNK: usize = 3500;
/// Bot API upload limit.
const MAX_UPLOAD: u64 = 50 << 20;

pub fn capabilities() -> Capabilities {
    let mut c = Capabilities::default();
    c.text = Some(TextCaps::new(MAX_CHUNK, "whatsapp"));
    c.files = Some(FileCaps::new(MAX_UPLOAD, true, true));
    c.voice_in = Some(true);
    c.reply = Some(true);
    c.reactions = Some(true);
    c.typing = Some(TypingCaps::new("refresh"));
    c.edit = Some(Direction::new(true, true));
    // The Bot API does not report deletions in private chats.
    c.delete = Some(Direction::new(true, false));
    c.stickers = Some(Direction::new(true, true));
    c.location = Some(Direction::new(true, true));
    c.contacts = Some(Direction::new(true, true));
    let mut q = QuestionCaps::default();
    q.buttons = Some(true);
    q.polls = Some(PollCaps::new(10, true));
    q.force_reply = Some(true);
    c.questions = Some(q);
    c.groups = Some(true);
    c.strangers = Some(true);
    c.leave_groups = Some(true);
    c
}

/// Whether `settings.groups` asks for group messages.
fn groups_on(settings: &Value) -> bool {
    matches!(setting(settings, "groups"), Some("mentions" | "all"))
}

#[derive(Default)]
struct Inner {
    api: OnceLock<Arc<dyn TgApi>>,
    ctx: OnceLock<ConnectorContext>,
    allowed: OnceLock<Vec<String>>,
    /// Groups are on (`settings.groups`).
    groups: AtomicBool,
    /// The bot itself, from `getMe` (asked once groups are on).
    me: OnceLock<BotIdentity>,
    stopped: AtomicBool,
    connected: AtomicBool,
    typing: Mutex<HashMap<String, JoinHandle<()>>>,
    /// Unknown users told their id, so a stranger cannot make the bot spam replies.
    told: Mutex<HashSet<i64>>,
    /// Groups last reported to the relay as requests, and when.
    groups_told: Mutex<HashMap<i64, Instant>>,
    poller: Mutex<Option<JoinHandle<()>>>,
}

/// The Telegram connector. Use [`TelegramConnector::with_api`] to inject a transport in tests.
#[derive(Clone, Default)]
pub struct TelegramConnector {
    inner: Arc<Inner>,
    injected: Option<Arc<dyn TgApi>>,
}

impl TelegramConnector {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_api(api: Arc<dyn TgApi>) -> Self {
        Self { inner: Arc::default(), injected: Some(api) }
    }

    fn api(&self) -> Result<&Arc<dyn TgApi>, ConnectorError> {
        self.inner.api.get().ok_or_else(|| ConnectorError::not_connected("telegram is not started"))
    }

    fn ctx(&self) -> Result<&ConnectorContext, ConnectorError> {
        self.inner.ctx.get().ok_or_else(|| ConnectorError::not_connected("telegram is not started"))
    }

    fn allowed(&self) -> &[String] {
        self.inner.allowed.get().map_or(&[], Vec::as_slice)
    }
}

fn setting<'a>(settings: &'a Value, key: &str) -> Option<&'a str> {
    settings.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn allowed_from(settings: &Value) -> Vec<String> {
    let list: Vec<String> = match settings.get("allowed") {
        Some(Value::String(s)) => s.split(',').map(|v| v.trim().to_string()).collect(),
        Some(Value::Array(a)) => {
            a.iter().map(|v| v.as_str().map_or_else(|| v.to_string(), String::from)).collect()
        }
        _ => Vec::new(),
    };
    list.into_iter().filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit())).collect()
}

fn to_connector_error(e: TgError) -> ConnectorError {
    let lower = e.description.to_ascii_lowercase();
    let kind = match e.code {
        Some(429) => ErrorKind::RateLimited { retry_after_ms: e.retry_after.map(|s| s * 1000) },
        Some(413) => ErrorKind::TooLarge,
        Some(400) if lower.contains("not found") || lower.contains("message_id_invalid") => {
            ErrorKind::NotFound
        }
        _ => ErrorKind::Failed,
    };
    ConnectorError::new(kind, e.to_string())
}

fn message_id(id: &str) -> Result<i64, ConnectorError> {
    id.trim().parse().map_err(|_| ConnectorError::invalid(format!("invalid telegram message id {id}")))
}

fn reply_parameters(reply_to: Option<&str>) -> Option<Value> {
    let id: i64 = reply_to?.trim().parse().ok()?;
    Some(json!({"message_id": id, "allow_sending_without_reply": true}))
}

fn keyboard(buttons: &[Vec<Button>]) -> Value {
    let rows: Vec<Value> = buttons
        .iter()
        .map(|row| {
            Value::Array(row.iter().map(|b| json!({"text": b.text, "callback_data": b.data})).collect())
        })
        .collect();
    json!({ "inline_keyboard": rows })
}

fn sent_id(result: &Value) -> Option<String> {
    result.get("message_id").and_then(Value::as_i64).map(|id| id.to_string())
}

impl TelegramConnector {
    fn stop_typing(&self, chat: &str) {
        if let Ok(mut t) = self.inner.typing.lock()
            && let Some(handle) = t.remove(chat)
        {
            handle.abort();
        }
    }

    /// Sends text as HTML, or as plain text when Telegram cannot parse the markup.
    async fn send_text(
        &self,
        chat: &str,
        text: &str,
        reply_to: Option<&str>,
        markup: Option<Value>,
    ) -> Result<Value, TgError> {
        let api = self.api().map_err(|e| TgError {
            method: "sendMessage".into(),
            code: None,
            description: e.message,
            retry_after: None,
        })?;
        let mut params = json!({"chat_id": chat, "text": to_telegram_html(text), "parse_mode": "HTML", "link_preview_options": {"is_disabled": true}});
        if let Some(r) = reply_parameters(reply_to) {
            params["reply_parameters"] = r;
        }
        if let Some(m) = markup {
            params["reply_markup"] = m;
        }
        match api.call("sendMessage", params.clone()).await {
            Err(e) if e.code == Some(400) => {
                params["text"] = json!(text);
                params.as_object_mut().map(|p| p.remove("parse_mode"));
                api.call("sendMessage", params).await
            }
            other => other,
        }
    }

    /// Replaces a message's text (and keyboard); "not modified" counts as done.
    async fn edit_text(
        &self,
        chat: &str,
        id: i64,
        text: &str,
        buttons: Option<&[Vec<Button>]>,
    ) -> Result<(), TgError> {
        let api = self.api().map_err(|e| TgError {
            method: "editMessageText".into(),
            code: None,
            description: e.message,
            retry_after: None,
        })?;
        let mut params = json!({"chat_id": chat, "message_id": id, "text": to_telegram_html(text), "parse_mode": "HTML", "link_preview_options": {"is_disabled": true}});
        if let Some(b) = buttons {
            params["reply_markup"] = keyboard(b);
        }
        match api.call("editMessageText", params.clone()).await {
            Ok(_) => Ok(()),
            Err(e) if e.code == Some(400) && e.description.contains("not modified") => Ok(()),
            Err(e) if e.code == Some(400) => {
                params["text"] = json!(text);
                params.as_object_mut().map(|p| p.remove("parse_mode"));
                match api.call("editMessageText", params).await {
                    Err(e) if e.description.contains("not modified") => Ok(()),
                    other => other.map(|_| ()),
                }
            }
            Err(e) => Err(e),
        }
    }

    /// The bot's id and username, asked once; unknown until `getMe` answers.
    async fn me(&self) -> BotIdentity {
        if let Some(me) = self.inner.me.get() {
            return me.clone();
        }
        let Ok(api) = self.api() else { return BotIdentity::default() };
        match api.call("getMe", json!({})).await {
            Ok(v) => {
                let me = BotIdentity {
                    id: v.get("id").and_then(Value::as_i64).unwrap_or_default(),
                    username: v.get("username").and_then(Value::as_str).map(String::from),
                };
                let _ = self.inner.me.set(me.clone());
                me
            }
            Err(e) => {
                warn!("telegram: getMe failed, mentions in groups are not recognized yet: {e}");
                BotIdentity::default()
            }
        }
    }

    async fn handle_message(&self, msg: &TgMessage, edited: bool) -> Result<bool, ConnectorError> {
        let ctx = self.ctx()?;
        let me = if self.inner.groups.load(Ordering::SeqCst) && msg.chat.kind != "private" {
            Some(self.me().await)
        } else {
            None
        };
        match classify_with(msg, self.allowed(), edited, me.as_ref()) {
            Ok(inbound) => {
                ctx.events.inbound(inbound).await?;
                Ok(true)
            }
            Err(Reject::UnknownUser(id)) => {
                // The relay keeps them as a request, and lets them in with an invite code.
                let mut s = Stranger::new(msg.chat.id.to_string(), id.to_string());
                if let Some(user) = &msg.from {
                    s.sender_name = Some(display_name(user)).filter(|n| !n.is_empty());
                    s.username = user.username.clone();
                }
                let text = msg.text.as_deref().or(msg.caption.as_deref()).unwrap_or("");
                s.start =
                    text.strip_prefix("/start ").map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
                s.preview = (!text.is_empty() && s.start.is_none()).then(|| text.chars().take(200).collect());
                if let Ok(r) = ctx.events.stranger(s).await
                    && r.allowed
                {
                    if let Some(reply) = r.reply {
                        let _ = self.send_text(&msg.chat.id.to_string(), &reply, None, None).await;
                    }
                    return Ok(false);
                }
                let first = self.inner.told.lock().map(|mut t| t.insert(id)).unwrap_or(false);
                if first {
                    ctx.events.audit(AuditEvent::new("telegram-unknown-user")).await;
                    let _ = self
                        .send_text(
                            &msg.chat.id.to_string(),
                            &format!("This bot is private. Your Telegram user id is {id}."),
                            None,
                            None,
                        )
                        .await;
                }
                Ok(false)
            }
            Err(Reject::NotPrivate) if matches!(msg.chat.kind.as_str(), "group" | "supergroup") => {
                // Groups are off: the group is a request (once in a while, not per message).
                self.group_stranger(&msg.chat, msg.from.as_ref()).await;
                Ok(false)
            }
            Err(_) => Ok(false),
        }
    }

    /// Tells the relay about a group the bot is in but does not take part in, at most every
    /// ten minutes per group.
    async fn group_stranger(&self, chat: &TgChat, from: Option<&TgUser>) {
        let Ok(ctx) = self.ctx() else { return };
        let now = Instant::now();
        let due = self
            .inner
            .groups_told
            .lock()
            .map(|mut t| match t.get(&chat.id) {
                Some(at) if now.duration_since(*at) < Duration::from_secs(600) => false,
                _ => {
                    t.insert(chat.id, now);
                    true
                }
            })
            .unwrap_or(false);
        if !due {
            return;
        }
        let sender = from.map(|u| u.id.to_string()).unwrap_or_default();
        let mut s = Stranger::new(chat.id.to_string(), sender);
        s.group = Some(Group::named(chat.title.clone().filter(|t| !t.is_empty())));
        let _ = ctx.events.stranger(s).await;
    }

    /// The bot was added to a group: a request for the owner (when groups are on, allowed
    /// groups simply work).
    async fn joined(&self, m: &TgChatMember) {
        if matches!(m.new_chat_member.status.as_str(), "member" | "administrator")
            && matches!(m.chat.kind.as_str(), "group" | "supergroup")
        {
            if let Ok(mut t) = self.inner.groups_told.lock() {
                t.remove(&m.chat.id);
            }
            self.group_stranger(&m.chat, m.from.as_ref()).await;
        }
    }

    async fn handle_callback(&self, cb: TgCallbackQuery) -> Result<(), ConnectorError> {
        let ctx = self.ctx()?;
        let api = self.api()?.clone();
        let ack = |text: Option<String>| {
            let api = api.clone();
            let id = cb.id.clone();
            async move {
                let mut p = json!({"callback_query_id": id});
                if let Some(t) = text {
                    p["text"] = json!(t);
                }
                if let Err(e) = api.call("answerCallbackQuery", p).await {
                    warn!("answerCallbackQuery: {e}");
                }
            }
        };
        let Some(msg) = cb.message.as_ref().filter(|m| m.chat.kind == "private") else {
            ctx.events.audit(AuditEvent::new("telegram-callback-ignored")).await;
            ack(None).await;
            return Ok(());
        };
        let chat = msg.chat.id.to_string();
        let mut answer = Answer::default();
        answer.chat = Some(chat.clone());
        answer.sender = cb.from.id.to_string();
        answer.sender_name = Some(display_name(&cb.from)).filter(|n| !n.is_empty());
        answer.message_id = Some(msg.message_id.to_string());
        answer.data = cb.data.clone();
        let result = ctx.events.answer(answer).await?;
        ack(result.toast.clone()).await;
        if let Some(edit) = result.edit {
            let outcome = match &edit.text {
                Some(text) => self.edit_text(&chat, msg.message_id, text, Some(&edit.buttons)).await,
                None => api
                    .call(
                        "editMessageReplyMarkup",
                        json!({"chat_id": chat, "message_id": msg.message_id, "reply_markup": keyboard(&edit.buttons)}),
                    )
                    .await
                    .map(|_| ()),
            };
            if let Err(e) = outcome {
                warn!("could not edit the question: {e}");
            }
        }
        Ok(())
    }

    async fn handle_poll_answer(&self, vote: TgPollAnswer) -> Result<(), ConnectorError> {
        let ctx = self.ctx()?;
        let Some(user) = vote.user else { return Ok(()) };
        let mut answer = Answer::default();
        answer.sender = user.id.to_string();
        answer.sender_name = Some(display_name(&user)).filter(|n| !n.is_empty());
        answer.poll_id = Some(vote.poll_id.clone());
        answer.option_ids = Some(vote.option_ids);
        let result = ctx.events.answer(answer).await?;
        if result.close_poll
            && let Some((chat, id)) = ctx.state.get(&format!("poll:{}", vote.poll_id)).and_then(|v| {
                let (c, m) = v.split_once(':')?;
                Some((c.to_string(), m.parse::<i64>().ok()?))
            })
            && let Err(e) = self.api()?.call("stopPoll", json!({"chat_id": chat, "message_id": id})).await
        {
            warn!("stopPoll: {e}");
        }
        Ok(())
    }

    fn spawn_answer<F>(&self, work: F)
    where
        F: std::future::Future<Output = Result<(), ConnectorError>> + Send + 'static,
    {
        tokio::spawn(async move {
            if let Err(e) = work.await {
                warn!("telegram answer failed: {e}");
            }
        });
    }

    /// Long polling. A message is handed to the relay and stored there before the offset moves
    /// past it, so nothing is lost when either side stops.
    async fn poll_loop(self) {
        let Ok(ctx) = self.ctx().cloned() else { return };
        let Ok(api) = self.api().cloned() else { return };
        let mut backoff = Duration::from_secs(1);
        while !self.inner.stopped.load(Ordering::SeqCst) {
            let offset: i64 = ctx.state.get("offset").and_then(|o| o.parse().ok()).unwrap_or(0);
            let params = json!({
                "offset": offset,
                "timeout": POLL_TIMEOUT_S,
                "allowed_updates": ["message", "edited_message", "callback_query", "poll_answer", "my_chat_member"],
            });
            let result = api.call("getUpdates", params).await;
            let updates: Vec<TgUpdate> = match result.map(serde_json::from_value) {
                Ok(Ok(u)) => u,
                Ok(Err(e)) => {
                    warn!("telegram: unreadable updates: {e}");
                    Vec::new()
                }
                Err(e) => {
                    if self.inner.stopped.load(Ordering::SeqCst) {
                        return;
                    }
                    warn!("{e}");
                    if self.inner.connected.swap(false, Ordering::SeqCst) {
                        ctx.events
                            .status(Status::new(ConnectorState::Disconnected, Some(e.to_string())))
                            .await;
                    }
                    if e.code == Some(401) || e.code == Some(404) {
                        ctx.events
                            .status(Status::new(
                                ConnectorState::Error,
                                Some("the bot token was rejected".into()),
                            ))
                            .await;
                    }
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(60));
                    continue;
                }
            };
            if !self.inner.connected.swap(true, Ordering::SeqCst) {
                ctx.events.status(Status::new(ConnectorState::Connected, None)).await;
            }
            backoff = Duration::from_secs(1);
            for update in updates {
                if let Some(m) = &update.my_chat_member {
                    self.joined(m).await;
                }
                if let Some(msg) = update.message.as_ref().or(update.edited_message.as_ref()) {
                    match self.handle_message(msg, update.edited_message.is_some()).await {
                        Ok(_) => {}
                        Err(e) if e.kind == ErrorKind::Invalid => {
                            warn!("telegram message refused by the relay: {e}")
                        }
                        Err(e) => {
                            // Not stored: keep the offset so the update comes again.
                            warn!("could not hand a telegram message to the relay: {e}");
                            tokio::time::sleep(Duration::from_secs(5)).await;
                            break;
                        }
                    }
                }
                ctx.state.set("offset", &(update.update_id + 1).to_string());
                if let Some(cb) = update.callback_query {
                    let me = self.clone();
                    self.spawn_answer(async move { me.handle_callback(cb).await });
                }
                if let Some(vote) = update.poll_answer {
                    let me = self.clone();
                    self.spawn_answer(async move { me.handle_poll_answer(vote).await });
                }
            }
        }
    }

    async fn download(&self, cmd: &relay_connector::MediaDownload) -> Result<CommandResult, ConnectorError> {
        let api = self.api()?;
        let ctx = self.ctx()?;
        let file =
            api.call("getFile", json!({"file_id": cmd.reference})).await.map_err(to_connector_error)?;
        if file.get("file_size").and_then(Value::as_u64).is_some_and(|s| s > classify::MAX_DOWNLOAD_BYTES) {
            return Err(ConnectorError::too_large("file is too large (Telegram bots get up to 20 MB)"));
        }
        let file_path = file
            .get("file_path")
            .and_then(Value::as_str)
            .ok_or_else(|| ConnectorError::failed("telegram getFile: no file path"))?
            .to_string();
        let data = api.download(&file_path).await.map_err(to_connector_error)?;
        let dir = PathBuf::from(&ctx.params.inbox_dir);
        tokio::fs::create_dir_all(&dir).await.map_err(|e| ConnectorError::failed(e.to_string()))?;
        let name = format!(
            "tg-{}{}",
            cmd.message_id.chars().filter(char::is_ascii_alphanumeric).collect::<String>(),
            extension_for(&cmd.mime, cmd.file_name.as_deref(), Some(&file_path))
        );
        let path = dir.join(name);
        write_private(&path, &data).await.map_err(|e| ConnectorError::failed(e.to_string()))?;
        let mut d = Downloaded::default();
        d.path = path.to_string_lossy().into_owned();
        Ok(CommandResult::Downloaded(d))
    }

    async fn simulate(&self, fixture: &str) -> Result<CommandResult, ConnectorError> {
        let ctx = self.ctx()?;
        if !ctx.params.conformance {
            return Err(ConnectorError::unsupported("test.simulateInbound outside conformance mode"));
        }
        let owner: i64 = self.allowed().first().and_then(|a| a.parse().ok()).unwrap_or(100_001);
        let base = |id: i64, extra: Value| {
            let mut m = json!({
                "message_id": id, "date": 1_765_190_400,
                "chat": {"id": owner, "type": "private"},
                "from": {"id": owner, "first_name": "Fixture", "last_name": "Owner"},
            });
            m.as_object_mut().expect("object").extend(extra.as_object().cloned().unwrap_or_default());
            serde_json::from_value::<TgMessage>(m).map_err(|e| ConnectorError::failed(e.to_string()))
        };
        let emitted = match fixture {
            "text" => {
                self.handle_message(&base(1, json!({"text": "hello from the fixture"}))?, false).await?
            }
            "quote" => {
                let m = base(
                    2,
                    json!({"text": "replying", "reply_to_message": {"message_id": 1, "from": {"id": 9, "is_bot": true, "first_name": "Bot"}, "text": "the bot's earlier message"}}),
                )?;
                self.handle_message(&m, false).await?
            }
            "voice" => {
                self.handle_message(
                    &base(3, json!({"voice": {"file_id": "fixture-voice", "duration": 3, "file_size": 23}}))?,
                    false,
                )
                .await?
            }
            "photo" => {
                let m = base(
                    4,
                    json!({"caption": "a photo", "photo": [{"file_id": "fixture-photo", "width": 10, "height": 10, "file_size": 23}]}),
                )?;
                self.handle_message(&m, false).await?
            }
            "document" => {
                let m = base(
                    5,
                    json!({"document": {"file_id": "fixture-doc", "file_name": "report.pdf", "mime_type": "application/pdf", "file_size": 23}}),
                )?;
                self.handle_message(&m, false).await?
            }
            "unsupported" => {
                self.handle_message(&base(6, json!({"video": {"file_id": "fixture-video"}}))?, false).await?
            }
            "notAllowed" => {
                let mut m = base(7, json!({"text": "let me in"}))?;
                if let Some(f) = m.from.as_mut() {
                    f.id = 999_999;
                }
                m.chat.id = 999_999;
                self.handle_message(&m, false).await?
            }
            "group" => {
                let mut m = base(8, json!({"text": "group chatter"}))?;
                m.chat.kind = "group".into();
                self.handle_message(&m, false).await?
            }
            "sticker" => {
                self.handle_message(
                    &base(9, json!({"sticker": {"file_id": "fixture-sticker", "emoji": "👍"}}))?,
                    false,
                )
                .await?
            }
            "location" => {
                self.handle_message(
                    &base(10, json!({"location": {"latitude": 52.52, "longitude": 13.405}}))?,
                    false,
                )
                .await?
            }
            "contact" => {
                self.handle_message(
                    &base(11, json!({"contact": {"phone_number": "+15550001111", "first_name": "Sam"}}))?,
                    false,
                )
                .await?
            }
            "edit" => {
                let m = base(1, json!({"text": "edited text", "edit_date": 1_765_190_500}))?;
                self.handle_message(&m, true).await?
            }
            "delete" => {
                return Err(ConnectorError::unsupported(
                    "delete events on telegram (the Bot API does not report them)",
                ));
            }
            "buttonTap" => {
                let cb: TgCallbackQuery = serde_json::from_value(json!({
                    "id": "fixture-callback", "data": "a:0:0",
                    "from": {"id": owner, "first_name": "Fixture"},
                    "message": {"message_id": 1, "date": 1_765_190_400, "chat": {"id": owner, "type": "private"}},
                }))
                .map_err(|e| ConnectorError::failed(e.to_string()))?;
                self.handle_callback(cb).await?;
                true
            }
            "pollVote" => {
                let vote: TgPollAnswer = serde_json::from_value(json!({
                    "poll_id": "fixture-poll", "option_ids": [0], "user": {"id": owner, "first_name": "Fixture"},
                }))
                .map_err(|e| ConnectorError::failed(e.to_string()))?;
                self.handle_poll_answer(vote).await?;
                true
            }
            other => return Err(ConnectorError::invalid(format!("unknown fixture {other}"))),
        };
        let mut s = Simulated::default();
        s.emitted = u32::from(emitted);
        Ok(CommandResult::Simulated(s))
    }
}

async fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    tokio::fs::write(path, data).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
    }
    Ok(())
}

fn check_file(path: &str) -> Result<PathBuf, ConnectorError> {
    let p = PathBuf::from(path);
    match std::fs::metadata(&p) {
        Ok(m) if m.is_file() && m.len() > MAX_UPLOAD => {
            Err(ConnectorError::too_large("telegram bots send files up to 50 MB"))
        }
        Ok(m) if m.is_file() => Ok(p),
        _ => Err(ConnectorError::not_found(format!("file not found: {path}"))),
    }
}

#[async_trait]
impl Connector for TelegramConnector {
    fn kind(&self) -> &str {
        KIND
    }

    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError> {
        let settings = &ctx.params.settings;
        let allowed = allowed_from(settings);
        let api: Arc<dyn TgApi> = if let Some(api) = &self.injected {
            api.clone()
        } else if ctx.params.conformance {
            Arc::new(FakeApi::default())
        } else {
            let token = setting(settings, "token")
                .ok_or_else(|| ConnectorError::invalid("telegram: settings.token is required"))?;
            let url = setting(settings, "apiUrl").unwrap_or("https://api.telegram.org");
            Arc::new(RealApi::new(url, token).map_err(ConnectorError::failed)?)
        };
        if allowed.is_empty() {
            warn!("telegram: no allowed users: message the bot once, it replies with your user id.");
        }
        let _ = self.inner.api.set(api);
        let _ = self.inner.allowed.set(allowed);
        self.inner.groups.store(groups_on(settings), Ordering::SeqCst);
        let conformance = ctx.params.conformance;
        let _ = self.inner.ctx.set(ctx.clone());
        if conformance {
            self.inner.connected.store(true, Ordering::SeqCst);
            ctx.events.status(Status::new(ConnectorState::Connected, Some("conformance mode".into()))).await;
        } else {
            let me = self.clone();
            let handle = tokio::spawn(me.poll_loop());
            if let Ok(mut p) = self.inner.poller.lock() {
                *p = Some(handle);
            }
            info!("telegram: polling for updates");
        }
        let mut info = ConnectorInfo::new(KIND, "telegram", VERSION);
        if !conformance {
            info.account = self.me().await.username.filter(|u| !u.is_empty()).map(|u| format!("@{u}"));
        }
        Ok(InitializeResult::new(info, capabilities()))
    }

    async fn private_chat_profile(&self, id: &str) -> Option<(Option<String>, Option<String>)> {
        let chat_id = id.parse::<i64>().ok().filter(|id| *id > 0)?;
        if self.ctx().ok()?.params.conformance {
            return None;
        }
        let response = self.api().ok()?.call("getChat", json!({"chat_id": chat_id})).await.ok()?;
        if response.get("type")?.as_str()? != "private" {
            return None;
        }
        let user: classify::TgUser = serde_json::from_value(response).ok()?;
        if user.id != chat_id {
            return None;
        }
        let name = display_name(&user);
        Some(((!name.is_empty()).then_some(name), user.username))
    }

    async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        let api = self.api()?.clone();
        match command {
            Command::SendText(c) => {
                self.stop_typing(&c.chat);
                let markup = match (&c.buttons, &c.force_reply) {
                    (Some(b), _) => Some(keyboard(b)),
                    (None, Some(f)) => {
                        let mut m = json!({"force_reply": true});
                        if let Some(p) = &f.placeholder {
                            m["input_field_placeholder"] = json!(p);
                        }
                        Some(m)
                    }
                    _ => None,
                };
                let sent = self
                    .send_text(&c.chat, &c.text, c.reply_to.as_deref(), markup)
                    .await
                    .map_err(to_connector_error)?;
                Ok(CommandResult::sent(sent_id(&sent)))
            }
            Command::SendFile(c) => {
                self.stop_typing(&c.chat);
                let path = check_file(&c.path)?;
                let (method, field) =
                    if c.as_photo { ("sendPhoto", "photo") } else { ("sendDocument", "document") };
                let mut params = json!({"chat_id": c.chat});
                if let Some(caption) = c.caption.filter(|s| !s.is_empty()) {
                    params["caption"] = json!(caption);
                }
                if let Some(r) = reply_parameters(c.reply_to.as_deref()) {
                    params["reply_parameters"] = r;
                }
                let sent = api.upload(method, field, params, path).await.map_err(to_connector_error)?;
                Ok(CommandResult::sent(sent_id(&sent)))
            }
            Command::SendPoll(c) => {
                self.stop_typing(&c.chat);
                let mut params = json!({
                    "chat_id": c.chat,
                    "question": c.question,
                    "options": c.options.iter().map(|o| json!({"text": o})).collect::<Vec<_>>(),
                    "is_anonymous": false,
                    "allows_multiple_answers": c.multi,
                });
                if let Some(r) = reply_parameters(c.reply_to.as_deref()) {
                    params["reply_parameters"] = r;
                }
                let sent = api.call("sendPoll", params).await.map_err(to_connector_error)?;
                let id = sent_id(&sent)
                    .ok_or_else(|| ConnectorError::failed("telegram sendPoll: no message id"))?;
                let poll_id = sent
                    .pointer("/poll/id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ConnectorError::failed("telegram sendPoll: no poll id"))?
                    .to_string();
                self.ctx()?.state.set(&format!("poll:{poll_id}"), &format!("{}:{id}", c.chat));
                Ok(CommandResult::Poll(PollSent::new(id, poll_id)))
            }
            Command::SendSticker(c) => {
                self.stop_typing(&c.chat);
                let mut params = json!({"chat_id": c.chat});
                if let Some(r) = reply_parameters(c.reply_to.as_deref()) {
                    params["reply_parameters"] = r;
                }
                let sent = match (c.file_id, c.path) {
                    (Some(id), _) => {
                        params["sticker"] = json!(id);
                        api.call("sendSticker", params).await
                    }
                    (None, Some(path)) => {
                        api.upload("sendSticker", "sticker", params, check_file(&path)?).await
                    }
                    (None, None) => return Err(ConnectorError::invalid("sticker needs a path or a fileId")),
                }
                .map_err(to_connector_error)?;
                Ok(CommandResult::sent(sent_id(&sent)))
            }
            Command::SendLocation(c) => {
                self.stop_typing(&c.chat);
                let mut params = json!({"chat_id": c.chat, "latitude": c.latitude, "longitude": c.longitude});
                if let Some(r) = reply_parameters(c.reply_to.as_deref()) {
                    params["reply_parameters"] = r;
                }
                let method = match (&c.name, &c.address) {
                    (Some(title), Some(address)) => {
                        params["title"] = json!(title);
                        params["address"] = json!(address);
                        "sendVenue"
                    }
                    _ => "sendLocation",
                };
                let sent = api.call(method, params).await.map_err(to_connector_error)?;
                Ok(CommandResult::sent(sent_id(&sent)))
            }
            Command::SendContact(c) => {
                self.stop_typing(&c.chat);
                let mut params = json!({"chat_id": c.chat, "phone_number": c.phone, "first_name": c.name});
                if let Some(v) = c.vcard {
                    params["vcard"] = json!(v);
                }
                if let Some(r) = reply_parameters(c.reply_to.as_deref()) {
                    params["reply_parameters"] = r;
                }
                let sent = api.call("sendContact", params).await.map_err(to_connector_error)?;
                Ok(CommandResult::sent(sent_id(&sent)))
            }
            Command::Edit(c) => {
                let id = message_id(&c.message_id)?;
                self.edit_text(&c.chat, id, &c.text, c.buttons.as_deref())
                    .await
                    .map_err(to_connector_error)?;
                Ok(CommandResult::Empty)
            }
            Command::Delete(c) => {
                let id = message_id(&c.message_id)?;
                api.call("deleteMessage", json!({"chat_id": c.chat, "message_id": id}))
                    .await
                    .map_err(to_connector_error)?;
                Ok(CommandResult::Empty)
            }
            Command::React(c) => {
                self.stop_typing(&c.chat);
                let id = message_id(&c.message_id)?;
                let reaction =
                    if c.emoji.is_empty() { json!([]) } else { json!([{"type": "emoji", "emoji": c.emoji}]) };
                api.call(
                    "setMessageReaction",
                    json!({"chat_id": c.chat, "message_id": id, "reaction": reaction}),
                )
                .await
                .map_err(to_connector_error)?;
                Ok(CommandResult::Empty)
            }
            Command::Typing(c) => {
                self.stop_typing(&c.chat);
                if c.on {
                    let chat = c.chat.clone();
                    let handle = tokio::spawn(async move {
                        let until = Instant::now() + TYPING_MAX;
                        while Instant::now() < until {
                            let _ = api
                                .call("sendChatAction", json!({"chat_id": chat, "action": "typing"}))
                                .await;
                            tokio::time::sleep(TYPING_REFRESH).await;
                        }
                    });
                    if let Ok(mut t) = self.inner.typing.lock() {
                        t.insert(c.chat, handle);
                    }
                }
                Ok(CommandResult::Empty)
            }
            Command::MediaDownload(c) => self.download(&c).await,
            Command::LeaveGroup(c) => {
                let chat: i64 = c.chat.parse().map_err(|_| ConnectorError::invalid("chat: a group id"))?;
                self.api()?
                    .call("leaveChat", json!({"chat_id": chat}))
                    .await
                    .map_err(|e| ConnectorError::failed(e.to_string()))?;
                Ok(CommandResult::Empty)
            }
            Command::Health => {
                let mut h = Health::new(self.inner.connected.load(Ordering::SeqCst), true);
                h.detail = None;
                Ok(CommandResult::Health(h))
            }
            Command::SimulateInbound(s) => self.simulate(&s.fixture).await,
            other => Err(ConnectorError::unsupported(format!("{} on telegram", other.method()))),
        }
    }

    async fn shutdown(&self) -> Result<(), ConnectorError> {
        self.inner.stopped.store(true, Ordering::SeqCst);
        if let Some(handle) = self.inner.poller.lock().ok().and_then(|mut p| p.take()) {
            handle.abort();
        }
        if let Ok(mut t) = self.inner.typing.lock() {
            for (_, h) in t.drain() {
                h.abort();
            }
        }
        Ok(())
    }
}

/// Converts a raw Telegram message stored by the TypeScript relay (`telegram_pending`).
pub fn legacy_pending(json: &str, allowed: &[String]) -> Option<relay_connector::Inbound> {
    let msg: TgMessage = serde_json::from_str(json).ok()?;
    classify(&msg, allowed, false).ok()
}
