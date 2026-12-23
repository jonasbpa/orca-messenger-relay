//! `orca-relay init` writes a starting `relay.toml`; `orca-relay token` prints a token.

use std::path::PathBuf;

use clap::Args;

use crate::setup::{user_config_dir, user_data_dir};

#[derive(Args)]
pub struct InitArgs {
    /// Where to write the file (default: the user config folder).
    #[arg(long)]
    pub path: Option<PathBuf>,
    /// Write the settings of a relay for several bots, still without any: bots and connections
    /// are added in the Orca panel, through the API or by hand.
    #[arg(long, conflicts_with_all = ["bot_name", "webhook_url", "telegram_token", "telegram_users", "whatsapp", "allowed_numbers", "orca_bot_id", "send_dirs"])]
    pub shared: bool,
    /// Folder for the database, inbox and logs (default: the user data folder).
    #[arg(long)]
    pub state_dir: Option<PathBuf>,
    /// Name the relay's own notices use for the bot.
    #[arg(long, default_value = "The bot")]
    pub bot_name: String,
    /// The Orca webhook URL (copy it from the automation's card).
    #[arg(long)]
    pub webhook_url: Option<String>,
    /// Telegram bot token from @BotFather.
    #[arg(long)]
    pub telegram_token: Option<String>,
    /// Telegram user ids allowed to talk to the bot.
    #[arg(long = "telegram-user")]
    pub telegram_users: Vec<String>,
    /// WhatsApp connector: whatsmeow (external, recommended), whatsapp-rust (built in,
    /// experimental on Windows/macOS), baileys (example, needs Node), or none.
    #[arg(long, default_value = "none", value_parser = ["none", "whatsmeow", "whatsapp-rust", "baileys"])]
    pub whatsapp: String,
    /// Phone numbers allowed to talk to the bot on WhatsApp (digits with country code).
    #[arg(long = "allowed-number")]
    pub allowed_numbers: Vec<String>,
    /// Where the API listens.
    #[arg(long, default_value = "127.0.0.1:7780")]
    pub listen: String,
    /// The Orca bot this relay serves (its bot.json id), for the Orca plugin.
    #[arg(long)]
    pub orca_bot_id: Option<String>,
    /// Let the bot send only files it received, uploads, and files in this folder (repeatable;
    /// writes `restrict_files` and `send_dirs`). Without it a bot on this machine sends any file.
    #[arg(long = "send-dir")]
    pub send_dirs: Vec<PathBuf>,
    /// Overwrite an existing file.
    #[arg(long)]
    pub force: bool,
}

/// 32 random bytes as hex (64 characters).
pub fn token() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn quote(s: &str) -> String {
    toml::Value::String(s.to_string()).to_string()
}

fn list(items: &[String]) -> String {
    format!("[{}]", items.iter().map(|i| quote(i)).collect::<Vec<_>>().join(", "))
}

/// The text of a file for several bots. It needs no token: the owner's is made at each start and
/// written to the discovery file.
fn render_shared(state_dir: &str, listen: &str) -> String {
    format!(
        "# orca-relay configuration for several bots. Keep this file private: it holds tokens.\nversion = 2\nstate_dir = {}\n\n[api]\nlisten = {}\n",
        quote(state_dir),
        quote(listen)
    )
}

/// The file's text (secrets included; written with private permissions).
pub fn render(a: &InitArgs, state_dir: &str, api_token: &str) -> String {
    let mut out = String::new();
    out.push_str("# orca-relay configuration. RELAY_* environment variables override these settings.\n");
    out.push_str("# Keep this file private: it holds tokens.\n\n");
    out.push_str(&format!("bot_name = {}\n", quote(&a.bot_name)));
    if let Some(id) = &a.orca_bot_id {
        out.push_str(&format!("orca_bot_id = {}\n", quote(id)));
    }
    out.push_str(&format!("state_dir = {}\n\n", quote(state_dir)));
    out.push_str(&format!("[api]\nlisten = {}\n", quote(&a.listen)));
    out.push_str(&format!("token = {}\n", quote(api_token)));
    if !a.send_dirs.is_empty() {
        let dirs: Vec<String> = a.send_dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect();
        out.push_str(
            "# The bot sends only files it received and files in these folders. Add folders here.\n",
        );
        out.push_str(&format!("restrict_files = true\nsend_dirs = {}\n", list(&dirs)));
    }
    out.push('\n');
    out.push_str("[webhook]\n");
    match &a.webhook_url {
        Some(u) => out.push_str(&format!("url = {}\n", quote(u))),
        None => out.push_str("# url = \"<copy it from the Orca automation card>\"\n"),
    }
    out.push_str("# token = \"<only if the webhook expects a bearer token>\"\n\n");
    out.push_str("[transcription]\n# whisper = \"/path/to/whisper-cli\"\n# model = \"/path/to/ggml-large-v3-turbo.bin\"\nlanguage = \"auto\"\necho = true\n");
    if a.telegram_token.is_some() || !a.telegram_users.is_empty() {
        out.push_str("\n[[connector]]\nid = \"telegram\"\nkind = \"telegram\"\n[connector.settings]\n");
        out.push_str(&format!(
            "token = {}\n",
            quote(a.telegram_token.as_deref().unwrap_or("<bot token from @BotFather>"))
        ));
        out.push_str(&format!("allowed = {}\n", list(&a.telegram_users)));
    }
    let numbers: Vec<String> = a
        .allowed_numbers
        .iter()
        .map(|n| n.chars().filter(char::is_ascii_digit).collect())
        .filter(|n: &String| !n.is_empty())
        .collect();
    let wa = match a.whatsapp.as_str() {
        "whatsmeow" => Some(("external", "command = [\"whatsmeow-connector\"]\n")),
        "whatsapp-rust" => Some(("whatsapp-rust", "")),
        "baileys" => Some(("external", "command = [\"node\", \"connectors/baileys/src/main.js\"]\n")),
        _ => None,
    };
    if let Some((kind, command)) = wa {
        out.push_str(&format!(
            "\n[[connector]]\nid = \"whatsapp\"\nkind = {}\nchannel = \"whatsapp\"\n{command}",
            quote(kind)
        ));
        out.push_str(&format!("[connector.settings]\nallowed = {}\n", list(&numbers)));
        out.push_str("# pairPhone = \"<the secondary number, to pair with a code instead of a QR code>\"\n");
    }
    out
}

pub fn write_private(path: &std::path::Path, text: &str) -> anyhow::Result<()> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)?;
    }
    relay_server::private_file::create(path, text.as_bytes())?;
    Ok(())
}

pub fn init(a: InitArgs) -> anyhow::Result<bool> {
    let path = match &a.path {
        Some(p) => p.clone(),
        None => user_config_dir()
            .ok_or_else(|| anyhow::anyhow!("no user config folder; pass --path"))?
            .join("relay.toml"),
    };
    if path.exists() && !a.force {
        anyhow::bail!("{} exists; pass --force to overwrite it", path.display());
    }
    let state_dir = match &a.state_dir {
        Some(s) => s.clone(),
        None => user_data_dir().ok_or_else(|| anyhow::anyhow!("no user data folder; pass --state-dir"))?,
    };
    let state_dir = state_dir.to_string_lossy();
    let text =
        if a.shared { render_shared(&state_dir, &a.listen) } else { render(&a, &state_dir, &token()?) };
    if a.force && path.exists() {
        relay_server::private_file::replace(&path, text.as_bytes())?;
    } else {
        write_private(&path, &text)?;
    }
    let note = if a.shared { "" } else { " (the API token is in it)" };
    println!("wrote {}{note}", path.display());
    println!("next: fill in what is missing, then `orca-relay doctor` and `orca-relay run`");
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_a_config_the_relay_accepts() {
        let args = InitArgs {
            path: None,
            shared: false,
            state_dir: None,
            bot_name: "Nova \"the\" bot".into(),
            webhook_url: Some("https://example.invalid/hook".into()),
            telegram_token: Some("123:abc".into()),
            telegram_users: vec!["42".into()],
            whatsapp: "whatsmeow".into(),
            allowed_numbers: vec!["+1 555 0100".into()],
            listen: "127.0.0.1:7781".into(),
            orca_bot_id: Some("bot-1".into()),
            send_dirs: Vec::new(),
            force: false,
        };
        let dir = std::env::temp_dir().join(format!("orca-relay-init-{}", std::process::id()));
        let file = dir.join("relay.toml");
        write_private(&file, &render(&args, &dir.join("data").to_string_lossy(), &token().unwrap())).unwrap();
        let config = relay_server::config::load(Some(&file), &Default::default(), &dir).unwrap();
        assert_eq!(config.bot_name, "Nova \"the\" bot");
        assert_eq!(config.orca_bot_id.as_deref(), Some("bot-1"));
        assert_eq!(config.api.listen.port(), 7781);
        assert_eq!(config.connectors.len(), 2);
        assert_eq!(config.connectors[1].allowed(), vec!["15550100"]);
        assert_eq!(config.api.token.as_ref().unwrap().len(), 64);
        assert!(!config.restricted_files());

        let limited = InitArgs { send_dirs: vec![dir.join("bot \"home\"").join("outbox")], ..args };
        let file = dir.join("limited.toml");
        write_private(&file, &render(&limited, &dir.join("data").to_string_lossy(), &token().unwrap()))
            .unwrap();
        let config = relay_server::config::load(Some(&file), &Default::default(), &dir).unwrap();
        assert!(config.restricted_files());
        assert_eq!(config.api.send_dirs, limited.send_dirs);

        let file = dir.join("shared.toml");
        write_private(&file, &render_shared(&dir.join("data").to_string_lossy(), "127.0.0.1:7782")).unwrap();
        let config = relay_server::config::load(Some(&file), &Default::default(), &dir).unwrap();
        assert!(config.central.as_ref().is_some_and(|c| c.bots.is_empty() && c.problems.is_empty()));
        assert_eq!((config.api.listen.port(), config.state_dir), (7782, dir.join("data")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
