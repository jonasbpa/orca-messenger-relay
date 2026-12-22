//! Built-in WhatsApp connector on [whatsapp-rust]: a secondary number linked as a device, in
//! process (no Go or Node needed). **Experimental on Windows and macOS** until verified there;
//! the whatsmeow connector is the supported fallback.
//!
//! Settings: `allowed` (phone numbers), `db` (session file, default `<stateDir>/whatsapp-rust.db`),
//! `pairPhone` (pair with a code instead of a QR code), `groups` (`off`, `mentions` or `all`) and
//! `allowedGroups`: with groups on, every group message goes to the relay with `group` and
//! `mentioned`, and the relay decides (as with the whatsmeow connector); media of a group message
//! is downloaded only when the relay can forward it.
//!
//! [whatsapp-rust]: https://github.com/oxidezap/whatsapp-rust

mod authors;
mod mapping;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use async_trait::async_trait;
pub use mapping::{Drop, Mapped, MediaPart, Origin, map};
use mapping::{MAX_FILE_BYTES, base, build_vcard, extension_for, safe_name};
use relay_connector::{
    AuditEvent, Capabilities, Command, CommandResult, Connector, ConnectorContext, ConnectorError,
    ConnectorInfo, ConnectorState, Direction, ErrorKind, FileCaps, Health, InitializeResult, Pairing,
    Simulated, Status, TextCaps, TypingCaps,
};
use serde_json::Value;
use tracing::{info, warn};
use whatsapp_rust::prelude::{Bot, BotHandle, Client, SqliteStore};
use whatsapp_rust::protobuf::MessageField;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Jid, MessageId, MessageRef, SendRequest};

pub const KIND: &str = "whatsapp-rust";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const FIXTURE_BOT: &str = "15550000002";

pub fn capabilities() -> Capabilities {
    let mut c = Capabilities::default();
    c.text = Some(TextCaps::new(3500, "whatsapp"));
    c.files = Some(FileCaps::new(MAX_FILE_BYTES, true, true));
    c.voice_in = Some(true);
    c.reply = Some(true);
    c.reactions = Some(true);
    c.typing = Some(TypingCaps::new("oneshot"));
    c.edit = Some(Direction::new(true, true));
    c.delete = Some(Direction::new(true, true));
    c.stickers = Some(Direction::new(true, true));
    c.location = Some(Direction::new(true, true));
    c.contacts = Some(Direction::new(true, true));
    c.pairing = Some(vec!["qr".into(), "code".into()]);
    c.read_receipts = Some(true);
    c.groups = Some(true);
    c.strangers = Some(true);
    c.leave_groups = Some(true);
    c
}

/// The group settings the relay passed.
#[derive(Debug, Default)]
struct GroupSettings {
    /// `mentions` or `all`.
    on: bool,
    every: bool,
    anyone: bool,
    allowed: HashSet<String>,
}

fn group_settings(settings: &Value) -> GroupSettings {
    let mode = settings.get("groups").and_then(Value::as_str).unwrap_or("off");
    let allowed = match settings.get("allowedGroups") {
        Some(Value::Array(a)) => {
            a.iter().filter_map(Value::as_str).map(str::trim).map(String::from).collect()
        }
        Some(Value::String(s)) => {
            s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
        }
        _ => HashSet::new(),
    };
    GroupSettings {
        on: matches!(mode, "mentions" | "all"),
        every: mode == "all",
        anyone: settings.get("groupSenders").and_then(Value::as_str) == Some("anyone"),
        allowed,
    }
}

#[derive(Default)]
struct Inner {
    ctx: OnceLock<ConnectorContext>,
    allowed: OnceLock<Vec<String>>,
    client: OnceLock<Arc<Client>>,
    handle: Mutex<Option<BotHandle>>,
    connected: AtomicBool,
    fake: AtomicBool,
    next_fake: AtomicU64,
    groups: OnceLock<GroupSettings>,
    /// Group subjects by chat, looked up once per group.
    group_names: Mutex<HashMap<String, Option<String>>>,
    /// Groups last told to the relay as requests, and when.
    groups_told: Mutex<HashMap<String, std::time::Instant>>,
    authors: authors::Authors,
}

/// The connector. One instance per configured WhatsApp account.
#[derive(Clone, Default)]
pub struct WhatsAppConnector {
    inner: Arc<Inner>,
}

impl WhatsAppConnector {
    pub fn new() -> Self {
        Self::default()
    }

    fn ctx(&self) -> Result<&ConnectorContext, ConnectorError> {
        self.inner.ctx.get().ok_or_else(|| ConnectorError::not_connected("whatsapp-rust is not started"))
    }

    fn client(&self) -> Result<&Arc<Client>, ConnectorError> {
        if !self.inner.connected.load(Ordering::SeqCst) {
            return Err(ConnectorError::not_connected("not connected to WhatsApp"));
        }
        self.inner.client.get().ok_or_else(|| ConnectorError::not_connected("not connected to WhatsApp"))
    }

    fn allowed(&self) -> &[String] {
        self.inner.allowed.get().map_or(&[], Vec::as_slice)
    }

    fn own_users(&self) -> Vec<String> {
        if self.inner.fake.load(Ordering::SeqCst) {
            return vec![FIXTURE_BOT.into()];
        }
        let Some(client) = self.inner.client.get() else { return Vec::new() };
        [client.pn(), client.lid()].into_iter().flatten().map(|j| j.user.to_string()).collect()
    }

    /// Maps, downloads and hands one message to the relay. Returns whether it was handed over.
    async fn forward(&self, raw: &wa::Message, origin: &Origin) -> Result<bool, ConnectorError> {
        let ctx = self.ctx()?;
        let groups = self.inner.groups.get();
        let mapped = match map(raw, origin, self.allowed(), &self.own_users(), groups.is_some_and(|g| g.on)) {
            Ok(m) => m,
            Err(Drop::NotAllowed) => {
                warn!("whatsapp-rust: ignored a message from a number that is not allowed");
                ctx.events.audit(AuditEvent::new("whatsapp-not-allowed")).await;
                // A request for the owner; an invite code as the message lets the sender in.
                if !origin.phone.is_empty() {
                    let mut s = relay_connector::Stranger::new(origin.chat.clone(), origin.phone.clone());
                    s.sender_name = (!origin.push_name.is_empty()).then(|| origin.push_name.clone());
                    let text = mapping::text_of(base(raw)).0;
                    s.preview = (!text.is_empty()).then(|| text.chars().take(200).collect());
                    if let Ok(r) = ctx.events.stranger(s).await
                        && r.allowed
                        && let Some(reply) = r.reply
                    {
                        let _ = self.send(&origin.chat, text_message(&reply, MessageField::none())).await;
                    }
                }
                return Ok(false);
            }
            Err(Drop::Group) => {
                // Groups are off: the group is a request, once in a while.
                if self.group_due(&origin.chat) {
                    let mut s = relay_connector::Stranger::new(origin.chat.clone(), origin.phone.clone());
                    s.group = Some(relay_connector::Group::named(self.group_name(&origin.chat).await));
                    let _ = ctx.events.stranger(s).await;
                }
                return Ok(false);
            }
            Err(_) => return Ok(false),
        };
        let mut message = mapped.message;
        let in_group = message.group.is_some();
        if in_group {
            // An admin may delete what someone else wrote.
            if !message.deleted {
                self.inner.authors.remember(&message.chat, &message.id, &origin.sender_jid, false);
            }
            message.group = Some(relay_connector::Group::named(self.group_name(&message.chat).await));
        }
        // In a group, media is downloaded only for messages the relay can forward.
        let wanted = !in_group
            || groups.is_some_and(|g| {
                g.on && g.allowed.contains(&message.chat)
                    && (g.anyone || self.allowed().contains(&message.sender))
                    && (g.every || message.mentioned)
            });
        if let (true, Some(part), Some(media)) = (wanted, mapped.download, message.media.as_mut()) {
            match self.download(base(raw), part).await {
                Ok(data) if data.len() as u64 > mapping::MAX_INBOUND_BYTES => {
                    media.error = Some("file is too large".into())
                }
                Ok(data) => {
                    let dir = PathBuf::from(&ctx.params.inbox_dir);
                    let path = dir.join(format!(
                        "{}{}",
                        safe_name(&message.id),
                        extension_for(&media.mime, media.file_name.as_deref())
                    ));
                    match write_private(&dir, &path, &data).await {
                        Ok(()) => {
                            media.path = Some(path.to_string_lossy().into_owned());
                            media.size.get_or_insert(data.len() as u64);
                        }
                        Err(_) => media.error = Some("could not store the file".into()),
                    }
                }
                Err(e) => {
                    warn!("whatsapp-rust: media download failed: {e}");
                    media.error = Some("download failed".into());
                }
            }
        }
        let id = message.id.clone();
        let chat = message.chat.clone();
        match ctx.events.inbound(message).await {
            Ok(_) => {
                if let (Some(client), Ok(jid)) = (self.inner.client.get(), chat.parse::<Jid>()) {
                    let _ = client.mark_as_read(&jid, None, &[id.as_str()]).await;
                }
                Ok(true)
            }
            // Group chatter the relay does not forward is no failure: nothing to tell the group.
            Err(e) if in_group => Err(e),
            Err(e) => {
                warn!("whatsapp-rust: the relay did not take a message: {e}");
                let text = format!("⚠️ {} is offline right now. Try again in a moment.", ctx.params.bot_name);
                let _ = self.send(&chat, text_message(&text, MessageField::none())).await;
                Err(e)
            }
        }
    }

    /// Whether to tell the relay about this group again (at most every ten minutes).
    fn group_due(&self, chat: &str) -> bool {
        let now = std::time::Instant::now();
        self.inner
            .groups_told
            .lock()
            .map(|mut t| match t.get(chat) {
                Some(at) if now.duration_since(*at) < std::time::Duration::from_secs(600) => false,
                _ => {
                    t.insert(chat.to_string(), now);
                    true
                }
            })
            .unwrap_or(false)
    }

    /// A group's subject, asked once per group ("Fixture group" in conformance mode).
    async fn group_name(&self, chat: &str) -> Option<String> {
        if let Some(known) = self.inner.group_names.lock().ok().and_then(|m| m.get(chat).cloned()) {
            return known;
        }
        let name = if self.inner.fake.load(Ordering::SeqCst) {
            Some("Fixture group".to_string())
        } else {
            match (self.inner.client.get(), chat.parse::<Jid>()) {
                (Some(client), Ok(jid)) => {
                    client.groups().fetch_metadata(&jid).await.ok().and_then(|g| g.subject)
                }
                _ => None,
            }
        };
        if let Ok(mut m) = self.inner.group_names.lock() {
            m.insert(chat.to_string(), name.clone());
        }
        name
    }

    async fn download(&self, m: &wa::Message, part: MediaPart) -> Result<Vec<u8>, String> {
        if self.inner.fake.load(Ordering::SeqCst) {
            return Ok(b"conformance placeholder".to_vec());
        }
        let client = self.inner.client.get().ok_or("not connected")?;
        let limits = whatsapp_rust::download::DownloadLimits::default();
        let result = match part {
            MediaPart::Image => match m.image_message.as_option() {
                Some(x) => client.download(x, limits).await,
                None => return Err("no image".into()),
            },
            MediaPart::Audio => match m.audio_message.as_option() {
                Some(x) => client.download(x, limits).await,
                None => return Err("no audio".into()),
            },
            MediaPart::Document => match m.document_message.as_option() {
                Some(x) => client.download(x, limits).await,
                None => return Err("no document".into()),
            },
            MediaPart::Sticker => match m.sticker_message.as_option() {
                Some(x) => client.download(x, limits).await,
                None => return Err("no sticker".into()),
            },
        };
        result.map_err(|e| e.to_string())
    }

    async fn send(&self, chat: &str, message: wa::Message) -> Result<Option<String>, ConnectorError> {
        if self.inner.fake.load(Ordering::SeqCst) {
            let n = self.inner.next_fake.fetch_add(1, Ordering::SeqCst) + 1;
            let id = format!("FAKE{n:04}");
            self.inner.authors.remember(chat, &id, &format!("{FIXTURE_BOT}@s.whatsapp.net"), true);
            return Ok(Some(id));
        }
        let client = self.client()?;
        let jid = parse_jid(chat)?;
        let sent = client.send(SendRequest::new(&jid, message)).await.map_err(failed)?;
        let id = sent.message_id.to_string();
        if let Some(own) = client.lid().or_else(|| client.pn()) {
            self.inner.authors.remember(chat, &id, &own.to_string(), true);
        }
        Ok(Some(id))
    }

    /// Makes a message a reply to `reply_to`. A group message whose author is no longer known
    /// goes out without the quote: naming someone else would put words in their mouth.
    fn quoting(&self, reply_to: Option<&str>, chat: &str) -> MessageField<wa::ContextInfo> {
        let Some(id) = reply_to.filter(|id| !id.is_empty()) else { return MessageField::none() };
        let Some(author) = self.inner.authors.of(chat, id) else {
            warn!(
                "whatsapp-rust: a reply in a group went out without its quote: the quoted message is too old"
            );
            return MessageField::none();
        };
        let mut ci = wa::ContextInfo::default();
        ci.stanza_id = Some(id.into());
        ci.participant = Some(author.jid);
        let mut quoted = wa::Message::default();
        quoted.conversation = Some(String::new());
        ci.quoted_message = MessageField::some(quoted);
        MessageField::some(ci)
    }

    async fn upload(
        &self,
        data: Vec<u8>,
        kind: whatsapp_rust::download::MediaType,
    ) -> Result<Uploaded, ConnectorError> {
        if self.inner.fake.load(Ordering::SeqCst) {
            return Ok(Uploaded {
                url: "https://example.invalid/m".into(),
                direct_path: "/m".into(),
                key: vec![0; 32],
                enc_sha: vec![0; 32],
                sha: vec![0; 32],
                length: data.len() as u64,
                ts: 0,
            });
        }
        let client = self.client()?;
        let up = client.upload(data, kind, Default::default()).await.map_err(failed)?;
        Ok(Uploaded {
            url: up.url,
            direct_path: up.direct_path,
            key: up.media_key.to_vec(),
            enc_sha: up.file_enc_sha256.to_vec(),
            sha: up.file_sha256.to_vec(),
            length: up.file_length,
            ts: up.media_key_timestamp,
        })
    }

    async fn simulate(&self, fixture: &str) -> Result<CommandResult, ConnectorError> {
        let ctx = self.ctx()?;
        if !ctx.params.conformance {
            return Err(ConnectorError::unsupported("test.simulateInbound outside conformance mode"));
        }
        let owner = self.allowed().first().cloned().unwrap_or_else(|| "15550000001".into());
        let mut origin = Origin {
            id: format!("FIX{fixture}"),
            chat: format!("{owner}@s.whatsapp.net"),
            phone: owner.clone(),
            push_name: "Fixture Owner".into(),
            ts: 1_765_190_400,
            ..Origin::default()
        };
        let mut m = wa::Message::default();
        let quote = || {
            let mut ci = wa::ContextInfo::default();
            ci.stanza_id = Some("FIXQUOTED".into());
            ci.participant = Some(format!("{FIXTURE_BOT}@s.whatsapp.net"));
            ci.quoted_message =
                MessageField::some(text_message("the bot's earlier message", MessageField::none()));
            ci
        };
        match fixture {
            "text" => m.conversation = Some("hello from the fixture".into()),
            "quote" => {
                let mut ext = wa::message::ExtendedTextMessage::default();
                ext.text = Some("replying".into());
                ext.context_info = MessageField::some(quote());
                m.extended_text_message = MessageField::some(ext);
            }
            "voice" => {
                let mut a = wa::message::AudioMessage::default();
                a.mimetype = Some("audio/ogg; codecs=opus".into());
                a.ptt = Some(true);
                a.seconds = Some(3);
                a.file_length = Some(23);
                m.audio_message = MessageField::some(a);
            }
            "photo" => {
                let mut i = wa::message::ImageMessage::default();
                i.mimetype = Some("image/jpeg".into());
                i.caption = Some("a photo".into());
                i.file_length = Some(23);
                m.image_message = MessageField::some(i);
            }
            "document" => {
                let mut d = wa::message::DocumentMessage::default();
                d.mimetype = Some("application/pdf".into());
                d.file_name = Some("report.pdf".into());
                d.file_length = Some(23);
                m.document_message = MessageField::some(d);
            }
            "unsupported" => {
                let mut v = wa::message::VideoMessage::default();
                v.mimetype = Some("video/mp4".into());
                m.video_message = MessageField::some(v);
            }
            "notAllowed" => {
                origin.phone = "15559999999".into();
                origin.chat = "15559999999@s.whatsapp.net".into();
                m.conversation = Some("let me in".into());
            }
            "group" | "groupMention" => {
                origin.group = true;
                origin.chat = "120363000000000000@g.us".into();
                if fixture == "groupMention" {
                    let mut ci = wa::ContextInfo::default();
                    ci.mentioned_jid = vec![format!("{FIXTURE_BOT}@s.whatsapp.net")];
                    m = text_message("@bot, a question", MessageField::some(ci));
                } else {
                    m.conversation = Some("group chatter".into());
                }
            }
            "sticker" => {
                let mut s = wa::message::StickerMessage::default();
                s.mimetype = Some("image/webp".into());
                s.file_length = Some(23);
                m.sticker_message = MessageField::some(s);
            }
            "location" => {
                let mut l = wa::message::LocationMessage::default();
                l.degrees_latitude = Some(52.52);
                l.degrees_longitude = Some(13.405);
                l.name = Some("Fixture Cafe".into());
                m.location_message = MessageField::some(l);
            }
            "contact" => {
                let mut c = wa::message::ContactMessage::default();
                c.display_name = Some("Sam Example".into());
                c.vcard = Some(build_vcard("Sam Example", "+15550001111"));
                m.contact_message = MessageField::some(c);
            }
            "edit" | "delete" => {
                let mut key = wa::MessageKey::default();
                key.id = Some("FIXtext".into());
                let mut pm = wa::message::ProtocolMessage::default();
                pm.key = MessageField::some(key);
                if fixture == "edit" {
                    pm.r#type = Some(wa::message::protocol_message::Type::MESSAGE_EDIT);
                    pm.edited_message = MessageField::some(text_message("edited text", MessageField::none()));
                } else {
                    pm.r#type = Some(wa::message::protocol_message::Type::REVOKE);
                }
                m.protocol_message = MessageField::some(pm);
            }
            "buttonTap" | "pollVote" => {
                return Err(ConnectorError::unsupported(format!("{fixture} on whatsapp-rust")));
            }
            other => return Err(ConnectorError::invalid(format!("unknown fixture {other}"))),
        }
        let emitted = self.forward(&m, &origin).await?;
        let mut s = Simulated::default();
        s.emitted = u32::from(emitted);
        Ok(CommandResult::Simulated(s))
    }

    /// Builds the client and connects in the background.
    async fn start_client(&self, ctx: ConnectorContext) -> Result<(), String> {
        let settings = &ctx.params.settings;
        let db = settings
            .get("db")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(&ctx.params.state_dir).join("whatsapp-rust.db"));
        if let Some(dir) = db.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let store =
            SqliteStore::open(&db.to_string_lossy()).await.map_err(|e| format!("open session store: {e}"))?;
        let (qr_ctx, code_ctx, conn_ctx, out_ctx) = (ctx.clone(), ctx.clone(), ctx.clone(), ctx.clone());
        let me_conn = self.clone();
        let me_out = self.clone();
        let me_msg = self.clone();
        // Waiting for a login: the next account may be another one.
        let (me_qr, me_code) = (self.clone(), self.clone());
        let mut builder = Bot::builder()
            .with_backend(store)
            .on_qr_code(move |code, timeout| {
                let ctx = qr_ctx.clone();
                me_qr.inner.authors.forget();
                async move {
                    let mut p = Pairing::new("qr", code);
                    p.expires_at = Some(format!("in {}s", timeout.as_secs()));
                    ctx.events.status(Status::new(ConnectorState::Pairing, None)).await;
                    ctx.events.pairing(p).await;
                }
            })
            .on_pair_code(move |code, _timeout| {
                let ctx = code_ctx.clone();
                me_code.inner.authors.forget();
                async move {
                    ctx.events.status(Status::new(ConnectorState::Pairing, None)).await;
                    ctx.events.pairing(Pairing::new("code", code)).await;
                }
            })
            .on_connected(move |client| {
                let (ctx, me) = (conn_ctx.clone(), me_conn.clone());
                async move {
                    me.inner.connected.store(true, Ordering::SeqCst);
                    let mut status = Status::new(ConnectorState::Connected, None);
                    status.account = client.pn().map(|jid| jid.user.to_string());
                    ctx.events.status(status).await;
                }
            })
            .on_logged_out(move |_info| {
                let (ctx, me) = (out_ctx.clone(), me_out.clone());
                async move {
                    me.inner.connected.store(false, Ordering::SeqCst);
                    me.inner.authors.forget();
                    ctx.events
                        .status(Status::new(
                            ConnectorState::LoggedOut,
                            Some("logged out by WhatsApp; delete the session db and pair again".into()),
                        ))
                        .await;
                }
            })
            .on_message(move |mctx| {
                let me = me_msg.clone();
                async move {
                    let info = &mctx.info;
                    let src = &info.source;
                    let phone = me.phone_of(&mctx.client, &src.sender, src.sender_alt.as_ref()).await;
                    let origin = Origin {
                        id: info.id.to_string(),
                        chat: src.chat.to_string(),
                        phone,
                        sender_user: src.sender.user.to_string(),
                        sender_jid: src.sender.to_string(),
                        push_name: info.push_name.to_string(),
                        ts: info.timestamp.as_secs(),
                        from_me: src.is_from_me,
                        group: src.is_group,
                        broadcast: src.chat.to_string().ends_with("@broadcast")
                            || src.chat.to_string().ends_with("@newsletter"),
                    };
                    if let Err(e) = me.forward(&mctx.message, &origin).await {
                        warn!("whatsapp-rust: {e}");
                    }
                }
            });
        if let Some(phone) =
            settings.get("pairPhone").and_then(Value::as_str).filter(|p| !p.trim().is_empty())
        {
            let options = whatsapp_rust::pair_code::PairCodeOptions {
                phone_number: phone.chars().filter(char::is_ascii_digit).collect(),
                ..Default::default()
            };
            builder = builder.with_pair_code(options);
        }
        let bot = builder.build().await.map_err(|e| format!("start: {e}"))?;
        let _ = self.inner.client.set(bot.client());
        let handle = bot.spawn();
        if let Ok(mut h) = self.inner.handle.lock() {
            *h = Some(handle);
        }
        Ok(())
    }

    /// The sender's phone number, following LID addressing.
    async fn phone_of(&self, client: &Arc<Client>, sender: &Jid, alt: Option<&Jid>) -> String {
        for jid in std::iter::once(sender).chain(alt) {
            if jid.server.is_pn_family() {
                return jid.user.to_string();
            }
        }
        if let Ok(Some(entry)) = client.get_lid_pn_entry(sender).await {
            return entry.phone_number.to_string();
        }
        String::new()
    }
}

struct Uploaded {
    url: String,
    direct_path: String,
    key: Vec<u8>,
    enc_sha: Vec<u8>,
    sha: Vec<u8>,
    length: u64,
    ts: i64,
}

fn failed(e: impl std::fmt::Display) -> ConnectorError {
    ConnectorError::failed(e.to_string())
}

fn parse_jid(chat: &str) -> Result<Jid, ConnectorError> {
    chat.parse::<Jid>().map_err(|_| ConnectorError::invalid(format!("invalid chat {chat}")))
}

fn text_message(text: &str, ctx: MessageField<wa::ContextInfo>) -> wa::Message {
    let mut m = wa::Message::default();
    if ctx.is_set() {
        let mut ext = wa::message::ExtendedTextMessage::default();
        ext.text = Some(text.into());
        ext.context_info = ctx;
        m.extended_text_message = MessageField::some(ext);
    } else {
        m.conversation = Some(text.into());
    }
    m
}

async fn write_private(dir: &Path, path: &Path, data: &[u8]) -> std::io::Result<()> {
    tokio::fs::create_dir_all(dir).await?;
    tokio::fs::write(path, data).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
    }
    Ok(())
}

fn read_file(path: &str) -> Result<Vec<u8>, ConnectorError> {
    match std::fs::metadata(path) {
        Ok(m) if m.is_file() && m.len() > MAX_FILE_BYTES => {
            Err(ConnectorError::too_large("file must be up to 64 MB"))
        }
        Ok(m) if m.is_file() => {
            std::fs::read(path).map_err(|_| ConnectorError::not_found(format!("file not readable: {path}")))
        }
        _ => Err(ConnectorError::not_found(format!("file not found: {path}"))),
    }
}

fn message_ref<'a>(
    chat: &'a Jid,
    id: &str,
    sender: Option<&'a Jid>,
    from_me: bool,
) -> Result<MessageRef<'a>, ConnectorError> {
    let id = MessageId::new(id).map_err(|e| ConnectorError::invalid(e.to_string()))?;
    MessageRef::new(chat, id, sender, from_me).map_err(|e| ConnectorError::invalid(e.to_string()))
}

#[async_trait]
impl Connector for WhatsAppConnector {
    fn kind(&self) -> &str {
        KIND
    }

    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError> {
        let allowed: Vec<String> = match ctx.params.settings.get("allowed") {
            Some(Value::String(s)) => {
                s.split(',').map(|n| n.chars().filter(char::is_ascii_digit).collect()).collect()
            }
            Some(Value::Array(a)) => a
                .iter()
                .map(|v| {
                    v.as_str()
                        .map_or_else(|| v.to_string(), String::from)
                        .chars()
                        .filter(char::is_ascii_digit)
                        .collect()
                })
                .collect(),
            _ => Vec::new(),
        };
        let allowed: Vec<String> = allowed.into_iter().filter(|n: &String| !n.is_empty()).collect();
        if allowed.is_empty() {
            warn!("whatsapp-rust: settings.allowed is empty: every message is dropped");
        }
        let _ = self.inner.allowed.set(allowed);
        let _ = self.inner.groups.set(group_settings(&ctx.params.settings));
        let _ = self.inner.ctx.set(ctx.clone());
        self.inner.authors.open(Path::new(&ctx.params.state_dir));
        if ctx.params.conformance {
            self.inner.fake.store(true, Ordering::SeqCst);
            self.inner.connected.store(true, Ordering::SeqCst);
            let mut status = Status::new(ConnectorState::Connected, Some("conformance mode".into()));
            status.account = Some(FIXTURE_BOT.into());
            ctx.events.status(status).await;
        } else {
            ctx.events.status(Status::new(ConnectorState::Starting, None)).await;
            let me = self.clone();
            let c = ctx.clone();
            tokio::spawn(async move {
                if let Err(e) = me.start_client(c.clone()).await {
                    warn!("whatsapp-rust: {e}");
                    c.events.status(Status::new(ConnectorState::Error, Some(e))).await;
                }
            });
            info!("whatsapp-rust: connecting (experimental on Windows and macOS)");
        }
        Ok(InitializeResult::new(ConnectorInfo::new(KIND, "whatsapp", VERSION), capabilities()))
    }

    async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError> {
        let fake = self.inner.fake.load(Ordering::SeqCst);
        match command {
            Command::SendText(c) => {
                if c.buttons.is_some() || c.force_reply.is_some() {
                    return Err(ConnectorError::unsupported("buttons and forceReply on whatsapp-rust"));
                }
                Ok(CommandResult::sent(
                    self.send(&c.chat, text_message(&c.text, self.quoting(c.reply_to.as_deref(), &c.chat)))
                        .await?,
                ))
            }
            Command::SendFile(c) => {
                let data = read_file(&c.path)?;
                let caption = c.caption.filter(|s| !s.trim().is_empty());
                let ctx_info = self.quoting(c.reply_to.as_deref(), &c.chat);
                let mut m = wa::Message::default();
                if c.as_photo {
                    let up = self.upload(data, whatsapp_rust::download::MediaType::Image).await?;
                    let mut i = wa::message::ImageMessage::default();
                    i.url = Some(up.url);
                    i.direct_path = Some(up.direct_path);
                    i.media_key = Some(up.key);
                    i.file_enc_sha256 = Some(up.enc_sha);
                    i.file_sha256 = Some(up.sha);
                    i.file_length = Some(up.length);
                    i.media_key_timestamp = Some(up.ts);
                    i.mimetype = Some(c.mime);
                    i.caption = caption;
                    i.context_info = ctx_info;
                    m.image_message = MessageField::some(i);
                } else {
                    let up = self.upload(data, whatsapp_rust::download::MediaType::Document).await?;
                    let mut d = wa::message::DocumentMessage::default();
                    d.url = Some(up.url);
                    d.direct_path = Some(up.direct_path);
                    d.media_key = Some(up.key);
                    d.file_enc_sha256 = Some(up.enc_sha);
                    d.file_sha256 = Some(up.sha);
                    d.file_length = Some(up.length);
                    d.media_key_timestamp = Some(up.ts);
                    d.mimetype = Some(c.mime);
                    d.file_name = Some(c.name);
                    d.caption = caption;
                    d.context_info = ctx_info;
                    m.document_message = MessageField::some(d);
                }
                Ok(CommandResult::sent(self.send(&c.chat, m).await?))
            }
            Command::SendSticker(c) => {
                let Some(path) = c.path else {
                    return Err(ConnectorError::invalid(
                        "a sticker needs a .webp path on WhatsApp (fileId is Telegram only)",
                    ));
                };
                let up = self.upload(read_file(&path)?, whatsapp_rust::download::MediaType::Sticker).await?;
                let mut s = wa::message::StickerMessage::default();
                s.url = Some(up.url);
                s.direct_path = Some(up.direct_path);
                s.media_key = Some(up.key);
                s.file_enc_sha256 = Some(up.enc_sha);
                s.file_sha256 = Some(up.sha);
                s.file_length = Some(up.length);
                s.media_key_timestamp = Some(up.ts);
                s.mimetype = Some("image/webp".into());
                s.context_info = self.quoting(c.reply_to.as_deref(), &c.chat);
                let mut m = wa::Message::default();
                m.sticker_message = MessageField::some(s);
                Ok(CommandResult::sent(self.send(&c.chat, m).await?))
            }
            Command::SendLocation(c) => {
                let mut l = wa::message::LocationMessage::default();
                l.degrees_latitude = Some(c.latitude);
                l.degrees_longitude = Some(c.longitude);
                l.name = c.name;
                l.address = c.address;
                l.context_info = self.quoting(c.reply_to.as_deref(), &c.chat);
                let mut m = wa::Message::default();
                m.location_message = MessageField::some(l);
                Ok(CommandResult::sent(self.send(&c.chat, m).await?))
            }
            Command::SendContact(c) => {
                let mut ct = wa::message::ContactMessage::default();
                ct.vcard = Some(c.vcard.unwrap_or_else(|| build_vcard(&c.name, &c.phone)));
                ct.display_name = Some(c.name);
                ct.context_info = self.quoting(c.reply_to.as_deref(), &c.chat);
                let mut m = wa::Message::default();
                m.contact_message = MessageField::some(ct);
                Ok(CommandResult::sent(self.send(&c.chat, m).await?))
            }
            Command::Edit(c) => {
                if c.buttons.as_ref().is_some_and(|b| !b.is_empty()) {
                    return Err(ConnectorError::unsupported("buttons on whatsapp-rust"));
                }
                if fake {
                    return Ok(CommandResult::Empty);
                }
                let client = self.client()?;
                let jid = parse_jid(&c.chat)?;
                let target = message_ref(&jid, &c.message_id, None, true)?;
                client
                    .edit_message(whatsapp_rust::EditRequest::new(
                        target,
                        text_message(&c.text, MessageField::none()),
                    ))
                    .await
                    .map_err(failed)?;
                Ok(CommandResult::Empty)
            }
            Command::Delete(c) => {
                if fake {
                    return Ok(CommandResult::Empty);
                }
                let client = self.client()?;
                let jid = parse_jid(&c.chat)?;
                client
                    .revoke_message(&message_ref(&jid, &c.message_id, None, true)?)
                    .await
                    .map_err(failed)?;
                Ok(CommandResult::Empty)
            }
            Command::React(c) => {
                let author = self.inner.authors.of(&c.chat, &c.message_id).ok_or_else(|| {
                    ConnectorError::not_found("the message to react to is not a recent one of this group")
                })?;
                if fake {
                    return Ok(CommandResult::Empty);
                }
                let client = self.client()?;
                let jid = parse_jid(&c.chat)?;
                let sender = parse_jid(&author.jid)?;
                client
                    .send_reaction(&message_ref(&jid, &c.message_id, Some(&sender), author.own)?, &c.emoji)
                    .await
                    .map_err(failed)?;
                Ok(CommandResult::Empty)
            }
            Command::Typing(c) => {
                if fake {
                    return Ok(CommandResult::Empty);
                }
                let client = self.client()?;
                let jid = parse_jid(&c.chat)?;
                let state = if c.on {
                    whatsapp_rust::features::ChatActivity::Typing
                } else {
                    whatsapp_rust::features::ChatActivity::Idle
                };
                let _ = client.chatstate().send(&jid, state).await;
                Ok(CommandResult::Empty)
            }
            Command::LeaveGroup(c) => {
                if !self.inner.fake.load(Ordering::SeqCst) {
                    let jid = parse_jid(&c.chat)?;
                    self.client()?.groups().leave(jid).await.map_err(failed)?;
                }
                if let Ok(mut groups) = self.inner.groups_told.lock() {
                    groups.remove(&c.chat);
                }
                Ok(CommandResult::Empty)
            }
            Command::Health => Ok(CommandResult::Health(Health::new(
                self.inner.connected.load(Ordering::SeqCst),
                fake || self.inner.client.get().is_some_and(|c| c.is_logged_in()),
            ))),
            Command::SimulateInbound(s) => self.simulate(&s.fixture).await,
            Command::SendPoll(_) => Err(ConnectorError::unsupported("polls on whatsapp-rust")),
            Command::MediaDownload(_) => {
                Err(ConnectorError::unsupported("media.download (media arrives with its path)"))
            }
            other => Err(ConnectorError::new(
                ErrorKind::MethodNotFound,
                format!("method not found: {}", other.method()),
            )),
        }
    }

    async fn shutdown(&self) -> Result<(), ConnectorError> {
        let handle = self.inner.handle.lock().ok().and_then(|mut h| h.take());
        if let Some(h) = handle {
            let _ = h.shutdown().await;
        }
        self.inner.connected.store(false, Ordering::SeqCst);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_group_reply_names_who_wrote_the_message() {
        const GROUP: &str = "120363000000000000@g.us";
        let c = WhatsAppConnector::new();
        c.inner.fake.store(true, Ordering::SeqCst);
        c.inner.authors.remember(GROUP, "THEIRS", "99887755:3@lid", false);
        let named = |id: &str| c.quoting(Some(id), GROUP).as_option().and_then(|ci| ci.participant.clone());
        assert_eq!(named("THEIRS").as_deref(), Some("99887755@lid"));
        assert_eq!(named("LONGGONE"), None);
        let own = c.send(GROUP, text_message("hi", MessageField::none())).await.unwrap().unwrap();
        assert_eq!(named(&own).as_deref(), Some("15550000002@s.whatsapp.net"));
        let owner = "15551234567@s.whatsapp.net";
        let direct = c.quoting(Some("X"), owner);
        assert_eq!(direct.as_option().and_then(|ci| ci.participant.as_deref()), Some(owner));
    }

    #[tokio::test]
    async fn a_restarted_connector_still_knows_the_authors() {
        const GROUP: &str = "120363000000000000@g.us";
        let dir = std::env::temp_dir().join(format!("relay-authors-start-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let start = async || {
            let (events, _rx) = relay_connector::EventSink::channel("wa", 16);
            let mut params = relay_connector::InitializeParams::default();
            params.conformance = true;
            params.state_dir = dir.to_string_lossy().into_owned();
            params.settings = serde_json::json!({"allowed": ["15551234567"]});
            let state = Arc::new(relay_connector::MemoryState::default());
            let c = WhatsAppConnector::new();
            c.start(ConnectorContext { params, events, state }).await.unwrap();
            c
        };
        start().await.inner.authors.remember(GROUP, "THEIRS", "99887755@lid", false);
        let quote = start().await.quoting(Some("THEIRS"), GROUP);
        let named = quote.as_option().and_then(|ci| ci.participant.clone());
        assert_eq!(named.as_deref(), Some("99887755@lid"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
