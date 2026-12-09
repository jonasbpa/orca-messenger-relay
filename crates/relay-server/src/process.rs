//! Helper programs (ffmpeg, whisper.cpp, external connectors): finding them and keeping the
//! relay's secrets out of their environment.

use std::path::{Path, PathBuf};

/// Variables never passed to child processes.
pub const SECRETS: &[&str] = relay_connector::SECRET_ENV;

/// Removes the relay's secrets from a command's environment.
pub fn without_secrets(cmd: &mut tokio::process::Command) {
    for key in SECRETS {
        cmd.env_remove(key);
    }
}

/// The same for the command-line tools the CLI runs (Task Scheduler, systemctl, launchctl).
pub fn without_secrets_std(cmd: &mut std::process::Command) -> &mut std::process::Command {
    for key in SECRETS {
        cmd.env_remove(key);
    }
    cmd
}

/// Full path of a command found on PATH (with PATHEXT on Windows).
pub fn find_on_path(command: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".into());
        std::iter::once(String::new()).chain(pathext.split(';').map(|e| e.to_ascii_lowercase())).collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(&path) {
        for ext in &exts {
            let candidate = dir.join(format!("{command}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Which executable to run for a helper tool, and why it is not the configured one.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PickedBin {
    pub bin: Option<PathBuf>,
    /// Set when the configured path was not used (missing, so PATH was tried).
    pub note: Option<String>,
}

/// Picks a helper tool: the configured path when it exists, otherwise `fallback` on PATH (a
/// package manager upgrade can move a tool to a new folder). A bare configured name is looked
/// up on PATH as is.
pub fn pick_bin(
    name: &str,
    configured: Option<&str>,
    fallback: &str,
    exists: impl Fn(&Path) -> bool,
    on_path: impl Fn(&str) -> Option<PathBuf>,
) -> PickedBin {
    if let Some(c) = configured.filter(|c| !c.contains(['/', '\\'])) {
        return match on_path(c) {
            Some(found) => PickedBin { bin: Some(found), note: None },
            None => PickedBin { bin: None, note: Some(format!("{name} \"{c}\" is not on PATH")) },
        };
    }
    if let Some(c) = configured.filter(|c| exists(Path::new(c))) {
        return PickedBin { bin: Some(PathBuf::from(c)), note: None };
    }
    let found = on_path(fallback);
    match (configured, found) {
        (None, Some(f)) => PickedBin { bin: Some(f), note: None },
        (None, None) => {
            PickedBin { bin: None, note: Some(format!("{name} is not configured and not on PATH")) }
        }
        (Some(c), Some(f)) => {
            let note = format!("{name} not found at {c}; using {} from PATH", f.display());
            PickedBin { bin: Some(f), note: Some(note) }
        }
        (Some(c), None) => {
            PickedBin { bin: None, note: Some(format!("{name} not found at {c} nor on PATH")) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_line_helpers_drop_the_secrets_too() {
        let mut cmd = std::process::Command::new("schtasks");
        cmd.env("RELAY_WEBHOOK_SIGNING_KEY", "x").env("KEEP", "1");
        without_secrets_std(&mut cmd);
        let envs: Vec<_> =
            cmd.get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.is_some())).collect();
        for key in SECRETS {
            assert!(envs.contains(&(key.to_string(), false)), "{key} is not removed");
        }
        assert!(envs.contains(&("KEEP".to_string(), true)));
    }

    #[test]
    fn picks_configured_then_path() {
        let exists = |p: &Path| p == Path::new("/opt/ffmpeg");
        let on_path = |c: &str| (c == "ffmpeg").then(|| PathBuf::from("/usr/bin/ffmpeg"));
        assert_eq!(
            pick_bin("ffmpeg", Some("/opt/ffmpeg"), "ffmpeg", exists, on_path).bin,
            Some("/opt/ffmpeg".into())
        );
        let moved = pick_bin("ffmpeg", Some("/old/ffmpeg"), "ffmpeg", exists, on_path);
        assert_eq!(moved.bin, Some("/usr/bin/ffmpeg".into()));
        assert!(moved.note.unwrap().contains("not found at /old/ffmpeg"));
        assert_eq!(
            pick_bin("ffmpeg", Some("ffmpeg"), "ffmpeg", exists, on_path).bin,
            Some("/usr/bin/ffmpeg".into())
        );
        assert!(
            pick_bin("whisper", None, "whisper-cli", exists, on_path)
                .note
                .unwrap()
                .contains("not configured")
        );
        assert!(
            pick_bin("whisper", Some("/x/w"), "whisper-cli", exists, on_path)
                .note
                .unwrap()
                .contains("nor on PATH")
        );
    }
}
