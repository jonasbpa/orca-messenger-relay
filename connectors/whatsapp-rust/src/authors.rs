//! Who wrote the recent group messages. A reply or reaction in a group has to name the author of
//! the message it is about, and the relay only passes the message's ID.

use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};
use tracing::warn;

/// How many group messages are remembered.
const MAX: usize = 2000;
/// Kept in the connector's state folder, so a restart does not forget them: one line per message,
/// with IDs only, never what it says.
const FILE: &str = "group-authors.jsonl";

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
    /// The file they are kept in, and how many lines it has.
    path: Option<PathBuf>,
    lines: usize,
    warned: bool,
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

fn line(message: &(String, String), author: &Author) -> String {
    format!("{}\n", json!({"chat": message.0, "id": message.1, "author": author.jid, "own": author.own}))
}

fn parse(line: &str) -> Option<((String, String), Author)> {
    let v: Value = serde_json::from_str(line).ok()?;
    let text = |k: &str| v.get(k)?.as_str().filter(|s| !s.is_empty()).map(String::from);
    let own = v.get("own").and_then(Value::as_bool).unwrap_or(false);
    Some(((text("chat")?, text("id")?), Author { jid: text("author")?, own }))
}

/// Opens a file only the relay's user can read.
fn private(append: bool, path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(append).write(true).truncate(!append);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

impl Known {
    fn add(&mut self, message: (String, String), author: Author) {
        if self.by_message.insert(message.clone(), author).is_none() {
            self.order.push_back(message);
        }
        if self.order.len() > MAX
            && let Some(oldest) = self.order.pop_front()
        {
            self.by_message.remove(&oldest);
        }
    }

    fn load(&mut self) -> std::io::Result<()> {
        let Some(path) = &self.path else { return Ok(()) };
        let text = match std::fs::read(path) {
            Ok(b) => String::from_utf8_lossy(&b).into_owned(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        // A line cut short by a crash is skipped.
        for (message, author) in text.lines().filter_map(parse) {
            self.add(message, author);
        }
        self.rewrite()
    }

    fn save(&mut self, line: &str) -> std::io::Result<()> {
        let Some(path) = &self.path else { return Ok(()) };
        if self.lines >= 2 * MAX {
            return self.rewrite();
        }
        private(true, path)?.write_all(line.as_bytes())?;
        self.lines += 1;
        Ok(())
    }

    /// Writes the file anew, without the lines that are out of date.
    fn rewrite(&mut self) -> std::io::Result<()> {
        let Some(path) = &self.path else { return Ok(()) };
        let all: String = self.order.iter().filter_map(|m| Some(line(m, self.by_message.get(m)?))).collect();
        let tmp = path.with_extension("tmp");
        private(false, &tmp)?.write_all(all.as_bytes())?;
        std::fs::rename(&tmp, path)?;
        self.lines = self.order.len();
        Ok(())
    }

    /// The file is only a help for after a restart: when it fails, the memory still works.
    fn check(&mut self, result: std::io::Result<()>) {
        if let Err(e) = result
            && !self.warned
        {
            self.warned = true;
            warn!("whatsapp-rust: could not keep the authors of group messages for after a restart: {e}");
        }
    }
}

impl Authors {
    /// Reads what an earlier run kept in the state folder, and keeps new ones there from now on.
    pub fn open(&self, state_dir: &Path) {
        let Ok(mut known) = self.0.lock() else { return };
        known.path = Some(state_dir.join(FILE));
        let read = known.load();
        known.check(read);
    }

    /// Drops everything: another account may be linked next.
    pub fn forget(&self) {
        let Ok(mut known) = self.0.lock() else { return };
        known.by_message.clear();
        known.order.clear();
        known.lines = 0;
        let removed = match known.path.as_ref().map(std::fs::remove_file) {
            Some(Err(e)) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
        known.check(removed);
    }

    pub fn remember(&self, chat: &str, id: &str, jid: &str, own: bool) {
        if !is_group(chat) || id.is_empty() || id.len() > 128 || jid.is_empty() {
            return;
        }
        let Ok(mut known) = self.0.lock() else { return };
        let message = (chat.to_string(), id.to_string());
        let author = Author { jid: without_device(jid), own };
        if known.by_message.get(&message) == Some(&author) {
            return;
        }
        let line = line(&message, &author);
        known.add(message, author);
        let saved = known.save(&line);
        known.check(saved);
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

    fn opened(dir: &Path) -> Authors {
        let a = Authors::default();
        a.open(dir);
        a
    }

    #[test]
    fn a_restart_does_not_forget_who_wrote_what_and_a_logout_does() {
        let dir = std::env::temp_dir().join(format!("relay-authors-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE);
        let a = opened(&dir);
        a.remember(GROUP, "THEIRS", "99887755:3@lid", false);
        a.remember(GROUP, "OURS", "15550000002@s.whatsapp.net", true);
        // A crash in the middle of a line.
        private(true, &path).unwrap().write_all(b"{\"chat\":\"1203").unwrap();
        let a = opened(&dir);
        assert_eq!(a.of(GROUP, "THEIRS"), Some(Author { jid: "99887755@lid".into(), own: false }));
        assert!(a.of(GROUP, "OURS").unwrap().own);

        for i in 0..2 * MAX + 50 {
            a.remember(GROUP, &format!("N{i}"), "99887755@lid", false);
        }
        assert!(std::fs::read_to_string(&path).unwrap().lines().count() <= 2 * MAX);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let a = opened(&dir);
        assert_eq!(a.0.lock().unwrap().by_message.len(), MAX);
        assert!(a.of(GROUP, &format!("N{}", 2 * MAX + 49)).is_some());
        a.forget();
        assert_eq!(opened(&dir).0.lock().unwrap().by_message.len(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
