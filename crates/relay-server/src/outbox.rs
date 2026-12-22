//! The outbox: batches waiting while the bot has no webhook. A relay that serves an Orca bot
//! (`orca_bot_id`) but has no webhook URL keeps each closed batch here until the webhook is set:
//! the relay then restarts and delivers by webhook. The Orca plugin only shows how many wait. A
//! client with the admin or session token may take a batch itself (`GET /v1/outbox`) and mark it
//! done (`POST /v1/outbox/{id}/done`). Until then the batch's messages stay in the buffer, so a
//! stop keeps them for the next start. A replay may group them into other batches, with other
//! ids, so a client that stopped before marking a batch done can see its messages again.

use std::collections::BTreeMap;
use std::sync::Mutex;

use serde_json::{Value, json};
use tokio::sync::watch;

/// One batch waiting for the plugin.
#[derive(Debug, Clone)]
struct Entry {
    channel: String,
    chat: String,
    at: i64,
    /// The schema-1 webhook body the batch would have been POSTed as.
    payload: Value,
    credentials_rejected: bool,
    done: watch::Sender<bool>,
}

#[derive(Debug, Default)]
pub struct Outbox {
    entries: Mutex<BTreeMap<String, Entry>>,
}

impl Outbox {
    /// Adds a batch (or finds the one already waiting under this id) and returns what tells
    /// when the plugin is done with it.
    pub fn put(
        &self,
        id: &str,
        channel: &str,
        chat: &str,
        at: i64,
        payload: Value,
        credentials_rejected: bool,
    ) -> watch::Receiver<bool> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = entries.get(id) {
            return e.done.subscribe();
        }
        let (done, rx) = watch::channel(false);
        entries.insert(
            id.to_string(),
            Entry { channel: channel.into(), chat: chat.into(), at, payload, done, credentials_rejected },
        );
        rx
    }

    /// Marks a batch done; `false` when no batch has this id (already done, or never here).
    pub fn done(&self, id: &str) -> bool {
        let entry = self.entries.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
        match entry {
            Some(e) => {
                let _ = e.done.send(true);
                true
            }
            None => false,
        }
    }

    /// Forgets a batch the relay stopped waiting for (it stays in the buffer).
    pub fn drop_entry(&self, id: &str) {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    }

    pub fn len(&self) -> usize {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn has_credential_failures(&self) -> bool {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .any(|entry| entry.credentials_rejected)
    }

    /// The waiting batches, oldest first, as `GET /v1/outbox` lists them.
    pub fn list(&self) -> Vec<Value> {
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<(&String, &Entry)> = entries.iter().collect();
        out.sort_by_key(|(id, e)| (e.at, (*id).clone()));
        out.into_iter()
            .map(|(id, e)| {
                json!({
                    "id": id,
                    "channel": e.channel,
                    "chatId": e.chat,
                    "at": relay_core::time::iso_ms(e.at),
                    "payload": e.payload,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_batch_until_it_is_done_once() {
        let o = Outbox::default();
        let mut rx = o.put("b1", "whatsapp", "1555", 2, json!({"text": "hi"}), true);
        let _again = o.put("b1", "whatsapp", "1555", 3, json!({"text": "other"}), false);
        o.put("b0", "telegram", "42", 1, json!({}), false);
        assert!(o.has_credential_failures());
        let list = o.list();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], "b0");
        assert_eq!(list[1]["payload"]["text"], "hi");
        assert!(!*rx.borrow_and_update());
        assert!(o.done("b1"));
        assert!(!o.has_credential_failures());
        assert!(*rx.borrow_and_update());
        assert!(!o.done("b1"));
        o.drop_entry("b0");
        assert!(o.is_empty());
    }
}
