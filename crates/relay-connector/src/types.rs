//! Wire types of connector protocol v1. The same values travel through the in-process
//! [`Connector`](crate::Connector) trait and, as JSON, over stdio to external connectors.
//!
//! Rules (see `docs/connector-protocol.md`): field names are camelCase, every field that may be
//! missing is optional or has a default, unknown fields are ignored. Structs are
//! `#[non_exhaustive]`: build them with `Default` (or the constructors here) and set fields, so
//! a new optional field is not a breaking change.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Protocol version this crate speaks.
pub const PROTOCOL_VERSION: &str = "1.3";

/// Answer to `initialize` for a relay offering `offered`: `Some(version)` when the major
/// matches ours, `None` otherwise.
pub fn negotiate(offered: &str) -> Option<&'static str> {
    let major = offered.split('.').next()?;
    (major == PROTOCOL_VERSION.split('.').next()?).then_some(PROTOCOL_VERSION)
}

// ---------------------------------------------------------------------------------------------
// Handshake

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct RelayInfo {
    pub version: String,
}

/// `initialize` params (relay → connector).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct InitializeParams {
    pub protocol: String,
    #[serde(default)]
    pub relay: RelayInfo,
    /// Connector id from the relay config.
    #[serde(default)]
    pub instance: String,
    /// The connector's own files (session keys).
    pub state_dir: String,
    /// Where received media must be written.
    pub inbox_dir: String,
    /// Name of the bot, for the few notices a connector sends itself.
    #[serde(default)]
    pub bot_name: String,
    /// The `[connector.settings]` table, verbatim (secrets included).
    #[serde(default)]
    pub settings: Value,
    /// Conformance mode: never touch the network (see the protocol docs).
    #[serde(default)]
    pub conformance: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ConnectorInfo {
    /// Implementation, e.g. `telegram`, `whatsmeow`, `baileys`.
    pub kind: String,
    /// Platform, e.g. `telegram`, `whatsapp`. The webhook's `channel`.
    pub platform: String,
    pub version: String,
    /// (1.2) The account the connector runs as, to show its owner: a Telegram bot's
    /// `@username`, a WhatsApp phone number (digits).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

impl ConnectorInfo {
    pub fn new(kind: &str, platform: &str, version: &str) -> Self {
        Self { kind: kind.into(), platform: platform.into(), version: version.into(), account: None }
    }
}

/// `initialize` result (connector → relay).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct InitializeResult {
    pub protocol: String,
    pub connector: ConnectorInfo,
    #[serde(default)]
    pub capabilities: Capabilities,
}

impl InitializeResult {
    pub fn new(connector: ConnectorInfo, capabilities: Capabilities) -> Self {
        Self { protocol: PROTOCOL_VERSION.into(), connector, capabilities }
    }
}

// ---------------------------------------------------------------------------------------------
// Capabilities

/// What a connector can do. Every field is optional; missing means unsupported.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Capabilities {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<TextCaps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<FileCaps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_in: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reactions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub typing: Option<TypingCaps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit: Option<Direction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delete: Option<Direction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stickers: Option<Direction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<Direction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contacts: Option<Direction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<QuestionCaps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_receipts: Option<bool>,
    /// (1.1) Forwards group messages when `settings.groups` is `mentions` or `all`, with
    /// `group` and `mentioned` set. Without it, group messages are dropped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<bool>,
    /// (1.2) Sends `stranger` for messages from senders not in `settings.allowed`, and for group
    /// messages it does not forward, instead of only dropping them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strangers: Option<bool>,
    /// (1.2) Can leave a group (`group.leave`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leave_groups: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TextCaps {
    /// Longest text sent in one message.
    pub max_chunk: usize,
    /// `whatsapp` (renders `*bold* _italic_ ~strike~ `code``) or `plain`.
    #[serde(default)]
    pub formatting: String,
}

impl TextCaps {
    pub fn new(max_chunk: usize, formatting: &str) -> Self {
        Self { max_chunk, formatting: formatting.into() }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct FileCaps {
    pub max_bytes: u64,
    #[serde(default)]
    pub photo: bool,
    #[serde(default)]
    pub document: bool,
}

impl FileCaps {
    pub fn new(max_bytes: u64, photo: bool, document: bool) -> Self {
        Self { max_bytes, photo, document }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TypingCaps {
    /// `oneshot` (on/off) or `refresh` (the connector repeats it while on).
    pub mode: String,
}

impl TypingCaps {
    pub fn new(mode: &str) -> Self {
        Self { mode: mode.into() }
    }
}

/// A feature that may work outbound (the bot does it), inbound (the owner does it), or both.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[non_exhaustive]
pub struct Direction {
    #[serde(default)]
    pub out: bool,
    #[serde(default, rename = "in")]
    pub inbound: bool,
}

impl Direction {
    pub fn new(out: bool, inbound: bool) -> Self {
        Self { out, inbound }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct QuestionCaps {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buttons: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub polls: Option<PollCaps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force_reply: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct PollCaps {
    pub max_options: usize,
    #[serde(default)]
    pub multi: bool,
}

impl PollCaps {
    pub fn new(max_options: usize, multi: bool) -> Self {
        Self { max_options, multi }
    }
}

/// A capability the relay can check before calling a connector.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum Capability {
    Text,
    Files,
    Reply,
    Reactions,
    Typing,
    EditOut,
    DeleteOut,
    StickersOut,
    LocationOut,
    ContactsOut,
    Buttons,
    Polls,
    ForceReply,
}

impl Capability {
    /// Name used in `unsupported: <capability> on <connector>` errors.
    pub fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Files => "files",
            Self::Reply => "reply",
            Self::Reactions => "reactions",
            Self::Typing => "typing",
            Self::EditOut => "edit",
            Self::DeleteOut => "delete",
            Self::StickersOut => "stickers",
            Self::LocationOut => "location",
            Self::ContactsOut => "contacts",
            Self::Buttons => "buttons",
            Self::Polls => "polls",
            Self::ForceReply => "forceReply",
        }
    }
}

impl Capabilities {
    pub fn supports(&self, capability: Capability) -> bool {
        let out = |d: &Option<Direction>| d.is_some_and(|d| d.out);
        let q = self.questions.as_ref();
        match capability {
            Capability::Text => self.text.is_some(),
            Capability::Files => self.files.as_ref().is_some_and(|f| f.photo || f.document),
            Capability::Reply => self.reply == Some(true),
            Capability::Reactions => self.reactions == Some(true),
            Capability::Typing => self.typing.is_some(),
            Capability::EditOut => out(&self.edit),
            Capability::DeleteOut => out(&self.delete),
            Capability::StickersOut => out(&self.stickers),
            Capability::LocationOut => out(&self.location),
            Capability::ContactsOut => out(&self.contacts),
            Capability::Buttons => q.and_then(|q| q.buttons) == Some(true),
            Capability::Polls => q.is_some_and(|q| q.polls.is_some()),
            Capability::ForceReply => q.and_then(|q| q.force_reply) == Some(true),
        }
    }

    /// Longest text chunk (a conservative default when the connector does not say).
    pub fn max_chunk(&self) -> usize {
        self.text.as_ref().map_or(3500, |t| t.max_chunk.max(1))
    }
}

// ---------------------------------------------------------------------------------------------
// Connector → relay

/// What kind of message the owner sent. Unknown kinds from newer connectors read as `Unknown`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum MessageKind {
    Text,
    Image,
    Audio,
    Document,
    Sticker,
    Location,
    Contact,
    #[default]
    #[serde(other)]
    Unknown,
}

/// The message an inbound message quotes.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Quoted {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// `owner`, `bot`, or a display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

impl Quoted {
    pub fn new(id: impl Into<String>) -> Self {
        Self { id: id.into(), ..Self::default() }
    }
}

/// Media of an inbound message: a stored `path`, a `ref` to download it later, or an `error`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Media {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub mime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub voice: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Opaque reference for `media.download` (e.g. a Telegram file id).
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
}

impl Media {
    pub fn new(mime: impl Into<String>) -> Self {
        Self { mime: mime.into(), ..Self::default() }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Sticker {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub animated: bool,
    /// Platform id of the sticker, to send the same one back (Telegram `file_id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
}

impl Location {
    pub fn new(latitude: f64, longitude: f64) -> Self {
        Self { latitude, longitude, ..Self::default() }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Contact {
    pub name: String,
    #[serde(default)]
    pub phones: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vcard: Option<String>,
}

impl Contact {
    pub fn new(name: impl Into<String>, phones: Vec<String>) -> Self {
        Self { name: name.into(), phones, vcard: None }
    }
}

/// `inbound` params: an allowed message from the owner.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Inbound {
    /// Platform message id, as the bot will see it.
    pub id: String,
    /// Platform chat id, passed back unchanged on sends.
    pub chat: String,
    /// The id the allowlist checks (phone digits, user id).
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    /// (1.2) The sender's handle, when the platform has one (Telegram `username`, without `@`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_username: Option<String>,
    /// Epoch seconds.
    pub ts: i64,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub kind: MessageKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quoted: Option<Quoted>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<Media>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sticker: Option<Sticker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<Location>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contacts: Option<Vec<Contact>>,
    /// The owner edited message `id`; `text` is the new text.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub edited: bool,
    /// The owner deleted message `id`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
    /// (1.1) A message in a group chat: `chat` is the group and `sender` the member who wrote.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<Group>,
    /// (1.1) Group messages: the bot was mentioned in it, or it replies to the bot.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mentioned: bool,
}

/// The group a message was written in.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Group {
    /// The group's name, when the platform gives it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl Group {
    pub fn named(name: Option<String>) -> Self {
        Self { name }
    }
}

impl Inbound {
    pub fn new(id: impl Into<String>, chat: impl Into<String>, sender: impl Into<String>, ts: i64) -> Self {
        Self { id: id.into(), chat: chat.into(), sender: sender.into(), ts, ..Self::default() }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct InboundResult {
    pub accepted: bool,
}

/// (1.2) `stranger` params: someone the connector does not forward (a sender not in
/// `settings.allowed`, or a group message it drops) wrote to the bot. The relay keeps it as a
/// request for the owner to allow or ignore; nothing reaches the bot.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Stranger {
    /// The chat: the sender's private chat, or the group.
    pub chat: String,
    /// The sender (as `inbound.sender` would name them).
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    /// The sender's handle, when the platform has one (Telegram `username`, without `@`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Set for a group: the bot is in it (added, or a message there).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<Group>,
    /// The start of the message text, at most 200 characters. Untrusted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// Telegram: the payload of `/start <payload>` (a deep link `t.me/<bot>?start=<payload>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
}

impl Stranger {
    pub fn new(chat: impl Into<String>, sender: impl Into<String>) -> Self {
        Self { chat: chat.into(), sender: sender.into(), ..Self::default() }
    }
}

/// (1.2) `stranger` result: `allowed` when the relay let the sender in (an invite code); the
/// connector then sends `reply`, if any, to the chat.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct StrangerResult {
    pub allowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
}

/// (1.2) `group.leave` params: leave a group (capability `leaveGroups`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct LeaveGroup {
    pub chat: String,
}

impl LeaveGroup {
    pub fn new(chat: impl Into<String>) -> Self {
        Self { chat: chat.into() }
    }
}

/// `answer` params: the owner tapped a button or voted in a poll the bot sent.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Answer {
    /// Chat of the question (may be missing for a poll vote; the relay finds it by `pollId`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    pub sender: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    /// The question message (buttons).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// Data of the tapped button.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poll_id: Option<String>,
    /// Chosen options of a poll vote; empty when the vote was retracted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_ids: Option<Vec<u32>>,
}

/// One inline button: label and the data a tap sends back.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Button {
    pub text: String,
    pub data: String,
}

impl Button {
    pub fn new(text: impl Into<String>, data: impl Into<String>) -> Self {
        Self { text: text.into(), data: data.into() }
    }
}

/// New text (missing: keep it) and remaining buttons of a question message (`[]` removes them).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct EditView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default)]
    pub buttons: Vec<Vec<Button>>,
}

impl EditView {
    pub fn new(text: Option<String>, buttons: Vec<Vec<Button>>) -> Self {
        Self { text, buttons }
    }
}

/// What the connector shows after an answer.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AnswerResult {
    /// Tap acknowledgement (Telegram `answerCallbackQuery` text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toast: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit: Option<EditView>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub close_poll: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum ConnectorState {
    #[default]
    Starting,
    Pairing,
    Connected,
    Disconnected,
    LoggedOut,
    #[serde(other)]
    Error,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Status {
    pub state: ConnectorState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// (1.3) The connected account, if it only becomes known after initialize.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

impl Status {
    pub fn new(state: ConnectorState, detail: Option<String>) -> Self {
        Self { state, detail, account: None }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Pairing {
    /// `qr` or `code`.
    pub kind: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

impl Pairing {
    pub fn new(kind: &str, value: impl Into<String>) -> Self {
        Self { kind: kind.into(), value: value.into(), expires_at: None }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct LogLine {
    /// `error`, `warn`, `info` or `debug`.
    pub level: String,
    pub message: String,
}

/// An event for the relay's `audit.jsonl` (never message text).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct AuditEvent {
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<serde_json::Map<String, Value>>,
}

impl AuditEvent {
    pub fn new(event: &str) -> Self {
        Self { event: event.into(), fields: None }
    }
}

// ---------------------------------------------------------------------------------------------
// Relay → connector

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ForceReply {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SendText {
    pub chat: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buttons: Option<Vec<Vec<Button>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force_reply: Option<ForceReply>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SendFile {
    pub chat: String,
    /// Absolute path the relay checked.
    pub path: String,
    pub mime: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    /// Send as an inline photo (jpeg/png/webp) rather than a document.
    #[serde(default)]
    pub as_photo: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SendPoll {
    pub chat: String,
    pub question: String,
    pub options: Vec<String>,
    #[serde(default)]
    pub multi: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SendSticker {
    pub chat: String,
    /// A `.webp` (or platform sticker file) on disk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// A platform sticker id (Telegram `file_id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SendLocation {
    pub chat: String,
    pub latitude: f64,
    pub longitude: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SendContact {
    pub chat: String,
    pub name: String,
    pub phone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vcard: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Edit {
    pub chat: String,
    pub message_id: String,
    pub text: String,
    /// Replacement buttons (questions); `[]` removes them, missing leaves them as they are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buttons: Option<Vec<Vec<Button>>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Delete {
    pub chat: String,
    pub message_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct React {
    pub chat: String,
    pub message_id: String,
    /// `""` removes the reaction.
    pub emoji: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Typing {
    pub chat: String,
    pub on: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct MediaDownload {
    pub chat: String,
    pub message_id: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub mime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SimulateInbound {
    pub fixture: String,
}

/// Result of a send: the platform id of the message, when known.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Sent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

impl Sent {
    pub fn new(message_id: Option<String>) -> Self {
        Self { message_id }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct PollSent {
    pub message_id: String,
    pub poll_id: String,
}

impl PollSent {
    pub fn new(message_id: impl Into<String>, poll_id: impl Into<String>) -> Self {
        Self { message_id: message_id.into(), poll_id: poll_id.into() }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Downloaded {
    pub path: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Health {
    pub connected: bool,
    pub logged_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl Health {
    pub fn new(connected: bool, logged_in: bool) -> Self {
        Self { connected, logged_in, detail: None }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Simulated {
    pub emitted: u32,
}

/// Empty result (`{}`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[non_exhaustive]
pub struct Empty {}

/// A request from the relay to a connector.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum Command {
    SendText(SendText),
    SendFile(SendFile),
    SendPoll(SendPoll),
    SendSticker(SendSticker),
    SendLocation(SendLocation),
    SendContact(SendContact),
    Edit(Edit),
    Delete(Delete),
    React(React),
    Typing(Typing),
    MediaDownload(MediaDownload),
    /// (1.2) Capability `leaveGroups`.
    LeaveGroup(LeaveGroup),
    Health,
    /// Conformance mode only.
    SimulateInbound(SimulateInbound),
}

impl Command {
    /// The JSON-RPC method name.
    pub fn method(&self) -> &'static str {
        match self {
            Self::SendText(_) => "send.text",
            Self::SendFile(_) => "send.file",
            Self::SendPoll(_) => "send.poll",
            Self::SendSticker(_) => "send.sticker",
            Self::SendLocation(_) => "send.location",
            Self::SendContact(_) => "send.contact",
            Self::Edit(_) => "edit",
            Self::Delete(_) => "delete",
            Self::React(_) => "react",
            Self::Typing(_) => "typing",
            Self::MediaDownload(_) => "media.download",
            Self::LeaveGroup(_) => "group.leave",
            Self::Health => "health",
            Self::SimulateInbound(_) => "test.simulateInbound",
        }
    }

    /// The params as JSON.
    pub fn params(&self) -> Value {
        let v = match self {
            Self::SendText(p) => serde_json::to_value(p),
            Self::SendFile(p) => serde_json::to_value(p),
            Self::SendPoll(p) => serde_json::to_value(p),
            Self::SendSticker(p) => serde_json::to_value(p),
            Self::SendLocation(p) => serde_json::to_value(p),
            Self::SendContact(p) => serde_json::to_value(p),
            Self::Edit(p) => serde_json::to_value(p),
            Self::Delete(p) => serde_json::to_value(p),
            Self::React(p) => serde_json::to_value(p),
            Self::Typing(p) => serde_json::to_value(p),
            Self::MediaDownload(p) => serde_json::to_value(p),
            Self::LeaveGroup(p) => serde_json::to_value(p),
            Self::SimulateInbound(p) => serde_json::to_value(p),
            Self::Health => Ok(Value::Object(Default::default())),
        };
        v.unwrap_or(Value::Null)
    }

    /// Parses a JSON-RPC request into a command (`None` for an unknown method).
    pub fn from_request(method: &str, params: Value) -> Option<Result<Self, serde_json::Error>> {
        let params = if params.is_null() { Value::Object(Default::default()) } else { params };
        Some(match method {
            "send.text" => serde_json::from_value(params).map(Self::SendText),
            "send.file" => serde_json::from_value(params).map(Self::SendFile),
            "send.poll" => serde_json::from_value(params).map(Self::SendPoll),
            "send.sticker" => serde_json::from_value(params).map(Self::SendSticker),
            "send.location" => serde_json::from_value(params).map(Self::SendLocation),
            "send.contact" => serde_json::from_value(params).map(Self::SendContact),
            "edit" => serde_json::from_value(params).map(Self::Edit),
            "delete" => serde_json::from_value(params).map(Self::Delete),
            "react" => serde_json::from_value(params).map(Self::React),
            "typing" => serde_json::from_value(params).map(Self::Typing),
            "media.download" => serde_json::from_value(params).map(Self::MediaDownload),
            "group.leave" => serde_json::from_value(params).map(Self::LeaveGroup),
            "health" => Ok(Self::Health),
            "test.simulateInbound" => serde_json::from_value(params).map(Self::SimulateInbound),
            _ => return None,
        })
    }
}

/// The answer to a [`Command`].
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum CommandResult {
    Sent(Sent),
    Poll(PollSent),
    Downloaded(Downloaded),
    Health(Health),
    Simulated(Simulated),
    Empty,
}

impl CommandResult {
    pub fn sent(message_id: Option<String>) -> Self {
        Self::Sent(Sent::new(message_id))
    }

    pub fn to_value(&self) -> Value {
        let v = match self {
            Self::Sent(r) => serde_json::to_value(r),
            Self::Poll(r) => serde_json::to_value(r),
            Self::Downloaded(r) => serde_json::to_value(r),
            Self::Health(r) => serde_json::to_value(r),
            Self::Simulated(r) => serde_json::to_value(r),
            Self::Empty => Ok(Value::Object(Default::default())),
        };
        v.unwrap_or(Value::Null)
    }

    /// Reads a JSON result for the command that produced it.
    pub fn from_value(command: &Command, value: Value) -> Result<Self, serde_json::Error> {
        let value = if value.is_null() { Value::Object(Default::default()) } else { value };
        Ok(match command {
            Command::SendPoll(_) => Self::Poll(serde_json::from_value(value)?),
            Command::MediaDownload(_) => Self::Downloaded(serde_json::from_value(value)?),
            Command::Health => Self::Health(serde_json::from_value(value)?),
            Command::SimulateInbound(_) => Self::Simulated(serde_json::from_value(value)?),
            Command::SendText(_)
            | Command::SendFile(_)
            | Command::SendSticker(_)
            | Command::SendLocation(_)
            | Command::SendContact(_) => Self::Sent(serde_json::from_value(value)?),
            Command::Edit(_)
            | Command::Delete(_)
            | Command::React(_)
            | Command::Typing(_)
            | Command::LeaveGroup(_) => Self::Empty,
        })
    }

    /// The message id of a send, if any.
    pub fn message_id(&self) -> Option<&str> {
        match self {
            Self::Sent(s) => s.message_id.as_deref(),
            Self::Poll(p) => Some(&p.message_id),
            _ => None,
        }
    }
}
