//! Finding and loading the configuration: `--config`, `./relay.toml`, then the user config
//! folder; `RELAY_*` variables from the environment and an optional `.env` file.

use std::path::{Path, PathBuf};

use relay_server::Config;
use relay_server::config::{Env, merge_dotenv, process_env};

use crate::Global;

pub struct Loaded {
    pub config: Config,
    pub file: Option<PathBuf>,
}

/// The user's config folder for orca-relay (`~/.config/orca-relay`, `%APPDATA%\orca-relay`, ...).
pub fn user_config_dir() -> Option<PathBuf> {
    directories::ProjectDirs::from("", "", "orca-relay").map(|d| d.config_dir().to_path_buf())
}

/// The user's data folder for orca-relay (database, inbox, logs).
pub fn user_data_dir() -> Option<PathBuf> {
    directories::ProjectDirs::from("", "", "orca-relay").map(|d| d.data_dir().to_path_buf())
}

/// The environment plus the `.env` file (variables already set win).
pub fn environment(global: &Global) -> Env {
    let mut env = process_env();
    let file = global.env_file.clone().or_else(|| Some(PathBuf::from(".env")).filter(|p| p.is_file()));
    if let Some(text) = file.and_then(|f| std::fs::read_to_string(f).ok()) {
        merge_dotenv(&text, &mut env);
    }
    env
}

pub fn config_file(global: &Global) -> Option<PathBuf> {
    global
        .config
        .clone()
        .or_else(|| Some(PathBuf::from("relay.toml")).filter(|p| p.is_file()))
        .or_else(|| user_config_dir().map(|d| d.join("relay.toml")).filter(|p| p.is_file()))
}

/// The folder relative paths resolve against: the config file's folder (made absolute), or the
/// working directory without a file.
pub fn config_base(file: Option<&Path>, cwd: &Path) -> PathBuf {
    match file.and_then(Path::parent).filter(|p| !p.as_os_str().is_empty()) {
        Some(dir) if dir.is_absolute() => dir.to_path_buf(),
        Some(dir) => cwd.join(dir),
        None => cwd.to_path_buf(),
    }
}

pub fn load(global: &Global) -> Result<Loaded, String> {
    let env = environment(global);
    let file = config_file(global);
    // Relative paths in a config file are relative to that file's folder.
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let base = config_base(file.as_deref(), &cwd);
    let config = relay_server::config::load(file.as_deref(), &env, &base)?;
    Ok(Loaded { config, file })
}

/// `orca-relay config check`.
pub fn check(global: &Global) -> anyhow::Result<bool> {
    match load(global) {
        Ok(loaded) => {
            match &loaded.file {
                Some(f) => eprintln!("configuration: {} (plus RELAY_* variables)", f.display()),
                None => eprintln!("configuration: RELAY_* variables only (no relay.toml found)"),
            }
            println!("{}", serde_json::to_string_pretty(&loaded.config.masked())?);
            Ok(true)
        }
        Err(e) => {
            eprintln!("{e}");
            Ok(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_relative_config_folder_still_gives_absolute_paths() {
        let cwd = std::env::temp_dir().join(format!("orca-relay-setup-{}", std::process::id()));
        let dir = cwd.join("config");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("token.txt"),
            "0123456789abcdef0123456789abcdef
",
        )
        .unwrap();
        std::fs::write(
            dir.join("relay.toml"),
            "state_dir = \"data\"
[api]
token_file = \"token.txt\"
[transcription]
whisper = \"bin/whisper-cli\"
model = \"models/m.bin\"
",
        )
        .unwrap();
        let base = config_base(Some(Path::new("config/relay.toml")), &cwd);
        assert_eq!(base, dir);
        let c =
            relay_server::config::load(Some(&dir.join("relay.toml")), &Default::default(), &base).unwrap();
        assert!(c.inbox_dir.is_absolute(), "{}", c.inbox_dir.display());
        assert_eq!(c.inbox_dir, dir.join("data").join("inbox"));
        assert_eq!(c.api.token.as_deref().map(str::len), Some(32));
        assert!(Path::new(c.transcription.whisper.as_deref().unwrap()).is_absolute());
        assert!(Path::new(c.transcription.model.as_deref().unwrap()).is_absolute());
        assert_eq!(c.transcription.ffmpeg, "ffmpeg");
        let _ = std::fs::remove_dir_all(&cwd);
    }
}
