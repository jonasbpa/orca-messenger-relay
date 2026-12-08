//! The conversation history: every forwarded inbound message and every message sent, with
//! external ids. It is also the "relay map" that resolves quotes.

use serde::{Deserialize, Serialize};

use crate::time::{iso_ms, parse_iso};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    #[default]
    In,
    Out,
}

impl Direction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::In => "in",
            Self::Out => "out",
        }
    }
}

/// One stored message. `from` is `owner`, `bot` or `relay` (voice note transcript echoes).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HistoryRecord {
    pub channel: String,
    pub chat_id: String,
    pub message_id: Option<String>,
    pub direction: Direction,
    pub from: String,
    pub from_name: Option<String>,
    pub text: String,
    pub transcript: Option<String>,
    /// Absolute paths of the files in the message.
    pub attachments: Vec<String>,
    pub reply_to: Option<String>,
    /// Epoch milliseconds.
    pub ts: i64,
}

/// A stored message as `GET /v1/history` returns it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub channel: String,
    pub chat_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    pub direction: Direction,
    pub from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_name: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript: Option<String>,
    pub attachments: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    pub ts: String,
}

impl From<HistoryRecord> for HistoryEntry {
    fn from(r: HistoryRecord) -> Self {
        Self {
            channel: r.channel,
            chat_id: r.chat_id,
            message_id: r.message_id,
            direction: r.direction,
            from: r.from,
            from_name: r.from_name,
            text: r.text,
            transcript: r.transcript,
            attachments: r.attachments,
            reply_to: r.reply_to,
            ts: iso_ms(r.ts),
        }
    }
}

/// Where a page of history ends: before a time, or before a given message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cursor {
    Ts(i64),
    MessageId(String),
}

/// Reads `before`: 12+ digits are epoch milliseconds, ISO-looking strings are times, anything
/// else (Telegram ids are small numbers, WhatsApp ids are hex) is a message id.
pub fn parse_before(before: &str) -> Cursor {
    if before.len() >= 12
        && before.bytes().all(|b| b.is_ascii_digit())
        && let Ok(ms) = before.parse()
    {
        return Cursor::Ts(ms);
    }
    let b = before.as_bytes();
    let iso_like = b.len() >= 10
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit);
    if iso_like && let Some(ms) = parse_iso(before) {
        return Cursor::Ts(ms);
    }
    Cursor::MessageId(before.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_before() {
        assert_eq!(parse_before("1700000000000"), Cursor::Ts(1_700_000_000_000));
        assert_eq!(parse_before("2023-11-14T22:13:20.000Z"), Cursor::Ts(1_700_000_000_000));
        assert_eq!(parse_before("123"), Cursor::MessageId("123".into()));
        assert_eq!(parse_before("3EB0ABC"), Cursor::MessageId("3EB0ABC".into()));
        assert_eq!(parse_before("2023-13-99"), Cursor::MessageId("2023-13-99".into()));
    }

    #[test]
    fn entries_keep_the_typescript_shape() {
        let entry = HistoryEntry::from(HistoryRecord {
            channel: "telegram".into(),
            chat_id: "42".into(),
            message_id: Some("5".into()),
            direction: Direction::Out,
            from: "bot".into(),
            text: "hi".into(),
            attachments: vec![],
            ts: 0,
            ..Default::default()
        });
        assert_eq!(
            serde_json::to_string(&entry).unwrap(),
            r#"{"channel":"telegram","chatId":"42","messageId":"5","direction":"out","from":"bot","text":"hi","attachments":[],"ts":"1970-01-01T00:00:00.000Z"}"#
        );
    }
}
