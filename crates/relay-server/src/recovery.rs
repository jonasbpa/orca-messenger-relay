//! A relay for several bots that keeps crashing takes every bot down each time. After
//! [`CRASHES`] starts that ended without a stop within [`WITHIN_MS`], the next one opens only
//! the API, with every bot and connection held, and the owner turns them on one by one to find
//! the one that breaks it. A damaged database of the connections is set aside, never deleted.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use relay_store::Store;
use tracing::error;

const CRASHES: usize = 3;
const WITHIN_MS: i64 = 10 * 60 * 1000;
const FILE: &str = "starts.json";

/// Why a part does not run after repeated crashes.
pub(crate) const HELD: &str = "Off because the relay stopped unexpectedly several times. Turn the parts on again one by one: `orca-relay turn-on` lists them.";

/// The parts that wait for the owner.
#[derive(Default)]
pub(crate) struct Held {
    waiting: Mutex<HashSet<(Kind, String)>>,
    released: Mutex<HashSet<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Kind {
    Bot,
    Connection,
}

impl Held {
    pub fn hold(&self, kind: Kind, id: &str) {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner).insert((kind, id.into()));
    }

    pub fn has(&self, kind: Kind, id: &str) -> bool {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner).contains(&(kind, id.into()))
    }

    /// Lets a part run again; `false` when it was not held.
    pub fn release(&self, kind: Kind, id: &str) -> bool {
        let held = self.waiting.lock().unwrap_or_else(PoisonError::into_inner).remove(&(kind, id.into()));
        if held && kind == Kind::Bot {
            self.released.lock().unwrap_or_else(PoisonError::into_inner).insert(id.into());
        }
        held
    }

    /// Whether the owner turned this bot on again in this run.
    pub fn was_released(&self, bot: &str) -> bool {
        self.released.lock().unwrap_or_else(PoisonError::into_inner).contains(bot)
    }
}

/// The starts that did not end with a stop, lately.
fn unfinished(dir: &Path, now: i64) -> Vec<i64> {
    let starts: Vec<i64> = std::fs::read_to_string(dir.join(FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    // Either way: a clock that was set back must not hide the crashes just before.
    starts.into_iter().filter(|at| now.abs_diff(*at) < WITHIN_MS as u64).collect()
}

/// Whether the relay crashed so often lately that it starts with its parts held.
pub(crate) fn keeps_crashing(dir: &Path) -> bool {
    unfinished(dir, relay_core::time::now_ms()).len() >= CRASHES
}

/// Notes a start; [`ended`] takes the note back, as soon as a stop is asked for: what the relay
/// still does then may take longer than whoever asked waits before ending it by force.
pub(crate) fn started(dir: &Path) {
    let now = relay_core::time::now_ms();
    let mut starts = unfinished(dir, now);
    starts.push(now);
    if let Ok(text) = serde_json::to_string(&starts) {
        let _ = std::fs::write(dir.join(FILE), text);
    }
}

pub(crate) fn ended(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(FILE));
}

/// Opens the database of the connections. It holds what can be made again (requests, invites,
/// names, how far Telegram was read), so a damaged one is renamed and a new one takes its place:
/// every bot depends on it.
pub(crate) fn open_connections(path: &Path) -> anyhow::Result<Store> {
    let e = match Store::open(path) {
        Ok(store) => return Ok(store),
        Err(e) if e.is_damaged() => e,
        Err(e) => return Err(e.into()),
    };
    let aside = |name: &Path| {
        let mut to = name.as_os_str().to_owned();
        to.push(format!(".damaged-{}", relay_core::time::now_ms()));
        PathBuf::from(to)
    };
    error!("the database of the connections is damaged ({e}); it is set aside and a new one starts");
    for suffix in ["", "-wal", "-shm"] {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        let file = PathBuf::from(file);
        if file.exists() {
            std::fs::rename(&file, aside(&file))?;
        }
    }
    Ok(Store::open(path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_recent_starts_without_a_stop_count() {
        let dir = std::env::temp_dir().join(format!("relay-recovery-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for _ in 0..CRASHES {
            assert!(!keeps_crashing(&dir));
            started(&dir);
        }
        assert!(keeps_crashing(&dir));
        ended(&dir);
        assert!(!keeps_crashing(&dir));
        let ahead = relay_core::time::now_ms() + 5_000;
        std::fs::write(dir.join(FILE), format!("[{ahead},{ahead},{ahead}]")).unwrap();
        assert!(keeps_crashing(&dir), "the clock was set back since");
        let long_ago = relay_core::time::now_ms() - WITHIN_MS - 1;
        std::fs::write(dir.join(FILE), format!("[{long_ago},{long_ago},{long_ago},{long_ago}]")).unwrap();
        assert!(!keeps_crashing(&dir));
        std::fs::write(dir.join(FILE), "no list").unwrap();
        assert!(!keeps_crashing(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_damaged_database_is_set_aside() {
        let dir = std::env::temp_dir().join(format!("relay-damaged-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("connections.db");
        std::fs::write(&path, "this is no database, only some text".repeat(100)).unwrap();
        let store = open_connections(&path).unwrap();
        store.set_kv("a", "b").unwrap();
        drop(store);
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.iter().any(|n| n.contains(".damaged-")), "{names:?}");
        assert_eq!(open_connections(&path).unwrap().get_kv("a").unwrap().as_deref(), Some("b"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
