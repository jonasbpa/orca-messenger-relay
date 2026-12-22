//! Requests and invites. Someone not allowed who writes to the bot, or a group the bot is in but
//! does not take part in, becomes a request the owner allows or ignores in the Orca plugin;
//! nothing of it reaches the bot. An invite is a one-time code that lets its holder in: opened
//! as `t.me/<bot>?start=<code>` on Telegram, or sent as the first message on WhatsApp.
//!
//! Both are kept per connector in the database's key-value table, capped so that nobody can
//! fill the disk: at most [`MAX_REQUESTS`] requests (the oldest go), at most [`NEW_PER_HOUR`]
//! new ones an hour, a preview of at most [`PREVIEW_CHARS`] characters, and at most
//! [`MAX_INVITES`] open invites. An invite's code is kept only as its SHA-256, and never logged.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MAX_REQUESTS: usize = 100;
pub const NEW_PER_HOUR: usize = 30;
pub const PREVIEW_CHARS: usize = 120;
pub const MAX_INVITES: usize = 20;
/// How long an invite works unless the owner picks another time.
pub const INVITE_TTL_MS: i64 = 24 * 3600 * 1000;
/// Prefilled text shared by the WhatsApp link and its redemption path.
pub const WHATSAPP_INVITE_PREFIX: &str = "Invite code: ";

/// One request: a person, or a group.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    /// `person` or `group`.
    pub kind: String,
    /// The sender (a person) or the group's chat id.
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// The start of the latest message. Untrusted: shown as text, never acted on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    pub first_seen: i64,
    pub last_seen: i64,
    pub count: u64,
    /// The owner chose to ignore it: kept (so it stays quiet), not shown as pending.
    #[serde(default)]
    pub ignored: bool,
    /// The bot left this group (auto-leave).
    #[serde(default)]
    pub left: bool,
}

/// What the relay saw, as a request.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    pub kind: &'static str,
    pub id: String,
    pub name: Option<String>,
    pub username: Option<String>,
    pub preview: Option<String>,
}

/// Cuts a preview to [`PREVIEW_CHARS`] characters, without control characters.
pub fn preview(text: &str) -> Option<String> {
    let clean: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let clean = clean.trim();
    if clean.is_empty() {
        return None;
    }
    let cut: String = clean.chars().take(PREVIEW_CHARS).collect();
    Some(if clean.chars().count() > PREVIEW_CHARS { format!("{cut}…") } else { cut })
}

/// The outcome of [`record`]: whether the list changed in a way worth saving now, and whether
/// the request is new (for an auto-leave timer).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Recorded {
    pub new: bool,
    pub save: bool,
}

/// Adds or updates a request. A new one past the hourly cap is dropped.
pub fn record(list: &mut Vec<Request>, seen: Seen, now: i64) -> Recorded {
    if let Some(r) = list.iter_mut().find(|r| r.kind == seen.kind && r.id == seen.id) {
        let rejoined = r.kind == "group" && r.left;
        if rejoined {
            r.left = false;
            r.first_seen = now;
        }
        r.last_seen = now;
        r.count = r.count.saturating_add(1);
        let identity_changed = (seen.name.is_some() && seen.name != r.name)
            || (seen.username.is_some() && seen.username != r.username);
        if seen.name.is_some() {
            r.name = seen.name;
        }
        if seen.username.is_some() {
            r.username = seen.username;
        }
        if seen.preview.is_some() {
            r.preview = seen.preview;
        }
        // The count is saved now and then, not on every message.
        return Recorded { new: rejoined, save: rejoined || identity_changed || r.count % 10 == 1 };
    }
    let hour_ago = now - 3600 * 1000;
    if list.iter().filter(|r| r.first_seen > hour_ago).count() >= NEW_PER_HOUR {
        return Recorded::default();
    }
    if list.len() >= MAX_REQUESTS {
        // Drops the one seen longest ago (ignored ones too: they stay quiet anyway).
        if let Some(oldest) = list.iter().enumerate().min_by_key(|(_, r)| r.last_seen).map(|(i, _)| i) {
            list.remove(oldest);
        }
    }
    list.push(Request {
        kind: seen.kind.to_string(),
        id: seen.id,
        name: seen.name,
        username: seen.username,
        preview: seen.preview,
        first_seen: now,
        last_seen: now,
        count: 1,
        ignored: false,
        left: false,
    });
    Recorded { new: true, save: true }
}

/// An open invite: only the hash of its code is kept.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub hash: String,
    /// The last 4 characters, so the owner can tell invites apart.
    pub hint: String,
    pub created: i64,
    pub expires: i64,
    /// A reserved redemption can resume after a crash only for the same sender.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redeeming: Option<String>,
}

pub fn hash(code: &str) -> String {
    let digest = Sha256::digest(code.trim().as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// A new code: 12 letters and digits (fits a Telegram start payload and is easy to type).
pub fn new_code() -> Result<String, getrandom::Error> {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect())
}

/// Finds an open invite or a reservation the same sender may resume.
pub fn redemption(invites: &[Invite], code: &str, sender: &str, now: i64) -> Option<usize> {
    let h = hash(code);
    invites
        .iter()
        .position(|i| i.expires > now && i.hash == h && i.redeeming.as_deref().is_none_or(|id| id == sender))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(id: &str) -> Seen {
        Seen { kind: "person", id: id.into(), preview: Some("hi".into()), ..Seen::default() }
    }

    #[test]
    fn records_counts_and_caps_requests() {
        let mut list = Vec::new();
        assert_eq!(record(&mut list, seen("1"), 1000), Recorded { new: true, save: true });
        assert_eq!(record(&mut list, seen("1"), 2000), Recorded { new: false, save: false });
        assert_eq!((list[0].count, list[0].last_seen), (2, 2000));
        // At most NEW_PER_HOUR new ones an hour.
        for i in 0..NEW_PER_HOUR * 2 {
            record(&mut list, seen(&format!("s{i}")), 3000);
        }
        assert_eq!(list.len(), NEW_PER_HOUR);
        // An hour later more come in, and the list never passes MAX_REQUESTS.
        let mut now = 3000;
        for i in 0..MAX_REQUESTS * 2 {
            now += 3600 * 1000 / NEW_PER_HOUR as i64 + 1;
            record(&mut list, seen(&format!("t{i}")), now);
        }
        assert!(list.len() <= MAX_REQUESTS);
    }

    #[test]
    fn previews_are_short_and_plain() {
        assert_eq!(preview("  hi\nthere\u{7}  ").as_deref(), Some("hi there"));
        assert_eq!(preview(&"x".repeat(500)).unwrap().chars().count(), PREVIEW_CHARS + 1);
        assert_eq!(preview("   "), None);
    }

    #[test]
    fn observing_a_group_after_leaving_starts_a_new_grace_period() {
        let group = || Seen { kind: "group", id: "-1".into(), ..Seen::default() };
        let mut list = Vec::new();
        record(&mut list, group(), 1000);
        list[0].left = true;
        assert_eq!(record(&mut list, group(), 2000), Recorded { new: true, save: true });
        assert_eq!(list[0].first_seen, 2000);
        assert!(!list[0].left);
        assert!(!record(&mut list, group(), 3000).new);
    }

    #[test]
    fn an_invite_works_once_and_only_before_it_expires() {
        let code = new_code().unwrap();
        assert_eq!(code.len(), 12);
        let mut invites = vec![
            Invite { hash: hash(&code), hint: code[8..].into(), created: 0, expires: 100, redeeming: None },
            Invite { hash: hash("OLD"), hint: "OLD".into(), created: 0, expires: 10, redeeming: None },
        ];
        assert_eq!(redemption(&invites, "nope", "42", 50), None);
        assert_eq!(redemption(&invites, "OLD", "42", 50), None);
        let at = redemption(&invites, &code, "42", 50).unwrap();
        invites[at].redeeming = Some("42".into());
        assert_eq!(redemption(&invites, &code, "43", 50), None);
        assert_eq!(redemption(&invites, &code, "42", 50), Some(at));
        invites.remove(at);
        assert_eq!(redemption(&invites, &code, "42", 50), None);
    }
}
