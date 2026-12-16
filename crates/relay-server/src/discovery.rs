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
    let tmp = dir.join(format!(".relay-{port}.{}.tmp", std::process::id()));
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut f = options.open(&tmp)?;
        std::io::Write::write_all(&mut f, serde_json::to_string_pretty(value)?.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(path)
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
