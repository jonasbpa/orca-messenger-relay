//! The subset of Bot API types the connector reads, and the pure decision of whether a message
//! is for the bot and what it contains. Kept small and tolerant on purpose: unknown fields are
//! ignored, so new Bot API versions never break the poller.

use relay_connector::{Contact, Inbound, Location, Media, MessageKind, Quoted, Sticker};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgUser {
    pub id: i64,
    #[serde(default)]
    pub is_bot: bool,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub username: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgChat {
    pub id: i64,
    #[serde(rename = "type", default)]
    pub kind: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgFile {
    pub file_id: String,
    pub file_size: Option<u64>,
    pub mime_type: Option<String>,
    pub file_name: Option<String>,
    pub duration: Option<u32>,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgSticker {
    pub file_id: String,
    pub file_size: Option<u64>,
    pub emoji: Option<String>,
    #[serde(default)]
    pub is_animated: bool,
    #[serde(default)]
    pub is_video: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgLocation {
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgVenue {
    pub location: TgLocation,
    pub title: Option<String>,
    pub address: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgContact {
    pub phone_number: String,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub vcard: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgPollRef {
    pub id: Option<String>,
    pub question: String,
}

/// The replied-to message (a subset of `Message`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgReply {
    pub message_id: i64,
    pub from: Option<TgUser>,
    pub text: Option<String>,
    pub caption: Option<String>,
    /// A poll the bot sent: its question stands in for the text.
    pub poll: Option<TgPollRef>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TgMessage {
    pub message_id: i64,
    #[serde(default)]
    pub date: i64,
    pub edit_date: Option<i64>,
    pub chat: TgChat,
    pub from: Option<TgUser>,
    pub text: Option<String>,
    pub caption: Option<String>,
    pub voice: Option<TgFile>,
    pub audio: Option<TgFile>,
    pub photo: Option<Vec<TgFile>>,
    pub document: Option<TgFile>,
    pub video: Option<TgFile>,
    pub video_note: Option<TgFile>,
    pub sticker: Option<TgSticker>,
    pub location: Option<TgLocation>,
    pub venue: Option<TgVenue>,
    pub contact: Option<TgContact>,
    pub reply_to_message: Option<TgReply>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct TgCallbackMessage {
    pub message_id: i64,
    #[serde(default)]
    pub date: i64,
    pub chat: TgChat,
}

/// An inline button tap.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct TgCallbackQuery {
    pub id: String,
    pub from: TgUser,
    pub message: Option<TgCallbackMessage>,
    pub data: Option<String>,
}

/// A vote in a non-anonymous poll.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct TgPollAnswer {
    pub poll_id: String,
    pub user: Option<TgUser>,
    /// Empty when the vote was retracted.
    #[serde(default)]
    pub option_ids: Vec<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct TgUpdate {
    pub update_id: i64,
    pub message: Option<TgMessage>,
    pub edited_message: Option<TgMessage>,
    pub callback_query: Option<TgCallbackQuery>,
    pub poll_answer: Option<TgPollAnswer>,
}

/// Why a message is not forwarded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reject {
    NotPrivate,
    Bot,
    /// An unknown user (told their id once, so the owner can allow them).
    UnknownUser(i64),
}

/// Telegram bots may download files up to 20 MB.
pub const MAX_DOWNLOAD_BYTES: u64 = 20 << 20;

pub fn display_name(user: &TgUser) -> String {
    let full = [user.first_name.as_deref(), user.last_name.as_deref()]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if full.is_empty() { user.username.clone().unwrap_or_default() } else { full }
}

/// `/start@MyBot` → `/start` (commands addressed to the bot by name).
fn strip_bot_name(text: &str) -> String {
    if let Some(rest) = text.strip_prefix('/') {
        let cmd_len =
            rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').map(char::len_utf8).sum::<usize>();
        if cmd_len > 0 && rest[cmd_len..].starts_with('@') {
            let after = &rest[cmd_len + 1..];
            let name_len = after
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .map(char::len_utf8)
                .sum::<usize>();
            if name_len > 0 {
                return format!("/{}{}", &rest[..cmd_len], &after[name_len..]);
            }
        }
    }
    text.to_string()
}

fn media(file: &TgFile, default_mime: &str) -> Media {
    let mut m = Media::new(file.mime_type.clone().unwrap_or_else(|| default_mime.into()));
    m.reference = Some(file.file_id.clone());
    m.file_name = file.file_name.clone();
    m.seconds = file.duration;
    m.size = file.file_size;
    if m.size.is_some_and(|s| s > MAX_DOWNLOAD_BYTES) {
        m.reference = None;
        m.error = Some("file is too large (Telegram bots get up to 20 MB)".into());
    }
    m
}

/// Decides whether a Telegram message is for the bot and maps it to an inbound message.
pub fn classify(msg: &TgMessage, allowed: &[String], edited: bool) -> Result<Inbound, Reject> {
    if msg.chat.kind != "private" {
        return Err(Reject::NotPrivate);
    }
    let Some(user) = msg.from.as_ref().filter(|u| !u.is_bot) else { return Err(Reject::Bot) };
    if !allowed.iter().any(|a| a == &user.id.to_string()) {
        return Err(Reject::UnknownUser(user.id));
    }
    let mut m =
        Inbound::new(msg.message_id.to_string(), msg.chat.id.to_string(), user.id.to_string(), msg.date);
    let name = display_name(user);
    m.sender_name = (!name.is_empty()).then_some(name);
    m.text = strip_bot_name(msg.text.as_deref().or(msg.caption.as_deref()).unwrap_or(""));
    m.edited = edited;
    if edited {
        m.ts = msg.edit_date.unwrap_or(msg.date);
    }
    if let Some(reply) = &msg.reply_to_message {
        let mut q = Quoted::new(reply.message_id.to_string());
        q.text = reply
            .text
            .clone()
            .or_else(|| reply.caption.clone())
            .or_else(|| reply.poll.as_ref().map(|p| p.question.clone()));
        q.from = Some(match &reply.from {
            None => "unknown".into(),
            Some(f) if f.is_bot => "bot".into(),
            Some(f) if f.id == user.id => "owner".into(),
            Some(f) => Some(display_name(f)).filter(|n| !n.is_empty()).unwrap_or_else(|| "unknown".into()),
        });
        m.quoted = Some(q);
    }

    if let Some(voice) = &msg.voice {
        m.kind = MessageKind::Audio;
        let mut media = media(voice, "audio/ogg");
        media.voice = true;
        m.media = Some(media);
    } else if let Some(audio) = &msg.audio {
        m.kind = MessageKind::Audio;
        m.media = Some(media(audio, "audio/mpeg"));
    } else if let Some(photos) = msg.photo.as_ref().filter(|p| !p.is_empty()) {
        m.kind = MessageKind::Image;
        let largest = photos
            .iter()
            .reduce(|a, b| {
                if u64::from(b.width) * u64::from(b.height) > u64::from(a.width) * u64::from(a.height) {
                    b
                } else {
                    a
                }
            })
            .expect("not empty");
        let mut media = media(largest, "image/jpeg");
        media.mime = "image/jpeg".into();
        media.seconds = None;
        m.media = Some(media);
    } else if let Some(doc) = &msg.document {
        m.kind = MessageKind::Document;
        m.media = Some(media(doc, "application/octet-stream"));
    } else if let Some(sticker) = &msg.sticker {
        m.kind = MessageKind::Sticker;
        let mime = if sticker.is_video {
            "video/webm"
        } else if sticker.is_animated {
            "application/x-tgsticker"
        } else {
            "image/webp"
        };
        let file =
            TgFile { file_id: sticker.file_id.clone(), file_size: sticker.file_size, ..TgFile::default() };
        m.media = Some(media(&file, mime));
        let mut s = Sticker::default();
        s.emoji = sticker.emoji.clone();
        s.animated = sticker.is_animated || sticker.is_video;
        s.file_id = Some(sticker.file_id.clone());
        m.sticker = Some(s);
    } else if let Some(venue) = &msg.venue {
        m.kind = MessageKind::Location;
        let mut l = Location::new(venue.location.latitude, venue.location.longitude);
        l.name = venue.title.clone();
        l.address = venue.address.clone();
        m.location = Some(l);
    } else if let Some(loc) = &msg.location {
        m.kind = MessageKind::Location;
        m.location = Some(Location::new(loc.latitude, loc.longitude));
    } else if let Some(c) = &msg.contact {
        m.kind = MessageKind::Contact;
        let name = [c.first_name.as_deref(), c.last_name.as_deref()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" ");
        let mut contact = Contact::new(name, vec![c.phone_number.clone()]);
        contact.vcard = c.vcard.clone();
        m.contacts = Some(vec![contact]);
    } else if msg.video.is_some() || msg.video_note.is_some() {
        m.kind = MessageKind::Unknown;
        let mut media = Media::new("video/*");
        media.error = Some("video is not supported".into());
        m.media = Some(media);
    } else {
        m.kind = if msg.text.is_some() { MessageKind::Text } else { MessageKind::Unknown };
    }
    Ok(m)
}

/// File extension for a downloaded file.
pub fn extension_for(mime: &str, file_name: Option<&str>, file_path: Option<&str>) -> String {
    for name in [file_name, file_path].into_iter().flatten() {
        if let Some((_, ext)) = name.rsplit_once('.')
            && (1..=8).contains(&ext.len())
            && ext.chars().all(|c| c.is_ascii_alphanumeric())
        {
            return format!(".{}", ext.to_ascii_lowercase());
        }
    }
    let base = mime.split(';').next().unwrap_or("").trim();
    match base {
        "audio/ogg" => ".ogg",
        "audio/mpeg" => ".mp3",
        "audio/mp4" => ".m4a",
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/webp" => ".webp",
        "application/pdf" => ".pdf",
        "application/x-tgsticker" => ".tgs",
        "video/webm" => ".webm",
        _ => ".bin",
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn allowed() -> Vec<String> {
        vec!["42".into()]
    }

    fn msg(extra: serde_json::Value) -> TgMessage {
        let mut base = json!({
            "message_id": 10, "date": 1_700_000_000,
            "chat": {"id": 42, "type": "private"},
            "from": {"id": 42, "first_name": "Ana", "last_name": "Lee"},
        });
        base.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn accepts_text_from_an_allowed_user() {
        let m = classify(&msg(json!({"text": "/start@MyBot now"})), &allowed(), false).unwrap();
        assert_eq!((m.id.as_str(), m.chat.as_str(), m.sender.as_str()), ("10", "42", "42"));
        assert_eq!(m.sender_name.as_deref(), Some("Ana Lee"));
        assert_eq!(m.text, "/start now");
        assert_eq!(m.kind, MessageKind::Text);
        assert_eq!(m.ts, 1_700_000_000);
    }

    #[test]
    fn rejects_groups_bots_and_strangers() {
        let mut group = msg(json!({"text": "x"}));
        group.chat.kind = "group".into();
        assert_eq!(classify(&group, &allowed(), false), Err(Reject::NotPrivate));
        let mut bot = msg(json!({"text": "x"}));
        bot.from.as_mut().unwrap().is_bot = true;
        assert_eq!(classify(&bot, &allowed(), false), Err(Reject::Bot));
        assert_eq!(classify(&msg(json!({"text": "x"})), &["7".into()], false), Err(Reject::UnknownUser(42)));
    }

    #[test]
    fn maps_voice_photo_document_and_video() {
        let voice = classify(
            &msg(json!({"voice": {"file_id": "V", "duration": 3, "file_size": 100}})),
            &allowed(),
            false,
        )
        .unwrap();
        let media = voice.media.unwrap();
        assert_eq!(
            (voice.kind, media.mime.as_str(), media.voice, media.seconds),
            (MessageKind::Audio, "audio/ogg", true, Some(3))
        );
        assert_eq!(media.reference.as_deref(), Some("V"));
        let photo = classify(
            &msg(json!({"caption": "look", "photo": [
                {"file_id": "small", "width": 90, "height": 90},
                {"file_id": "big", "width": 1280, "height": 960, "file_size": 5000},
            ]})),
            &allowed(),
            false,
        )
        .unwrap();
        assert_eq!(photo.text, "look");
        assert_eq!(photo.media.unwrap().reference.as_deref(), Some("big"));
        let big =
            classify(&msg(json!({"document": {"file_id": "D", "file_size": 30_000_000}})), &allowed(), false)
                .unwrap();
        assert_eq!(
            big.media.unwrap().error.as_deref(),
            Some("file is too large (Telegram bots get up to 20 MB)")
        );
        let video = classify(&msg(json!({"video": {"file_id": "X"}})), &allowed(), false).unwrap();
        assert_eq!(video.media.unwrap().error.as_deref(), Some("video is not supported"));
    }

    #[test]
    fn maps_quotes() {
        let reply = |from: serde_json::Value| {
            classify(&msg(json!({"text": "ok", "reply_to_message": {"message_id": 9, "from": from, "poll": {"question": "Where?"}}})), &allowed(), false)
                .unwrap()
                .quoted
                .unwrap()
        };
        let q = reply(json!({"id": 1, "is_bot": true, "first_name": "Bot"}));
        assert_eq!((q.id.as_str(), q.from.as_deref(), q.text.as_deref()), ("9", Some("bot"), Some("Where?")));
        assert_eq!(reply(json!({"id": 42, "first_name": "Ana"})).from.as_deref(), Some("owner"));
        assert_eq!(reply(json!({"id": 5, "username": "sam"})).from.as_deref(), Some("sam"));
    }

    #[test]
    fn maps_stickers_locations_contacts_and_edits() {
        let s = classify(
            &msg(
                json!({"sticker": {"file_id": "S", "emoji": "👍", "is_animated": false, "is_video": false}}),
            ),
            &allowed(),
            false,
        )
        .unwrap();
        assert_eq!(s.kind, MessageKind::Sticker);
        assert_eq!(s.sticker.as_ref().unwrap().emoji.as_deref(), Some("👍"));
        assert_eq!(s.media.unwrap().mime, "image/webp");
        let v = classify(&msg(json!({"venue": {"location": {"latitude": 1.5, "longitude": 2.5}, "title": "Cafe", "address": "Main St"}, "location": {"latitude": 1.5, "longitude": 2.5}})), &allowed(), false).unwrap();
        assert_eq!(v.location.unwrap().name.as_deref(), Some("Cafe"));
        let c = classify(
            &msg(json!({"contact": {"phone_number": "+1555", "first_name": "Sam"}})),
            &allowed(),
            false,
        )
        .unwrap();
        assert_eq!(c.contacts.unwrap()[0].phones, vec!["+1555"]);
        let mut e = msg(json!({"text": "fixed"}));
        e.edit_date = Some(1_700_000_100);
        let e = classify(&e, &allowed(), true).unwrap();
        assert!(e.edited);
        assert_eq!(e.ts, 1_700_000_100);
    }

    #[test]
    fn reads_rows_stored_by_the_typescript_relay() {
        let raw = r#"{"message_id":7,"date":1700000000,"chat":{"id":42,"type":"private"},"from":{"id":42,"is_bot":false,"first_name":"Ana"},"text":"hi","some_new_field":{"x":1}}"#;
        let m: TgMessage = serde_json::from_str(raw).unwrap();
        assert_eq!(classify(&m, &allowed(), false).unwrap().text, "hi");
    }

    #[test]
    fn extensions() {
        assert_eq!(extension_for("audio/ogg", None, Some("voice/file_1.oga")), ".oga");
        assert_eq!(extension_for("image/jpeg", None, None), ".jpg");
        assert_eq!(extension_for("x/y", Some("Report.PDF"), None), ".pdf");
        assert_eq!(extension_for("x/y", None, None), ".bin");
    }
}
