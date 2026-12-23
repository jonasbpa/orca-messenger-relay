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

/// Where running relays write their discovery file (`ORCA_RELAY_DISCOVERY_DIR`, else
/// `instances` in the user data folder); the Orca plugin reads the same folder.
pub fn discovery_dir() -> Option<PathBuf> {
    std::env::var_os("ORCA_RELAY_DISCOVERY_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| user_data_dir().map(|d| d.join("instances")))
}

/// The `.env` file to read: the one given, none with `--no-env-file`, else `<cwd>/.env` when
/// it exists. The installed service passes this same choice explicitly.
pub fn env_file_choice(global: &Global, cwd: &Path) -> Option<PathBuf> {
    if global.no_env_file {
        return None;
    }
    match &global.env_file {
        Some(f) => Some(cwd.join(f)),
        None => Some(cwd.join(".env")).filter(|p| p.is_file()),
    }
}

/// The environment plus the `.env` file (variables already set win).
pub fn environment(global: &Global) -> Env {
    let mut env = process_env();
    let cwd = std::env::current_dir().unwrap_or_default();
    if let Some(text) = env_file_choice(global, &cwd).and_then(|f| std::fs::read_to_string(f).ok()) {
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
    let file = config_file(global);
    // Existing managed service registrations already pass --no-env-file and an explicit
    // config in this directory. They can keep running with the same registration on update.
    let managed = global.no_env_file && global.config.as_deref().is_some_and(managed_config);
    let env = if managed { Env::new() } else { environment(global) };
    // Relative paths in a config file are relative to that file's folder.
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let base = config_base(file.as_deref(), &cwd);
    let config = relay_server::config::load(file.as_deref(), &env, &base)?;
    Ok(Loaded { config, file })
}

fn managed_config(file: &Path) -> bool {
    let Some(root) = user_config_dir() else { return false };
    let bots = root.join("bots");
    file.file_name().is_some_and(|name| name == "relay.toml")
        && file.parent().and_then(Path::parent).is_some_and(|parent| {
            parent == bots
                || (parent.canonicalize().ok().zip(bots.canonicalize().ok()).is_some_and(|(a, b)| a == b))
        })
}

/// `orca-relay config check`.
pub fn check(global: &Global) -> anyhow::Result<bool> {
    match load(global) {
        Ok(loaded) => {
            match &loaded.file {
                Some(f) if loaded.config.central.is_some() => eprintln!("configuration: {}", f.display()),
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

#[cfg(test)]
mod env_file_tests {
    use super::*;

    #[test]
    fn no_env_file_means_none_even_when_the_folder_has_one() {
        let dir = std::env::temp_dir().join(format!("orca-relay-envfile-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".env"), "RELAY_PORT=7790\n").unwrap();
        let implicit = Global::default();
        assert_eq!(env_file_choice(&implicit, &dir), Some(dir.join(".env")));
        let none = Global { no_env_file: true, ..Global::default() };
        assert_eq!(env_file_choice(&none, &dir), None);
        let explicit = Global { env_file: Some(PathBuf::from("other.env")), ..Global::default() };
        assert_eq!(env_file_choice(&explicit, &dir), Some(dir.join("other.env")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
