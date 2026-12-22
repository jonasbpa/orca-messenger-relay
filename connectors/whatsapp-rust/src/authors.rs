//! Who wrote the recent group messages. A reply or reaction in a group has to name the author of
//! the message it is about, and the relay only passes the message's ID.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

/// How many group messages are remembered.
const MAX: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Author {
    /// The author's JID, without a device.
    pub jid: String,
    /// The bot wrote it.
    pub own: bool,
}

#[derive(Default)]
struct Known {
    by_message: HashMap<(String, String), Author>,
    /// Oldest first.
    order: VecDeque<(String, String)>,
}

#[derive(Default)]
pub struct Authors(Mutex<Known>);

pub fn is_group(chat: &str) -> bool {
    chat.ends_with("@g.us")
}

/// A JID without its device (`1555:3@lid` is `1555@lid`).
fn without_device(jid: &str) -> String {
    match jid.split_once('@') {
        Some((user, server)) => format!("{}@{server}", user.split(':').next().unwrap_or(user)),
        None => jid.into(),
    }
}

impl Authors {
    pub fn remember(&self, chat: &str, id: &str, jid: &str, own: bool) {
        if !is_group(chat) || id.is_empty() || jid.is_empty() {
            return;
        }
        let Ok(mut known) = self.0.lock() else { return };
        let message = (chat.to_string(), id.to_string());
        let author = Author { jid: without_device(jid), own };
        if known.by_message.insert(message.clone(), author).is_none() {
            known.order.push_back(message);
        }
        if known.order.len() > MAX
            && let Some(oldest) = known.order.pop_front()
        {
            known.by_message.remove(&oldest);
        }
    }

    /// The author of a message; the other side of a direct chat is the chat itself.
    pub fn of(&self, chat: &str, id: &str) -> Option<Author> {
        if !is_group(chat) {
            return Some(Author { jid: without_device(chat), own: false });
        }
        self.0.lock().ok()?.by_message.get(&(chat.to_string(), id.to_string())).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GROUP: &str = "120363000000000000@g.us";

    #[test]
    fn remembers_the_recent_group_messages_only() {
        let a = Authors::default();
        a.remember(GROUP, "M1", "99887755:3@lid", false);
        a.remember(GROUP, "M2", "15550000002@s.whatsapp.net", true);
        assert_eq!(a.of(GROUP, "M1"), Some(Author { jid: "99887755@lid".into(), own: false }));
        assert!(a.of(GROUP, "M2").unwrap().own);
        assert_eq!(a.of("15551234567@s.whatsapp.net", "X").unwrap().jid, "15551234567@s.whatsapp.net");
        for i in 0..MAX {
            a.remember(GROUP, &format!("N{i}"), "99887755@lid", false);
        }
        assert_eq!(a.of(GROUP, "M1"), None);
        assert_eq!(a.0.lock().unwrap().by_message.len(), MAX);
    }
}
