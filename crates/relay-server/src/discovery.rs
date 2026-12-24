//! The discovery file: while it runs, the relay describes itself in a private file of the
//! user's data folder (`instances/relay-<port>.json`), with its URL and a session token made at
//! start. The Orca plugin and `orca-relay mcp` on the same machine read it, so they reach the
//! relay without anyone typing a URL or a token. The file is removed when the relay stops; one
//! left by a crash names a process that no longer answers.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::core::Core;

/// The file of the relay listening on `port`.
pub fn file_for(dir: &Path, port: u16) -> PathBuf {
    dir.join(format!("relay-{port}.json"))
}

/// A path as people write it: Windows' canonical form starts with `\\?\`, which other
/// programs (the Orca plugin) do not expect.
fn plain(p: &Path) -> String {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => rest.to_string(),
        _ => s.into_owned(),
    }
}

/// What the file holds.
pub fn describe(core: &Core, url: &str) -> Value {
    let c = &core.config;
    json!({
        "version": crate::core::VERSION,
        "pid": std::process::id(),
        "url": url,
        "token": core.session_token,
        "bootId": core.boot_id,
        "botName": c.bot_name,
        "orcaBotId": c.orca_bot_id,
        "configFile": c.file.as_ref().map(|f| plain(&std::fs::canonicalize(f).unwrap_or_else(|_| f.clone()))),
        "stateDir": c.state_dir,
        "startedAt": relay_core::time::iso_ms(relay_core::time::now_ms()),
    })
}

/// Writes the file through a private temporary file next to it.
pub fn write(dir: &Path, port: u16, value: &Value) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = file_for(dir, port);
    crate::private_file::replace(&path, &serde_json::to_vec_pretty(value)?)?;
    Ok(path)
}

/// The discovery file a running relay keeps.
#[derive(Debug, Clone)]
pub struct Written {
    pub path: PathBuf,
    pub url: String,
}

/// The file of a relay that serves several bots. Older programs read only `relay-<port>.json`:
/// they know one bot per relay, and would link this one to a single bot or use a key of another.
pub const SHARED: &str = "shared.json";

/// What the file of a relay for several bots holds: the owner's session token and a key for
/// each bot, which opens that bot's own calls only.
fn describe_shared(core: &Core, url: &str) -> Value {
    let c = &core.config;
    let bots: Vec<Value> =
        core.bots.all().iter().map(|b| json!({"id": b.id, "name": b.name, "token": b.key})).collect();
    json!({
        "version": crate::core::VERSION,
        "pid": std::process::id(),
        "url": url,
        "token": core.session_token,
        "bootId": core.boot_id,
        "bots": bots,
        "configFile": c.file.as_ref().map(|f| plain(&std::fs::canonicalize(f).unwrap_or_else(|_| f.clone()))),
        "stateDir": c.state_dir,
        "startedAt": relay_core::time::iso_ms(relay_core::time::now_ms()),
    })
}

/// The file of the old address of a bot that moved to a relay for several. Tools of a chat that
/// was open then read it: it holds that bot's key and nothing else of the relay. `movedTo` tells
/// newer programs that this is no relay of its own.
pub(crate) fn describe_door(core: &Core, id: &str, name: &str, key: &str, at: std::net::SocketAddr) -> Value {
    json!({
        "version": crate::core::VERSION,
        "pid": std::process::id(),
        "url": format!("http://{at}"),
        "token": key,
        "bootId": core.boot_id,
        "botName": name,
        "orcaBotId": id,
        "movedTo": SHARED,
        "startedAt": relay_core::time::iso_ms(relay_core::time::now_ms()),
    })
}

impl Core {
    /// Writes the discovery file of this relay and remembers it.
    pub(crate) fn announce_in(&self, dir: &Path, port: u16, url: &str) -> std::io::Result<PathBuf> {
        let path = if self.central() {
            std::fs::create_dir_all(dir)?;
            let path = dir.join(SHARED);
            crate::private_file::replace(&path, &serde_json::to_vec_pretty(&describe_shared(self, url))?)?;
            path
        } else {
            write(dir, port, &describe(self, url))?
        };
        if let Ok(mut w) = self.discovery.lock() {
            *w = Some(Written { path: path.clone(), url: url.into() });
        }
        Ok(path)
    }

    /// Writes the file again after the bots changed (their tools find their keys there).
    pub(crate) fn announce(&self) {
        let Some(w) = self.discovery.lock().ok().and_then(|w| w.clone()) else { return };
        let written = serde_json::to_vec_pretty(&describe_shared(self, &w.url))
            .map_err(std::io::Error::from)
            .and_then(|text| crate::private_file::replace(&w.path, &text));
        if let Err(e) = written {
            tracing::warn!("could not write the discovery file: {e}");
        }
        crate::moves::announce_doors(self);
    }

    /// The folder with the keys of the relays on this computer.
    pub(crate) fn discovery_dir(&self) -> Option<PathBuf> {
        self.discovery.lock().ok()?.as_ref()?.path.parent().map(Path::to_path_buf)
    }
}

/// Removes the file if it is still this process's (another relay may have taken the port).
pub fn remove(path: &Path) {
    let ours = std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("pid").and_then(Value::as_u64))
        == Some(u64::from(std::process::id()));
    if ours {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_removes_only_its_own_file() {
        let dir = std::env::temp_dir().join(format!("relay-discovery-{}", std::process::id()));
        let path = write(&dir, 7799, &json!({"pid": std::process::id(), "token": "t"})).unwrap();
        assert_eq!(path, file_for(&dir, 7799));
        let read: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(read["token"], "t");
        remove(&path);
        assert!(!path.exists());
        // Another process's file stays.
        let other = write(&dir, 7798, &json!({"pid": 1})).unwrap();
        remove(&other);
        assert!(other.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
