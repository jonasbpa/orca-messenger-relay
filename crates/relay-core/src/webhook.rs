//! The Orca-facing webhook body, schema 1. Field names, value types, omission rules and key
//! order match the TypeScript relay byte for byte, so the bot and its Orca automation keep
//! working; new data is only ever added as optional fields.

use std::path::Path;

use relay_connector::{Contact, Inbound, Location, Quoted};
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};

use crate::history::HistoryRecord;
use crate::mime::{base_name, inside, mime_for, normalize};
use crate::time::iso_ms;

/// Version of the webhook body, sent as the `X-Relay-Schema` header.
pub const WEBHOOK_SCHEMA: &str = "1";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Attachment {
    /// Absolute path on the relay's machine.
    pub path: String,
    pub mime: String,
    pub name: String,
    /// Download URL (`GET /v1/files/{id}`), when the relay has a public URL configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl Attachment {
    pub fn new(path: &str, mime: &str, name: Option<&str>) -> Self {
        let name = name.filter(|n| !n.is_empty()).unwrap_or_else(|| base_name(path));
        Self { path: path.into(), mime: mime.into(), name: name.into(), url: None }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotedMessage {
    pub message_id: String,
    /// `owner`, `bot`, a display name, or `unknown`.
    pub from: String,
    /// Text or caption (`""` when neither the platform nor the history knows it).
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<Attachment>>,
}

/// One answered question in `answers`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerItem {
    /// `button` or `poll`.
    #[serde(rename = "type")]
    pub kind: String,
    pub question: String,
    pub question_index: usize,
    pub options: Vec<String>,
    pub option_indexes: Vec<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickerInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub animated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
}

/// The group a message was written in (`chatId` is the group's id).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// One inbound message as the webhook describes it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WebhookMessage {
    pub channel: String,
    pub chat_id: String,
    pub from: String,
    pub from_name: Option<String>,
    pub message_id: String,
    pub text: String,
    pub transcript: Option<String>,
    pub reply_to: Option<String>,
    pub quoted: Option<QuotedMessage>,
    pub attachments: Vec<Attachment>,
    pub media_error: Option<String>,
    /// The relay (not the connector) set `media_error`; it then comes after `ts`, as before.
    pub media_error_late: bool,
    pub answers: Option<Vec<AnswerItem>>,
    pub sticker: Option<StickerInfo>,
    pub location: Option<Location>,
    pub contacts: Option<Vec<Contact>>,
    pub edited: bool,
    pub deleted: bool,
    pub ts: String,
    /// A group message (optional field, after schema 1).
    pub group: Option<GroupInfo>,
    /// A group message that mentions the bot or replies to it.
    pub mentioned: bool,
}

/// What the bot receives: consecutive messages of a chat, debounced into one POST. The top
/// level reads like one message; `messages` keeps each one.
#[derive(Debug, Clone, PartialEq)]
pub struct WebhookPayload {
    /// Id of the webhook call (optional field, after schema 1): the same on every retry, another
    /// one for every other call. `messageId` cannot tell calls apart: every answer to one
    /// question carries the question's.
    pub event_id: Option<String>,
    pub top: WebhookMessage,
    pub messages: Vec<WebhookMessage>,
}

impl WebhookMessage {
    /// Fields in the order of a single message (`toPayload` / `answerMessage`, then what the
    /// relay added afterwards: transcript and its own media error).
    fn write_single<M: SerializeMap>(&self, map: &mut M) -> Result<(), M::Error> {
        map.serialize_entry("channel", &self.channel)?;
        map.serialize_entry("chatId", &self.chat_id)?;
        map.serialize_entry("from", &self.from)?;
        if let Some(name) = &self.from_name {
            map.serialize_entry("fromName", name)?;
        }
        map.serialize_entry("messageId", &self.message_id)?;
        map.serialize_entry("text", &self.text)?;
        if let Some(r) = &self.reply_to {
            map.serialize_entry("replyTo", r)?;
        }
        if let Some(q) = &self.quoted {
            map.serialize_entry("quoted", q)?;
        }
        map.serialize_entry("attachments", &self.attachments)?;
        if let (Some(e), false) = (&self.media_error, self.media_error_late) {
            map.serialize_entry("mediaError", e)?;
        }
        if let Some(a) = &self.answers {
            map.serialize_entry("answers", a)?;
        }
        map.serialize_entry("ts", &self.ts)?;
        if let Some(t) = &self.transcript {
            map.serialize_entry("transcript", t)?;
        }
        if let (Some(e), true) = (&self.media_error, self.media_error_late) {
            map.serialize_entry("mediaError", e)?;
        }
        self.write_new(map)
    }

    /// Fields added after schema 1 shipped (all optional).
    fn write_new<M: SerializeMap>(&self, map: &mut M) -> Result<(), M::Error> {
        if self.edited {
            map.serialize_entry("edited", &true)?;
        }
        if self.deleted {
            map.serialize_entry("deleted", &true)?;
        }
        if let Some(s) = &self.sticker {
            map.serialize_entry("sticker", s)?;
        }
        if let Some(l) = &self.location {
            map.serialize_entry("location", l)?;
        }
        if let Some(c) = &self.contacts {
            map.serialize_entry("contacts", c)?;
        }
        self.write_group(map)
    }

    fn write_group<M: SerializeMap>(&self, map: &mut M) -> Result<(), M::Error> {
        if let Some(g) = &self.group {
            map.serialize_entry("group", g)?;
        }
        if self.mentioned {
            map.serialize_entry("mentioned", &true)?;
        }
        Ok(())
    }
}

impl Serialize for WebhookMessage {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        self.write_single(&mut map)?;
        map.end()
    }
}

impl Serialize for WebhookPayload {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        if self.messages.len() <= 1 {
            self.top.write_single(&mut map)?;
        } else {
            // The merged order of `mergeMessages`.
            let t = &self.top;
            map.serialize_entry("channel", &t.channel)?;
            map.serialize_entry("chatId", &t.chat_id)?;
            map.serialize_entry("from", &t.from)?;
            if let Some(name) = &t.from_name {
                map.serialize_entry("fromName", name)?;
            }
            map.serialize_entry("messageId", &t.message_id)?;
            map.serialize_entry("text", &t.text)?;
            if let Some(x) = &t.transcript {
                map.serialize_entry("transcript", x)?;
            }
            if let Some(r) = &t.reply_to {
                map.serialize_entry("replyTo", r)?;
            }
            if let Some(q) = &t.quoted {
                map.serialize_entry("quoted", q)?;
            }
            map.serialize_entry("attachments", &t.attachments)?;
            if let Some(e) = &t.media_error {
                map.serialize_entry("mediaError", e)?;
            }
            if let Some(a) = &t.answers {
                map.serialize_entry("answers", a)?;
            }
            if let Some(s) = &t.sticker {
                map.serialize_entry("sticker", s)?;
            }
            if let Some(l) = &t.location {
                map.serialize_entry("location", l)?;
            }
            if let Some(c) = &t.contacts {
                map.serialize_entry("contacts", c)?;
            }
            map.serialize_entry("ts", &t.ts)?;
            t.write_group(&mut map)?;
        }
        if let Some(id) = &self.event_id {
            map.serialize_entry("eventId", id)?;
        }
        map.serialize_entry("messages", &self.messages)?;
        map.end()
    }
}

/// One webhook body for a batch of one chat, oldest first. A single message keeps its exact
/// shape (plus `messages` with itself). For several: `channel`, `chatId`, `messageId`, `from`,
/// `fromName` and `ts` are the last message's; `text` and `transcript` join the non-blank ones
/// with a newline; attachments, answers and contacts are concatenated in order; distinct media
/// errors join with "; "; `replyTo`/`quoted` are the first quoting message's; `sticker` and
/// `location` are the last message's that has one; `group` is the last message's and
/// `mentioned` is set when any message mentions the bot. The sender sets `event_id`.
pub fn merge_messages(batch: Vec<WebhookMessage>) -> WebhookPayload {
    assert!(!batch.is_empty(), "merge_messages: empty batch");
    if batch.len() == 1 {
        return WebhookPayload { event_id: None, top: batch[0].clone(), messages: batch };
    }
    let last = batch.last().cloned().unwrap_or_default();
    let join = |parts: Vec<Option<&String>>| {
        parts.into_iter().flatten().filter(|p| !p.trim().is_empty()).cloned().collect::<Vec<_>>().join("\n")
    };
    let text = join(batch.iter().map(|m| Some(&m.text)).collect());
    let transcript = join(batch.iter().map(|m| m.transcript.as_ref()).collect());
    let mut errors: Vec<&String> = Vec::new();
    for e in batch.iter().filter_map(|m| m.media_error.as_ref()) {
        if !e.is_empty() && !errors.contains(&e) {
            errors.push(e);
        }
    }
    let quoting = batch.iter().find(|m| m.reply_to.is_some());
    let answers: Vec<AnswerItem> = batch.iter().flat_map(|m| m.answers.clone().unwrap_or_default()).collect();
    let contacts: Vec<Contact> = batch.iter().flat_map(|m| m.contacts.clone().unwrap_or_default()).collect();
    let top = WebhookMessage {
        channel: last.channel.clone(),
        chat_id: last.chat_id.clone(),
        from: last.from.clone(),
        from_name: last.from_name.clone(),
        message_id: last.message_id.clone(),
        text,
        transcript: (!transcript.is_empty()).then_some(transcript),
        reply_to: quoting.and_then(|m| m.reply_to.clone()),
        quoted: quoting.and_then(|m| m.quoted.clone()),
        attachments: batch.iter().flat_map(|m| m.attachments.clone()).collect(),
        media_error: (!errors.is_empty())
            .then(|| errors.iter().map(|e| e.as_str()).collect::<Vec<_>>().join("; ")),
        media_error_late: false,
        answers: (!answers.is_empty()).then_some(answers),
        sticker: batch.iter().rev().find_map(|m| m.sticker.clone()),
        location: batch.iter().rev().find_map(|m| m.location.clone()),
        contacts: (!contacts.is_empty()).then_some(contacts),
        edited: false,
        deleted: false,
        ts: last.ts.clone(),
        group: last.group.clone(),
        mentioned: batch.iter().any(|m| m.mentioned),
    };
    WebhookPayload { event_id: None, top, messages: batch }
}

/// Webhook message for an inbound message (before transcription). Media outside the inbox is
/// dropped. `stored` is the history's copy of the quoted message, if any.
pub fn to_payload(
    channel: &str,
    message: &Inbound,
    inbox: &Path,
    stored: Option<&HistoryRecord>,
) -> WebhookMessage {
    let attachments = message
        .media
        .as_ref()
        .and_then(|media| {
            let path = media.path.as_deref()?;
            inside(inbox, Path::new(path)).then(|| {
                let path = normalize(Path::new(path)).to_string_lossy().into_owned();
                Attachment::new(&path, &media.mime, media.file_name.as_deref())
            })
        })
        .into_iter()
        .collect();
    WebhookMessage {
        channel: channel.into(),
        chat_id: message.chat.clone(),
        from: message.sender.clone(),
        from_name: message.sender_name.clone().filter(|n| !n.is_empty()),
        message_id: message.id.clone(),
        text: message.text.clone(),
        reply_to: message.quoted.as_ref().map(|q| q.id.clone()),
        quoted: message.quoted.as_ref().and_then(|q| quoted_context(q, stored)),
        attachments,
        media_error: message.media.as_ref().and_then(|m| m.error.clone()),
        sticker: message.sticker.as_ref().map(|s| StickerInfo {
            emoji: s.emoji.clone(),
            animated: s.animated,
            file_id: s.file_id.clone(),
        }),
        location: message.location.clone(),
        contacts: message.contacts.clone(),
        edited: message.edited,
        deleted: message.deleted,
        ts: iso_ms(message.ts.saturating_mul(1000)),
        group: message.group.as_ref().map(|g| GroupInfo { name: g.name.clone() }),
        mentioned: message.group.is_some() && message.mentioned,
        ..WebhookMessage::default()
    }
}

/// The quoted message: the platform's text and sender first, the history for what it lacks
/// (text of a bare file, transcripts, attachments). `None` when nothing is known.
pub fn quoted_context(quoted: &Quoted, stored: Option<&HistoryRecord>) -> Option<QuotedMessage> {
    let text = [quoted.text.as_ref(), stored.map(|s| &s.text), stored.and_then(|s| s.transcript.as_ref())]
        .into_iter()
        .flatten()
        .find(|t| !t.trim().is_empty())
        .cloned()
        .unwrap_or_default();
    let from = quoted.from.clone().filter(|f| !f.is_empty()).or_else(|| stored.map(|s| s.from.clone()));
    let attachments: Vec<Attachment> = stored
        .map(|s| s.attachments.iter().map(|p| Attachment::new(p, mime_for(p), None)).collect())
        .unwrap_or_default();
    if text.is_empty() && from.is_none() && attachments.is_empty() {
        return None;
    }
    Some(QuotedMessage {
        message_id: quoted.id.clone(),
        from: from.unwrap_or_else(|| "unknown".into()),
        text,
        attachments: (!attachments.is_empty()).then_some(attachments),
    })
}

/// What the owner is told after a voice note: its transcript, or why there is none.
pub fn transcript_echo(transcript: Option<&str>, error: Option<&str>) -> String {
    match (transcript, error) {
        (Some(t), _) if !t.is_empty() => format!("🎙️ {t}"),
        (_, Some(e)) => format!("⚠️ Voice note not transcribed: {e}"),
        _ => "🎙️ (no speech detected)".into(),
    }
}

/// Webhook message for an answer (button tap, poll vote). An answer has no message of its own:
/// `messageId`, `replyTo` and `quoted` are the question message.
#[allow(clippy::too_many_arguments)]
pub fn answer_message(
    channel: &str,
    chat_id: &str,
    sender: &str,
    sender_name: Option<&str>,
    question_message_id: &str,
    question_text: &str,
    text: String,
    answers: Vec<AnswerItem>,
    now_ms: i64,
) -> WebhookMessage {
    WebhookMessage {
        channel: channel.into(),
        chat_id: chat_id.into(),
        from: sender.into(),
        from_name: sender_name.filter(|n| !n.is_empty()).map(Into::into),
        message_id: question_message_id.into(),
        text,
        reply_to: Some(question_message_id.into()),
        quoted: Some(QuotedMessage {
            message_id: question_message_id.into(),
            from: "bot".into(),
            text: question_text.into(),
            attachments: None,
        }),
        answers: Some(answers),
        ts: iso_ms(now_ms),
        ..WebhookMessage::default()
    }
}

/// Webhook statuses worth retrying; other 4xx answers will not change.
pub fn retryable(status: u16) -> bool {
    status >= 500 || matches!(status, 408 | 425 | 429)
}

/// Waits between delivery attempts (the first attempt is immediate).
pub const RETRY_DELAYS_MS: [u64; 7] = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000];

#[cfg(test)]
mod tests {
    use super::*;
    use relay_connector::{Media, MessageKind};
    use serde_json::json;

    fn inbox() -> std::path::PathBuf {
        std::env::temp_dir().join("relay-core-inbox")
    }

    fn voice() -> Inbound {
        let mut m = Inbound::new("10", "42", "42", 1_700_000_000);
        m.sender_name = Some("Ana".into());
        m.kind = MessageKind::Audio;
        m.quoted = Some(Quoted::new("9"));
        let mut media = Media::new("audio/ogg");
        media.path = Some(inbox().join("tg-10.ogg").to_string_lossy().into_owned());
        media.voice = true;
        m.media = Some(media);
        m
    }

    #[test]
    fn shapes_a_voice_note_like_the_typescript_relay() {
        let mut payload = to_payload("telegram", &voice(), &inbox(), None);
        payload.transcript = Some("hello".into());
        let path = inbox().join("tg-10.ogg").to_string_lossy().into_owned();
        let body = serde_json::to_string(&merge_messages(vec![payload])).unwrap();
        let expected = json!({
            "channel": "telegram", "chatId": "42", "from": "42", "fromName": "Ana", "messageId": "10",
            "text": "", "replyTo": "9",
            "attachments": [{"path": path, "mime": "audio/ogg", "name": "tg-10.ogg"}],
            "ts": "2023-11-14T22:13:20.000Z", "transcript": "hello",
        });
        let mut expected_with_messages = expected.clone();
        expected_with_messages["messages"] = json!([expected]);
        // Same keys in the same order as JSON.stringify produced.
        let keys: Vec<String> = serde_json::from_str::<serde_json::Value>(&body)
            .unwrap()
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), expected_with_messages);
        assert!(body.starts_with(r#"{"channel":"telegram","chatId":"42","from":"42","fromName":"Ana","messageId":"10","text":"","replyTo":"9","attachments":"#));
        assert!(body.contains(r#""ts":"2023-11-14T22:13:20.000Z","transcript":"hello","messages":"#));
        assert_eq!(keys.len(), 11);
    }

    #[test]
    fn drops_media_outside_the_inbox() {
        let mut m = voice();
        m.media.as_mut().unwrap().path =
            Some(std::env::temp_dir().join("elsewhere.ogg").to_string_lossy().into());
        assert!(to_payload("telegram", &m, &inbox(), None).attachments.is_empty());
    }

    #[test]
    fn late_media_error_comes_after_ts() {
        let mut p = to_payload("telegram", &Inbound::new("1", "42", "42", 0), &inbox(), None);
        p.media_error = Some("not transcribed: x".into());
        p.media_error_late = true;
        let body = serde_json::to_string(&p).unwrap();
        assert!(body.ends_with(r#""ts":"1970-01-01T00:00:00.000Z","mediaError":"not transcribed: x"}"#));
        p.media_error_late = false;
        let body = serde_json::to_string(&p).unwrap();
        assert!(body.contains(r#""attachments":[],"mediaError":"not transcribed: x","ts""#));
    }

    fn msg(id: &str, text: &str) -> WebhookMessage {
        WebhookMessage {
            channel: "telegram".into(),
            chat_id: "42".into(),
            from: "42".into(),
            message_id: id.into(),
            text: text.into(),
            ts: format!("2023-11-14T22:13:2{id}.000Z"),
            ..Default::default()
        }
    }

    #[test]
    fn merges_a_batch() {
        let mut a = msg("1", "first");
        a.media_error = Some("download failed".into());
        let mut b = msg("2", "  ");
        b.reply_to = Some("7".into());
        b.quoted = Some(QuotedMessage {
            message_id: "7".into(),
            from: "bot".into(),
            text: "q".into(),
            attachments: None,
        });
        b.transcript = Some("spoken".into());
        b.media_error = Some("download failed".into());
        b.attachments = vec![Attachment::new("/i/a.ogg", "audio/ogg", None)];
        let mut c = msg("3", "third");
        c.media_error = Some("video is not supported".into());
        c.from_name = Some("Ana".into());
        let merged = merge_messages(vec![a, b, c]);
        let v = serde_json::to_value(&merged).unwrap();
        assert_eq!(v["messageId"], "3");
        assert_eq!(v["fromName"], "Ana");
        assert_eq!(v["text"], "first\nthird");
        assert_eq!(v["transcript"], "spoken");
        assert_eq!(v["replyTo"], "7");
        assert_eq!(v["mediaError"], "download failed; video is not supported");
        assert_eq!(v["attachments"].as_array().unwrap().len(), 1);
        assert_eq!(v["ts"], "2023-11-14T22:13:23.000Z");
        assert_eq!(v["messages"].as_array().unwrap().len(), 3);
        assert!(v["messages"][0].get("messages").is_none());
        let body = serde_json::to_string(&merged).unwrap();
        assert!(body.starts_with(
            r#"{"channel":"telegram","chatId":"42","from":"42","fromName":"Ana","messageId":"3","text":"first\nthird","transcript":"spoken","replyTo":"7","quoted":"#
        ));
    }

    #[test]
    fn group_messages_carry_the_group_and_mentions_last() {
        let mut a = msg("1", "@bot look");
        a.group = Some(GroupInfo { name: Some("Team".into()) });
        a.mentioned = true;
        let mut b = msg("2", "this one");
        b.group = Some(GroupInfo { name: Some("Team".into()) });
        let one = serde_json::to_string(&merge_messages(vec![a.clone()])).unwrap();
        assert!(
            one.contains(
                r#""ts":"2023-11-14T22:13:21.000Z","group":{"name":"Team"},"mentioned":true,"messages""#
            ),
            "{one}"
        );
        let both = serde_json::to_value(merge_messages(vec![a, b])).unwrap();
        assert_eq!(both["group"]["name"], "Team");
        assert_eq!(both["mentioned"], true);
        assert!(both["messages"][1].get("mentioned").is_none());
        // Private chats keep exactly the old body.
        let private = serde_json::to_value(merge_messages(vec![msg("3", "hi")])).unwrap();
        assert!(private.get("group").is_none() && private.get("mentioned").is_none());
    }

    #[test]
    fn the_event_id_belongs_to_the_call_and_comes_right_before_messages() {
        for batch in [vec![msg("1", "a")], vec![msg("1", "a"), msg("2", "b")]] {
            let mut payload = merge_messages(batch);
            assert!(!serde_json::to_string(&payload).unwrap().contains("eventId"));
            payload.event_id = Some("msg_x".into());
            let body = serde_json::to_string(&payload).unwrap();
            assert!(body.contains(r#","eventId":"msg_x","messages":["#), "{body}");
            assert_eq!(body.matches("eventId").count(), 1, "{body}");
        }
    }

    #[test]
    fn quotes_fill_from_history() {
        let stored = HistoryRecord {
            channel: "telegram".into(),
            chat_id: "42".into(),
            message_id: Some("9".into()),
            direction: crate::history::Direction::Out,
            from: "bot".into(),
            text: String::new(),
            transcript: Some("spoken".into()),
            attachments: vec!["/x/report.pdf".into()],
            ..Default::default()
        };
        let q = quoted_context(&Quoted::new("9"), Some(&stored)).unwrap();
        assert_eq!(q.from, "bot");
        assert_eq!(q.text, "spoken");
        assert_eq!(q.attachments.unwrap()[0].mime, "application/pdf");
        assert_eq!(quoted_context(&Quoted::new("9"), None), None);
        let mut platform = Quoted::new("9");
        platform.text = Some("hi".into());
        assert_eq!(quoted_context(&platform, None).unwrap().from, "unknown");
    }

    #[test]
    fn answer_messages_quote_the_question() {
        let item = AnswerItem {
            kind: "button".into(),
            question: "Deploy?".into(),
            question_index: 0,
            options: vec!["Yes".into()],
            option_indexes: vec![0],
            recommended: Some(true),
            all: None,
        };
        let m = answer_message(
            "telegram",
            "42",
            "42",
            Some("Ana"),
            "118",
            "Deploy?",
            "Yes".into(),
            vec![item],
            0,
        );
        let body = serde_json::to_string(&m).unwrap();
        assert_eq!(
            body,
            r#"{"channel":"telegram","chatId":"42","from":"42","fromName":"Ana","messageId":"118","text":"Yes","replyTo":"118","quoted":{"messageId":"118","from":"bot","text":"Deploy?"},"attachments":[],"answers":[{"type":"button","question":"Deploy?","questionIndex":0,"options":["Yes"],"optionIndexes":[0],"recommended":true}],"ts":"1970-01-01T00:00:00.000Z"}"#
        );
    }

    #[test]
    fn echo_and_retry_rules() {
        assert_eq!(transcript_echo(Some("hi"), None), "🎙️ hi");
        assert_eq!(transcript_echo(None, Some("x")), "⚠️ Voice note not transcribed: x");
        assert_eq!(transcript_echo(None, None), "🎙️ (no speech detected)");
        assert!([500, 502, 503, 408, 425, 429].into_iter().all(retryable));
        assert!(![400, 401, 403, 404, 422].into_iter().any(retryable));
    }
}
