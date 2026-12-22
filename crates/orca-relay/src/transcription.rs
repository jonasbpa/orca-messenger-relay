//! `orca-relay transcription`: shows or changes the voice note transcription of a relay running
//! on this computer. It finds the relay of a bot in the discovery files (as `orca-relay mcp`
//! does) and uses the session token written there, so an agent of the relay's own user can set
//! transcription up end to end without a token or the Orca panel.

use std::path::PathBuf;
use std::time::Duration;

use clap::{Args, Subcommand};
use serde_json::{Value, json};

use crate::mcp::{Found, bot_id, instances, pick};
use crate::setup;

#[derive(Args)]
pub struct TranscriptionArgs {
    /// The Orca bot whose relay to use (its id; default: the bot.json of the current folder,
    /// else the only relay running).
    #[arg(long, global = true)]
    pub bot: Option<String>,
    #[command(subcommand)]
    pub action: Option<Action>,
}

#[derive(Subcommand)]
pub enum Action {
    /// Print the transcription status as JSON (the default).
    Status,
    /// Change the setup, restart the relay and print the new status. Exits 1 if `--enable` was
    /// asked and transcription is still not ready.
    Set(SetArgs),
}

#[derive(Args, Default)]
pub struct SetArgs {
    /// Absolute path of the ffmpeg executable.
    #[arg(long)]
    pub ffmpeg: Option<PathBuf>,
    /// Absolute path of whisper.cpp's whisper-cli executable.
    #[arg(long)]
    pub whisper: Option<PathBuf>,
    /// Absolute path of a GGML Whisper model (ggml-*.bin).
    #[arg(long)]
    pub model: Option<PathBuf>,
    /// Spoken language: auto, or a Whisper language code such as en or pt.
    #[arg(long)]
    pub language: Option<String>,
    /// Turn transcription on (the relay checks FFmpeg, whisper-cli and the model first).
    #[arg(long, conflicts_with = "disable")]
    pub enable: bool,
    /// Turn transcription off (paths and language are kept).
    #[arg(long)]
    pub disable: bool,
}

/// The body of `PUT /v1/settings` for these flags.
pub fn edit_body(a: &SetArgs) -> anyhow::Result<Value> {
    let mut t = serde_json::Map::new();
    for (key, path) in [("ffmpeg", &a.ffmpeg), ("whisper", &a.whisper), ("model", &a.model)] {
        if let Some(p) = path {
            if !p.is_absolute() {
                anyhow::bail!("--{key}: give an absolute path");
            }
            t.insert(key.into(), json!(p.to_string_lossy()));
        }
    }
    if let Some(l) = &a.language {
        t.insert("language".into(), json!(l.trim()));
    }
    if a.enable {
        t.insert("enabled".into(), json!(true));
    } else if a.disable {
        t.insert("enabled".into(), json!(false));
    }
    if t.is_empty() {
        anyhow::bail!(
            "nothing to change: give --ffmpeg, --whisper, --model, --language, --enable or --disable"
        );
    }
    Ok(json!({ "transcription": t }))
}

fn http() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()?)
}

fn find(bot: Option<&str>) -> anyhow::Result<Found> {
    let dir = setup::discovery_dir().ok_or_else(|| anyhow::anyhow!("no user data folder"))?;
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    choose(&instances(&dir), bot, bot_id(&cwd).as_deref())
}

/// The relay to change. A bot named with `--bot` must be the one the relay is linked to: this
/// command restarts the relay, so it never falls back to another (or an unlinked) relay.
fn choose(found: &[Found], explicit: Option<&str>, folder: Option<&str>) -> anyhow::Result<Found> {
    match explicit {
        Some(bot) => found.iter().find(|f| f.orca_bot_id.as_deref() == Some(bot)).cloned().ok_or_else(|| {
            anyhow::anyhow!("no orca-relay on this computer is linked to bot {bot}: link one in Orca's Messenger Relay panel")
        }),
        None => pick(found, folder).map_err(|e| anyhow::anyhow!(e)),
    }
}

async fn current(relay: &Found) -> anyhow::Result<Value> {
    let http = verified_http(relay).await?;
    let res = http
        .get(format!("{}/v1/connectors", relay.url))
        .bearer_auth(&relay.token)
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("the relay at {} does not answer", relay.url))?;
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        anyhow::bail!("{}", error_of(&body, status));
    }
    body.get("transcription")
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("this relay is too old for transcription setup: update it first"))
}

async fn verified_http(relay: &Found) -> anyhow::Result<reqwest::Client> {
    let http = http()?;
    if !crate::mcp::verify_instance(&http, relay).await {
        anyhow::bail!("the relay's discovery file does not match the running process");
    }
    Ok(http)
}

fn error_of(body: &Value, status: reqwest::StatusCode) -> String {
    body.get("error").and_then(Value::as_str).map_or_else(|| format!("HTTP {status}"), String::from)
}

/// Waits for the relay to come back after the restart an edit asks for: a new session token
/// in its discovery file at the same address.
async fn restarted(before: &Found, bot: Option<&str>) -> anyhow::Result<Found> {
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if let Ok(now) = find(bot)
            && now.url == before.url
            && now.token != before.token
            && current(&now).await.is_ok()
        {
            return Ok(now);
        }
    }
    anyhow::bail!("the relay did not come back within a minute; check `orca-relay status` and its log")
}

pub async fn transcription(args: TranscriptionArgs) -> anyhow::Result<bool> {
    let bot = args.bot.as_deref();
    let relay = find(bot)?;
    match args.action.unwrap_or(Action::Status) {
        Action::Status => {
            println!("{}", serde_json::to_string_pretty(&current(&relay).await?)?);
            Ok(true)
        }
        Action::Set(set) => {
            let body = edit_body(&set)?;
            let res = verified_http(&relay)
                .await?
                .put(format!("{}/v1/settings", relay.url))
                .bearer_auth(&relay.token)
                .json(&body)
                .send()
                .await
                .map_err(|_| anyhow::anyhow!("the relay at {} does not answer", relay.url))?;
            let status = res.status();
            let answer: Value = res.json().await.unwrap_or(Value::Null);
            if !status.is_success() {
                anyhow::bail!("{}", error_of(&answer, status));
            }
            let after = restarted(&relay, bot.or(relay.orca_bot_id.as_deref())).await?;
            let view = current(&after).await?;
            println!("{}", serde_json::to_string_pretty(&view)?);
            Ok(!set.enable || view.get("ready").and_then(Value::as_bool) == Some(true))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn abs(p: &str) -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(format!("C:\\tools\\{p}"))
        } else {
            PathBuf::from(format!("/opt/{p}"))
        }
    }

    #[test]
    fn builds_the_settings_edit_from_flags() {
        let a = SetArgs {
            ffmpeg: Some(abs("ffmpeg")),
            whisper: Some(abs("whisper-cli")),
            model: Some(abs("ggml-base.bin")),
            language: Some(" pt ".into()),
            enable: true,
            disable: false,
        };
        let body = edit_body(&a).unwrap();
        let t = &body["transcription"];
        assert_eq!(t["enabled"], json!(true));
        assert_eq!(t["language"], json!("pt"));
        assert_eq!(t["model"], json!(abs("ggml-base.bin").to_string_lossy()));
        assert_eq!(
            edit_body(&SetArgs { disable: true, ..SetArgs::default() }).unwrap()["transcription"],
            json!({"enabled": false})
        );
    }

    #[test]
    fn a_named_bot_only_matches_its_own_relay() {
        let relay = |bot: Option<&str>, port: u16| Found {
            url: format!("http://127.0.0.1:{port}"),
            token: "t".into(),
            orca_bot_id: bot.map(String::from),
            bot_name: None,
            boot_id: None,
            pid: 42,
        };
        let unlinked = [relay(None, 7780)];
        assert!(choose(&unlinked, Some("bot-1"), None).is_err());
        assert_eq!(choose(&unlinked, None, None).unwrap().url, "http://127.0.0.1:7780");
        let two = [relay(Some("bot-2"), 7780), relay(Some("bot-1"), 7781)];
        assert_eq!(choose(&two, Some("bot-1"), Some("bot-2")).unwrap().url, "http://127.0.0.1:7781");
        assert!(choose(&two, Some("bot-3"), None).is_err());
        assert_eq!(choose(&two, None, Some("bot-2")).unwrap().url, "http://127.0.0.1:7780");
    }

    #[test]
    fn refuses_relative_paths_and_empty_edits() {
        assert!(edit_body(&SetArgs::default()).is_err());
        let relative = SetArgs { model: Some(PathBuf::from("models/ggml-base.bin")), ..SetArgs::default() };
        assert!(edit_body(&relative).unwrap_err().to_string().contains("absolute"));
    }
}
