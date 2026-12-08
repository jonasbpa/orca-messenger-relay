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

pub fn load(global: &Global) -> Result<Loaded, String> {
    let env = environment(global);
    let file = config_file(global);
    // Relative paths in a config file are relative to that file's folder.
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let base = file
        .as_deref()
        .and_then(Path::parent)
        .filter(|p| !p.as_os_str().is_empty())
        .map_or(cwd, Path::to_path_buf);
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
