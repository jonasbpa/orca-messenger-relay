//! Requests of the bot-facing API (`/v1/*` and the `/internal/*` aliases), validated by hand so
//! the error messages stay the ones the bot already knows. Channel capabilities are checked
//! later, against the connector that owns the chat.

use serde_json::{Map, Value};

use crate::questions::{ButtonSpec, MAX_OPTIONS, MAX_POLL_QUESTION, parse_buttons};

pub const MAX_TEXT: usize = 60_000;
pub const MAX_FILES: usize = 10;

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Field access with zod-like messages (`chatId: expected a string`).
struct Body<'a>(&'a Map<String, Value>);

impl<'a> Body<'a> {
    fn get(&self, key: &str) -> Option<&'a Value> {
        self.0.get(key).filter(|v| !v.is_null())
    }

    fn string(&self, key: &str, min: usize, max: usize) -> Result<String, String> {
        match self.get(key) {
            Some(Value::String(s)) if (min..=max).contains(&utf16_len(s)) => Ok(s.clone()),
            Some(Value::String(_)) => Err(format!("{key}: must be {min}-{max} characters")),
            Some(_) => Err(format!("{key}: expected a string")),
            None => Err(format!("{key}: required")),
        }
    }

    fn opt_string(&self, key: &str, min: usize, max: usize) -> Result<Option<String>, String> {
        if self.get(key).is_none() { Ok(None) } else { self.string(key, min, max).map(Some) }
    }

    fn opt_bool(&self, key: &str) -> Result<Option<bool>, String> {
        match self.get(key) {
            None => Ok(None),
            Some(Value::Bool(b)) => Ok(Some(*b)),
            Some(_) => Err(format!("{key}: expected a boolean")),
        }
    }

    fn opt_number(&self, key: &str) -> Result<Option<f64>, String> {
        match self.get(key) {
            None => Ok(None),
            Some(Value::Number(n)) => n.as_f64().map(Some).ok_or_else(|| format!("{key}: expected a number")),
            Some(_) => Err(format!("{key}: expected a number")),
        }
    }
}

fn object(body: &Value) -> Result<Body<'_>, String> {
    body.as_object().map(Body).ok_or_else(|| "expected a JSON object".to_string())
}

fn absolute(path: &str) -> bool {
    std::path::Path::new(path).is_absolute()
        // A Windows path checked on another OS (remote bots) still counts as absolute.
        || (path.len() > 2 && path.as_bytes()[1] == b':' && matches!(path.as_bytes()[2], b'\\' | b'/'))
}

/// Channel and chat every request names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub channel: String,
    pub chat_id: String,
}

fn target(b: &Body) -> Result<Target, String> {
    let channel = b.string("channel", 1, 50)?;
    let chat_id = b.string("chatId", 1, 200)?;
    Ok(Target { channel, chat_id })
}

#[derive(Debug, Clone, PartialEq)]
pub struct PollRequest {
    pub question: String,
    pub options: Vec<String>,
    pub multi: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StickerRequest {
    pub path: Option<String>,
    pub file_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LocationRequest {
    pub latitude: f64,
    pub longitude: f64,
    pub name: Option<String>,
    pub address: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ContactRequest {
    pub name: String,
    pub phone: String,
    pub vcard: Option<String>,
}

/// `POST /v1/send`.
#[derive(Debug, Clone, PartialEq)]
pub struct SendRequest {
    pub target: Target,
    pub text: Option<String>,
    pub files: Vec<String>,
    pub reply_to: Option<String>,
    pub buttons: Option<ButtonSpec>,
    pub poll: Option<PollRequest>,
    /// `Some(placeholder)`; the inner `None` is a force reply without placeholder.
    pub force_reply: Option<Option<String>>,
    pub sticker: Option<StickerRequest>,
    pub location: Option<LocationRequest>,
    pub contact: Option<ContactRequest>,
}

impl SendRequest {
    pub fn has_text(&self) -> bool {
        self.text.as_ref().is_some_and(|t| !t.trim().is_empty())
    }
}

fn poll(v: &Value) -> Result<PollRequest, String> {
    let b = object(v).map_err(|_| "poll: expected an object".to_string())?;
    let question = b.string("question", 1, 10_000).map_err(|e| format!("poll.{e}"))?.trim().to_string();
    if question.is_empty() || utf16_len(&question) > MAX_POLL_QUESTION {
        return Err(format!("poll.question: must be 1-{MAX_POLL_QUESTION} characters"));
    }
    let options = b.get("options").and_then(Value::as_array).ok_or("poll.options: expected an array")?;
    if options.len() < 2 || options.len() > MAX_OPTIONS {
        return Err(format!("poll.options: must have 2-{MAX_OPTIONS} options"));
    }
    let options = options
        .iter()
        .map(|o| match o.as_str().map(str::trim) {
            Some(s) if (1..=100).contains(&utf16_len(s)) => Ok(s.to_string()),
            _ => Err("poll.options: each option must be 1-100 characters".to_string()),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let multi = b.opt_bool("multi").map_err(|e| format!("poll.{e}"))?.unwrap_or(false);
    Ok(PollRequest { question, options, multi })
}

fn force_reply(v: &Value) -> Result<Option<Option<String>>, String> {
    match v {
        Value::Bool(false) => Ok(None),
        Value::Bool(true) => Ok(Some(None)),
        Value::Object(_) => {
            let b = object(v)?;
            let placeholder = match b.get("placeholder") {
                None => None,
                Some(Value::String(s)) if (1..=64).contains(&utf16_len(s.trim())) => {
                    Some(s.trim().to_string())
                }
                Some(_) => return Err("forceReply.placeholder: must be 1-64 characters".into()),
            };
            Ok(Some(placeholder))
        }
        _ => Err("forceReply: expected true or {placeholder}".into()),
    }
}

fn sticker(v: &Value) -> Result<StickerRequest, String> {
    if let Value::String(s) = v {
        // A path, or a platform sticker id.
        return Ok(if absolute(s) {
            StickerRequest { path: Some(s.clone()), file_id: None }
        } else {
            StickerRequest { path: None, file_id: Some(s.clone()) }
        });
    }
    let b = object(v).map_err(|_| "sticker: expected a path, a sticker id or {path | fileId}".to_string())?;
    let path = b.opt_string("path", 1, 1000).map_err(|e| format!("sticker.{e}"))?;
    let file_id = b.opt_string("fileId", 1, 500).map_err(|e| format!("sticker.{e}"))?;
    if path.is_some() == file_id.is_some() {
        return Err("sticker: give exactly one of path and fileId".into());
    }
    if path.as_deref().is_some_and(|p| !absolute(p)) {
        return Err("sticker.path: must be an absolute path".into());
    }
    Ok(StickerRequest { path, file_id })
}

fn location(v: &Value) -> Result<LocationRequest, String> {
    let b = object(v).map_err(|_| "location: expected {latitude, longitude}".to_string())?;
    let latitude = b
        .opt_number("latitude")
        .map_err(|e| format!("location.{e}"))?
        .ok_or("location.latitude: required")?;
    let longitude = b
        .opt_number("longitude")
        .map_err(|e| format!("location.{e}"))?
        .ok_or("location.longitude: required")?;
    if !(-90.0..=90.0).contains(&latitude) || !(-180.0..=180.0).contains(&longitude) {
        return Err("location: latitude must be -90..90 and longitude -180..180".into());
    }
    Ok(LocationRequest {
        latitude,
        longitude,
        name: b.opt_string("name", 1, 200).map_err(|e| format!("location.{e}"))?,
        address: b.opt_string("address", 1, 500).map_err(|e| format!("location.{e}"))?,
    })
}

fn contact(v: &Value) -> Result<ContactRequest, String> {
    let b = object(v).map_err(|_| "contact: expected {name, phone}".to_string())?;
    let name = b.string("name", 1, 200).map_err(|e| format!("contact.{e}"))?;
    let phone = b.string("phone", 1, 50).map_err(|e| format!("contact.{e}"))?;
    if !phone.chars().any(|c| c.is_ascii_digit()) {
        return Err("contact.phone: must contain digits".into());
    }
    Ok(ContactRequest {
        name,
        phone,
        vcard: b.opt_string("vcard", 1, 10_000).map_err(|e| format!("contact.{e}"))?,
    })
}

/// Parses a send request; `default_all_label` labels an answer-all button given without one.
pub fn parse_send(body: &Value, default_all_label: &str) -> Result<SendRequest, String> {
    let b = object(body)?;
    let target = target(&b)?;
    let text = b.opt_string("text", 0, MAX_TEXT)?;
    let files = match b.get("files") {
        None => Vec::new(),
        Some(Value::Array(list)) => {
            if list.len() > MAX_FILES {
                return Err(format!("files: at most {MAX_FILES} files"));
            }
            list.iter()
                .map(|f| match f.as_str() {
                    Some(p) if !p.is_empty() && p.len() <= 1000 && absolute(p) => Ok(p.to_string()),
                    Some(p) if !p.is_empty() && p.len() <= 1000 => {
                        Err("files: must be an absolute path".to_string())
                    }
                    _ => Err("files: each entry must be a path".to_string()),
                })
                .collect::<Result<_, _>>()?
        }
        Some(_) => return Err("files: expected an array of absolute paths".into()),
    };
    let reply_to = b.opt_string("replyTo", 1, 200)?;
    let buttons = match b.get("buttons") {
        None => None,
        Some(v) => Some(parse_buttons(v, default_all_label).map_err(|e| format!("buttons: {e}"))?),
    };
    let poll = b.get("poll").map(poll).transpose()?;
    let force_reply = b.get("forceReply").map(force_reply).transpose()?.flatten();
    let sticker = b.get("sticker").map(sticker).transpose()?;
    let location = b.get("location").map(location).transpose()?;
    let contact = b.get("contact").map(contact).transpose()?;
    let req =
        SendRequest { target, text, files, reply_to, buttons, poll, force_reply, sticker, location, contact };

    let has_text = req.has_text();
    let alone = [req.poll.is_some(), req.sticker.is_some(), req.location.is_some(), req.contact.is_some()];
    if !has_text && req.files.is_empty() && req.buttons.is_none() && !alone.contains(&true) {
        return Err("text or files is required".into());
    }
    let interactive = [req.buttons.is_some(), req.poll.is_some(), req.force_reply.is_some()];
    if interactive.iter().filter(|x| **x).count() > 1 {
        return Err("give only one of buttons, poll and forceReply".into());
    }
    if alone.iter().filter(|x| **x).count() > 1 {
        return Err("give only one of poll, sticker, location and contact".into());
    }
    if req.poll.is_some() && (has_text || !req.files.is_empty()) {
        return Err("poll is sent alone (no text or files)".into());
    }
    for (present, what) in [
        (req.sticker.is_some(), "sticker"),
        (req.location.is_some(), "location"),
        (req.contact.is_some(), "contact"),
    ] {
        if present
            && (has_text || !req.files.is_empty() || req.buttons.is_some() || req.force_reply.is_some())
        {
            return Err(format!("{what} is sent alone (no text, files or buttons)"));
        }
    }
    if req.force_reply.is_some() && !has_text {
        return Err("forceReply needs text".into());
    }
    Ok(req)
}

/// `POST /v1/react`.
#[derive(Debug, Clone, PartialEq)]
pub struct ReactRequest {
    pub target: Target,
    pub message_id: String,
    /// `""` removes the reaction.
    pub emoji: String,
}

pub fn parse_react(body: &Value) -> Result<ReactRequest, String> {
    let b = object(body)?;
    Ok(ReactRequest {
        target: target(&b)?,
        message_id: b.string("messageId", 1, 200)?,
        emoji: b.string("emoji", 0, 20)?,
    })
}

/// `POST /v1/typing`.
#[derive(Debug, Clone, PartialEq)]
pub struct TypingRequest {
    pub target: Target,
    pub on: bool,
}

pub fn parse_typing(body: &Value) -> Result<TypingRequest, String> {
    let b = object(body)?;
    let target = target(&b)?;
    let on = b.opt_bool("on")?.ok_or("on: required")?;
    Ok(TypingRequest { target, on })
}

/// `POST /v1/edit`: replaces the text of a message the bot sent.
#[derive(Debug, Clone, PartialEq)]
pub struct EditRequest {
    pub target: Target,
    pub message_id: String,
    pub text: String,
}

pub fn parse_edit(body: &Value) -> Result<EditRequest, String> {
    let b = object(body)?;
    let target = target(&b)?;
    let message_id = b.string("messageId", 1, 200)?;
    let text = b.string("text", 1, MAX_TEXT)?;
    if text.trim().is_empty() {
        return Err("text: required".into());
    }
    Ok(EditRequest { target, message_id, text })
}

/// `POST /v1/delete`: deletes a message the bot sent.
#[derive(Debug, Clone, PartialEq)]
pub struct DeleteRequest {
    pub target: Target,
    pub message_id: String,
}

pub fn parse_delete(body: &Value) -> Result<DeleteRequest, String> {
    let b = object(body)?;
    Ok(DeleteRequest { target: target(&b)?, message_id: b.string("messageId", 1, 200)? })
}

/// `GET /v1/history` query.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryQuery {
    pub target: Target,
    pub limit: usize,
    pub before: Option<String>,
}

pub fn parse_history(query: &std::collections::HashMap<String, String>) -> Result<HistoryQuery, String> {
    let get = |k: &str| query.get(k).filter(|v| !v.is_empty());
    let channel = get("channel").ok_or("channel: required")?.clone();
    let chat_id = get("chatId").ok_or("chatId: required")?.clone();
    if channel.len() > 50 || chat_id.len() > 200 {
        return Err("chatId: must be 1-200 characters".into());
    }
    let limit = match get("limit") {
        None => 20,
        Some(l) => match l.trim().parse::<f64>() {
            Ok(n) if n.fract() == 0.0 && (1.0..=500.0).contains(&n) => n as usize,
            _ => return Err("limit: must be an integer from 1 to 500".into()),
        },
    };
    let before = get("before").cloned();
    if before.as_ref().is_some_and(|b| b.len() > 200) {
        return Err("before: must be 1-200 characters".into());
    }
    Ok(HistoryQuery { target: Target { channel, chat_id }, limit, before })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::questions::DEFAULT_ALL_LABEL;
    use serde_json::json;

    fn abs() -> String {
        std::env::temp_dir().join("a.png").to_string_lossy().into_owned()
    }

    fn send(v: Value) -> Result<SendRequest, String> {
        parse_send(&v, DEFAULT_ALL_LABEL)
    }

    #[test]
    fn needs_text_or_files() {
        assert_eq!(
            send(json!({"channel": "telegram", "chatId": "42"})).unwrap_err(),
            "text or files is required"
        );
        assert!(send(json!({"channel": "telegram", "chatId": "42", "text": "  "})).is_err());
        assert!(send(json!({"channel": "whatsapp", "chatId": "x@lid", "files": [abs()]})).is_ok());
    }

    #[test]
    fn parses_buttons_with_the_configured_all_label() {
        let body = json!({"channel": "telegram", "chatId": "42", "buttons": {"questions": "Merge?:Yes*|No;Deploy?:Now*|Later", "allRecommended": true}});
        let parsed = send(body.clone()).unwrap();
        assert_eq!(parsed.buttons.as_ref().unwrap().questions.len(), 2);
        assert_eq!(parsed.buttons.unwrap().all_label.as_deref(), Some("All recommended"));
        assert_eq!(
            parse_send(&body, "Pick all suggested").unwrap().buttons.unwrap().all_label.as_deref(),
            Some("Pick all suggested")
        );
        let bad = send(json!({"channel": "telegram", "chatId": "42", "buttons": "Q1:a|b;c"})).unwrap_err();
        assert!(bad.starts_with("buttons: question 2 has no text"), "{bad}");
    }

    #[test]
    fn keeps_interactive_parts_one_at_a_time() {
        let poll = json!({"question": "Where?", "options": ["a", "b"], "multi": true});
        let ok = |extra: Value| {
            let mut body = json!({"channel": "telegram", "chatId": "42"});
            body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            send(body)
        };
        assert!(ok(json!({"poll": poll})).is_ok());
        assert!(ok(json!({"poll": {"question": "Q", "options": ["only"]}})).is_err());
        assert_eq!(
            ok(json!({"poll": poll, "text": "also"})).unwrap_err(),
            "poll is sent alone (no text or files)"
        );
        assert!(ok(json!({"text": "Which?", "forceReply": true})).is_ok());
        assert_eq!(
            ok(json!({"text": "Which?", "forceReply": {"placeholder": "answer"}})).unwrap().force_reply,
            Some(Some("answer".into()))
        );
        assert_eq!(ok(json!({"forceReply": true})).unwrap_err(), "text or files is required");
        assert_eq!(
            ok(json!({"text": "Q", "forceReply": true, "buttons": "a|b"})).unwrap_err(),
            "give only one of buttons, poll and forceReply"
        );
    }

    #[test]
    fn stickers_locations_and_contacts_go_alone() {
        let base = |extra: Value| {
            let mut body = json!({"channel": "telegram", "chatId": "42"});
            body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            send(body)
        };
        assert_eq!(
            base(json!({"sticker": "CAACAgIAAxk"})).unwrap().sticker.unwrap().file_id.as_deref(),
            Some("CAACAgIAAxk")
        );
        assert_eq!(base(json!({"sticker": {"path": abs()}})).unwrap().sticker.unwrap().path, Some(abs()));
        assert!(base(json!({"sticker": {"path": "rel.webp"}})).is_err());
        assert!(base(json!({"location": {"latitude": 52.5, "longitude": 13.4, "name": "Cafe"}})).is_ok());
        assert!(base(json!({"location": {"latitude": 95, "longitude": 13.4}})).is_err());
        assert!(base(json!({"contact": {"name": "Sam", "phone": "+1 555 0100"}})).is_ok());
        assert_eq!(
            base(json!({"contact": {"name": "Sam", "phone": "+1"}, "text": "hi"})).unwrap_err(),
            "contact is sent alone (no text, files or buttons)"
        );
        assert_eq!(
            base(json!({"contact": {"name": "Sam", "phone": "+1"}, "location": {"latitude": 1, "longitude": 1}})).unwrap_err(),
            "give only one of poll, sticker, location and contact"
        );
    }

    #[test]
    fn rejects_relative_files_and_bad_fields() {
        assert!(send(json!({"channel": "telegram", "chatId": "42", "files": ["a.png"]})).is_err());
        assert!(send(json!({"channel": "telegram", "chatId": 42, "text": "hi"})).is_err());
        assert!(send(json!({"chatId": "42", "text": "hi"})).is_err());
        assert!(send(json!({"channel": "telegram", "chatId": "42", "text": "x".repeat(60_001)})).is_err());
        assert!(send(json!({"channel": "t", "chatId": "42", "files": vec![abs(); 11]})).is_err());
        assert!(send(json!({"channel": "t", "chatId": "42", "files": ["C:\\x\\a.png"]})).is_ok());
    }

    #[test]
    fn other_requests() {
        assert_eq!(
            parse_react(&json!({"channel": "telegram", "chatId": "42", "messageId": "5", "emoji": ""}))
                .unwrap()
                .emoji,
            ""
        );
        assert!(parse_react(&json!({"channel": "telegram", "chatId": "42", "emoji": "👍"})).is_err());
        assert!(parse_typing(&json!({"channel": "telegram", "chatId": "42", "on": true})).unwrap().on);
        assert!(parse_typing(&json!({"channel": "telegram", "chatId": "42"})).is_err());
        assert!(
            parse_edit(&json!({"channel": "telegram", "chatId": "42", "messageId": "5", "text": " "}))
                .is_err()
        );
        assert!(parse_delete(&json!({"channel": "telegram", "chatId": "42", "messageId": "5"})).is_ok());
        let q = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        assert_eq!(parse_history(&q(&[("channel", "telegram"), ("chatId", "42")])).unwrap().limit, 20);
        assert_eq!(
            parse_history(&q(&[("channel", "telegram"), ("chatId", "42"), ("limit", "500")])).unwrap().limit,
            500
        );
        assert!(parse_history(&q(&[("channel", "telegram"), ("chatId", "42"), ("limit", "501")])).is_err());
        assert!(parse_history(&q(&[("channel", "telegram")])).is_err());
    }
}
