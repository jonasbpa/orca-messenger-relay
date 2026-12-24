//! Configuration: an optional `relay.toml`, overridden by `RELAY_*` environment variables. Every
//! variable of the TypeScript relay keeps its name and meaning, so an existing `.env` works.
//! Secrets can also come from files (`*_file` keys, `RELAY_*_FILE` variables).

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Map, Value, json};

/// How long the bot name, labels and tokens may be.
pub(crate) const MIN_TOKEN: usize = 32;

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    /// The folder relative paths resolve against (the config file's, or the working folder);
    /// external connector commands too.
    pub base_dir: PathBuf,
    pub bot_name: String,
    /// The Orca bot this relay serves (the `id` of its `bot.json`), set by the Orca plugin when
    /// it links the relay, so the plugin finds the relay of a bot by itself.
    pub orca_bot_id: Option<String>,
    pub state_dir: PathBuf,
    pub inbox_dir: PathBuf,
    pub database: PathBuf,
    pub api: ApiConfig,
    pub webhook: WebhookConfig,
    pub debounce: DebounceConfig,
    pub transcription: TranscriptionConfig,
    /// Label of the answer-all button when a send asks for one without its own label.
    pub all_label: String,
    pub connectors: Vec<ConnectorConfig>,
    /// Settings that are no longer used (logged at start).
    pub ignored: Vec<String>,
    /// The `relay.toml` this configuration was read from (none: environment only). The
    /// connector endpoints of the API write it.
    pub file: Option<PathBuf>,
    /// Ids of connectors whose settings come (partly) from `RELAY_*` variables: editing them in
    /// the file would not take effect, so the API leaves them alone.
    pub env_managed: Vec<String>,
    /// The `RELAY_*` variables of settings the API edits (connectors, transcript echo, debounce),
    /// so an edit is checked with them and refused where a variable decides.
    pub managed_env: ManagedEnv,
    /// The bots of a relay that serves several (`version = 2`, see `central.rs`). `None`: this
    /// file describes one bot, and the settings above are its own.
    pub central: Option<crate::central::Central>,
}

/// The environment variables of settings the API edits. They can hold a bot token: the debug
/// form shows only their names.
#[derive(Clone, Default, PartialEq)]
pub struct ManagedEnv(pub Env);

impl std::fmt::Debug for ManagedEnv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut keys: Vec<&String> = self.0.keys().collect();
        keys.sort();
        f.debug_tuple("ManagedEnv").field(&keys).finish()
    }
}

/// What one bot's part of the relay runs with (`bot.rs`): its webhook, its files and how it
/// treats messages.
#[derive(Debug, Clone, PartialEq)]
pub struct BotConfig {
    /// Names the bot inside the relay: its Orca bot id (empty for the only bot of a file that
    /// links none).
    pub id: String,
    /// The bot's name in the relay's own notices.
    pub name: String,
    /// The bot's own API token, besides the key the relay makes for it at each start.
    pub token: Option<String>,
    /// Names this bot uses for connections whose own name another of its connections has, by
    /// connection id.
    pub channels: std::collections::BTreeMap<String, String>,
    pub orca_bot_id: Option<String>,
    pub state_dir: PathBuf,
    pub inbox_dir: PathBuf,
    pub database: PathBuf,
    pub webhook: WebhookConfig,
    pub debounce: DebounceConfig,
    pub transcription: TranscriptionConfig,
    pub all_label: String,
    pub public_url: Option<String>,
    pub send_dirs: Vec<PathBuf>,
    pub restricted_files: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ApiConfig {
    pub listen: SocketAddr,
    /// Bearer token of the bot (send, react, typing, history, files). Unset: the API refuses all.
    pub token: Option<String>,
    /// Bearer token for admin endpoints (status, pairing); `token` works too when unset.
    pub admin_token: Option<String>,
    pub allow_non_loopback: bool,
    /// Base URL the bot reaches the relay at (remote setups): attachments get a download `url`.
    pub public_url: Option<String>,
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
    /// Folders on the relay's machine a bot may send files from when files are restricted
    /// (besides uploads and the inbox). Without the restriction any path works.
    pub send_dirs: Vec<PathBuf>,
    /// Whether bots may send only uploads, received files and `send_dirs`. The Orca plugin turns
    /// it on for the relays it sets up. `None`: restricted when the API is off loopback or `public_url` is set.
    pub restrict_files: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebhookConfig {
    pub url: Option<String>,
    pub token: Option<String>,
    /// Standard Webhooks signing secret (`whsec_...`): when set, every call is signed. Kept
    /// decoded, and its debug form never shows it.
    pub signing_key: Option<crate::signing::SigningKey>,
    /// Value written for the bot in `quoted.from` and history `from` (`bot`).
    pub bot_label: String,
    /// Value written for the relay's own messages in history `from` (`relay`).
    pub relay_label: String,
    /// First wait before a batch refused with `401` or `403` is tried again (not a setting).
    pub rejected_retry: std::time::Duration,
}

impl WebhookConfig {
    /// What the webhook body and the history show for a stored sender value (`bot`, `relay`, `owner`).
    pub fn label(&self, from: &str) -> String {
        match from {
            "bot" => self.bot_label.clone(),
            "relay" => self.relay_label.clone(),
            other => other.to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DebounceConfig {
    pub quiet_ms: u64,
    pub max_wait_ms: u64,
    pub answer_quiet_ms: u64,
    pub answer_max_wait_ms: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptionConfig {
    /// Missing in legacy configs, which keep trying to transcribe.
    pub enabled: Option<bool>,
    pub ffmpeg: String,
    pub whisper: Option<String>,
    pub model: Option<String>,
    pub language: String,
    /// Echo each voice note's transcript (or a failure notice) back to the owner.
    pub echo: bool,
}

impl TranscriptionConfig {
    pub fn enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ConnectorConfig {
    /// Instance id (`telegram`, `whatsapp`, ...).
    pub id: String,
    /// `telegram`, `whatsapp-rust` (built in) or `external`.
    pub kind: String,
    /// The webhook `channel` this connector serves (defaults to the id).
    pub channel: String,
    /// External connectors: the program and its arguments.
    pub command: Vec<String>,
    /// The name the owner sees, from the manifest they approved.
    pub name: Option<String>,
    /// The folder of a connector added from one (its manifest is in it).
    pub folder: Option<PathBuf>,
    /// The digest of what the owner approved to run (`custom.rs`). Without one the command was
    /// written here by hand, and runs as it is.
    pub approved: Option<String>,
    /// Settings that hold a secret, besides those the relay knows of.
    pub secrets: Vec<String>,
    pub settings: Value,
    pub enabled: bool,
    /// The platform it serves, for one whose kind does not say it (`[[connection]]` only).
    pub platform: Option<String>,
    /// Which bot answers where (`[[connection]]` only). `None`: the relay has one bot, which
    /// answers everywhere the settings allow.
    pub route: Option<Route>,
}

/// Which bot answers in the chats of a connection.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Route {
    /// The bot of the private chats; `None`: nobody answers there.
    pub bot: Option<String>,
    pub groups: Vec<GroupRoute>,
    /// A group of the file could not be told apart (its id cannot be read), so any group that is
    /// not listed may be the one that was meant: nobody writes there and none is left.
    pub unclear: bool,
}

/// One group: whose it is and what is read there.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GroupRoute {
    pub id: String,
    pub bot: Option<String>,
    pub mode: GroupMode,
    pub anyone: bool,
    /// Its entry has a mistake, so whose it is stays open: until that is corrected no bot
    /// writes there, unlike in a group that has no bot on purpose.
    pub closed: bool,
}

impl Route {
    pub fn group(&self, chat: &str) -> Option<&GroupRoute> {
        self.groups.iter().find(|g| g.id == chat)
    }

    /// The bots that answer somewhere on the connection, the one of the private chats first.
    pub fn bots(&self) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        for id in self.bot.iter().chain(self.groups.iter().filter_map(|g| g.bot.as_ref())) {
            if !out.contains(&id.as_str()) {
                out.push(id);
            }
        }
        out
    }
}

/// Whether the bot takes part in group chats, and how (`settings.groups`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum GroupMode {
    /// Group messages are dropped (the default, as before groups existed).
    #[default]
    Off,
    /// Only messages that mention the bot or reply to it.
    Mentions,
    /// Every message of an allowed group.
    All,
}

impl GroupMode {
    pub fn parse(v: &str) -> Option<Self> {
        match v {
            "off" => Some(Self::Off),
            "mentions" => Some(Self::Mentions),
            "all" => Some(Self::All),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Mentions => "mentions",
            Self::All => "all",
        }
    }
}

/// A connector's group settings: `groups`, `allowedGroups` and `groupSenders`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GroupPolicy {
    pub mode: GroupMode,
    /// Group chat ids the bot takes part in; others are never forwarded.
    pub allowed: Vec<String>,
    /// `groupSenders = "anyone"`: every member of an allowed group may talk to the bot, not only
    /// the senders in `allowed`.
    pub anyone: bool,
}

/// A list setting given as an array or a comma-separated string.
fn setting_list(v: Option<&Value>) -> Vec<String> {
    let list: Vec<String> = match v {
        Some(Value::String(s)) => s.split(',').map(|s| s.trim().to_string()).collect(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| match v {
                Value::String(s) => s.trim().to_string(),
                other => other.to_string(),
            })
            .collect(),
        _ => Vec::new(),
    };
    list.into_iter().filter(|s| !s.is_empty()).collect()
}

impl ConnectorConfig {
    /// The group settings (invalid values were refused when the configuration loaded).
    pub fn groups(&self) -> GroupPolicy {
        let s = &self.settings;
        GroupPolicy {
            mode: s.get("groups").and_then(Value::as_str).and_then(GroupMode::parse).unwrap_or_default(),
            allowed: setting_list(s.get("allowedGroups")),
            anyone: s.get("groupSenders").and_then(Value::as_str) == Some("anyone"),
        }
    }

    /// The platform behind the connection. In a file for one bot the channel name says it, as
    /// it always did; with several bots two WhatsApp numbers have different names.
    pub fn platform(&self) -> &str {
        if self.route.is_none() {
            return &self.channel;
        }
        match (&self.platform, self.kind.as_str()) {
            (Some(p), _) => p,
            (None, "telegram") => "telegram",
            (None, "whatsapp-rust") => "whatsapp",
            (None, _) if self.runs_whatsmeow() => "whatsapp",
            (None, _) => &self.channel,
        }
    }

    /// Whether its program is the relay's own WhatsApp connector.
    pub fn runs_whatsmeow(&self) -> bool {
        self.command.first().is_some_and(|p| {
            let name = Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            name.trim_end_matches(".exe") == "whatsmeow-connector"
        })
    }

    /// Sender ids the relay accepts from this connector (checked again after the connector).
    pub fn allowed(&self) -> Vec<String> {
        let digits_only = self.platform() == "whatsapp";
        let normalize = |s: &str| {
            let s = s.trim();
            if digits_only { s.chars().filter(char::is_ascii_digit).collect() } else { s.to_string() }
        };
        let list: Vec<String> = match self.settings.get("allowed") {
            Some(Value::String(s)) => s.split(',').map(normalize).collect(),
            Some(Value::Array(a)) => a
                .iter()
                .map(|v| match v {
                    Value::String(s) => normalize(s),
                    other => normalize(&other.to_string()),
                })
                .collect(),
            _ => Vec::new(),
        };
        list.into_iter().filter(|s| !s.is_empty()).collect()
    }
}

// -- file format ----------------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct FileConfig {
    bot_name: Option<String>,
    orca_bot_id: Option<String>,
    state_dir: Option<String>,
    inbox_dir: Option<String>,
    database: Option<String>,
    api: FileApi,
    webhook: FileWebhook,
    debounce: FileDebounce,
    transcription: FileTranscription,
    questions: FileQuestions,
    #[serde(rename = "connector")]
    connectors: Vec<FileConnector>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct FileApi {
    listen: Option<String>,
    pub(crate) token: Option<String>,
    pub(crate) token_file: Option<String>,
    admin_token: Option<String>,
    admin_token_file: Option<String>,
    allow_non_loopback: Option<bool>,
    public_url: Option<String>,
    tls_cert: Option<String>,
    tls_key: Option<String>,
    pub(crate) send_dirs: Vec<String>,
    pub(crate) restrict_files: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct FileWebhook {
    url: Option<String>,
    token: Option<String>,
    token_file: Option<String>,
    signing_key: Option<String>,
    signing_key_file: Option<String>,
    bot_label: Option<String>,
    relay_label: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct FileDebounce {
    quiet_ms: Option<u64>,
    max_wait_ms: Option<u64>,
    answer_quiet_ms: Option<u64>,
    answer_max_wait_ms: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct FileTranscription {
    enabled: Option<bool>,
    ffmpeg: Option<String>,
    whisper: Option<String>,
    model: Option<String>,
    language: Option<String>,
    echo: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct FileQuestions {
    pub(crate) all_label: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct FileConnector {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) channel: Option<String>,
    pub(crate) command: Vec<String>,
    pub(crate) name: Option<String>,
    pub(crate) folder: Option<String>,
    pub(crate) approved: Option<String>,
    pub(crate) secrets: Vec<String>,
    pub(crate) enabled: Option<bool>,
    pub(crate) settings: Option<toml::Table>,
}

// -- loading ----------------------------------------------------------------------------------------

/// Environment lookup (the real one, or a map in tests).
pub type Env = HashMap<String, String>;

pub fn process_env() -> Env {
    std::env::vars().collect()
}

pub(crate) struct Errors(pub(crate) Vec<String>);

impl Errors {
    pub(crate) fn add(&mut self, key: &str, message: impl std::fmt::Display) {
        self.0.push(format!("{key}: {message}"));
    }
}

fn env_str(env: &Env, key: &str) -> Option<String> {
    env.get(key).map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// A secret from `KEY`, or from the file named by `KEY_FILE`.
fn env_secret(env: &Env, key: &str, base: &Path, errors: &mut Errors) -> Option<String> {
    if let Some(v) = env_str(env, key) {
        return Some(v);
    }
    let file = env_str(env, &format!("{key}_FILE"))?;
    read_secret(&absolute(base, &file).to_string_lossy())
        .map_err(|e| errors.add(&format!("{key}_FILE"), e))
        .ok()
}

/// A helper program: a bare name stays a name (looked up on PATH), a relative path becomes
/// relative to the configuration's folder.
fn tool_path(base: &Path, v: String) -> String {
    if v.contains(['/', '\\']) { absolute(base, &v).to_string_lossy().into_owned() } else { v }
}

fn read_secret(path: &str) -> Result<String, String> {
    std::fs::read_to_string(path)
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("cannot read {path}: {e}"))
}

/// true/false, 1/0, yes/no, on/off; empty means unset.
fn parse_flag(v: &str) -> Option<bool> {
    match v.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" | "y" | "enabled" => Some(true),
        "false" | "0" | "no" | "off" | "n" | "disabled" => Some(false),
        _ => None,
    }
}

fn env_flag(env: &Env, key: &str, errors: &mut Errors) -> Option<bool> {
    let v = env_str(env, key)?;
    parse_flag(&v).or_else(|| {
        errors.add(key, "expected true or false");
        None
    })
}

fn env_ms(env: &Env, key: &str, errors: &mut Errors) -> Option<u64> {
    let v = env_str(env, key)?;
    v.parse::<u64>().map_err(|_| errors.add(key, "expected a non-negative integer (milliseconds)")).ok()
}

pub(crate) fn absolute(base: &Path, p: &str) -> PathBuf {
    let p = Path::new(p);
    if p.is_absolute() { p.to_path_buf() } else { base.join(p) }
}

fn is_loopback(addr: &SocketAddr) -> bool {
    addr.ip().is_loopback()
}

fn valid_url(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
}

/// A parser's message without what it quotes, which can be a secret's value.
pub(crate) fn without_values(text: &str) -> String {
    let mut message = String::new();
    let mut quoted = false;
    for c in text.chars() {
        match c {
            '"' | '`' => {
                if !quoted && !message.ends_with('…') {
                    message.push('…');
                }
                quoted = !quoted;
            }
            _ if !quoted => message.push(c),
            _ => {}
        }
    }
    message
}

/// A TOML parse error by its place only: the parser's own text quotes the offending line (a
/// pasted token or signing key), and its message can quote a value.
pub(crate) fn toml_error(text: &str, e: &toml::de::Error) -> String {
    let message = without_values(e.message());
    match e.span() {
        Some(span) => {
            let before = text.get(..span.start).unwrap_or(text);
            let line = before.matches('\n').count() + 1;
            let column = before.rsplit('\n').next().map_or(0, |l| l.chars().count()) + 1;
            format!("{} at line {line}, column {column}", message.trim())
        }
        None => message.trim().to_string(),
    }
}

/// Reads `relay.toml` (if given) and the environment into a validated configuration. Relative
/// paths resolve against `cwd`. Errors name every invalid setting.
pub fn load(file: Option<&Path>, env: &Env, cwd: &Path) -> Result<Config, String> {
    match file {
        Some(path) => {
            let text =
                std::fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
            parse(&text, path, env, cwd)
        }
        None => build(FileConfig::default(), None, env, cwd),
    }
}

/// [`load`] for the text of `file` (the API checks an edit before it writes it).
pub fn parse(text: &str, file: &Path, env: &Env, cwd: &Path) -> Result<Config, String> {
    if let Some(table) = crate::central::is_central(text)? {
        return crate::central::parse(table, file, env, cwd);
    }
    let fc: FileConfig =
        toml::from_str(text).map_err(|e| format!("invalid {}: {}", file.display(), toml_error(text, &e)))?;
    build(fc, Some(file), env, cwd)
}

/// A secret given in the file, or read from the file it names.
pub(crate) fn file_secret(
    cwd: &Path,
    inline: Option<String>,
    file: Option<String>,
    key: &str,
    errors: &mut Errors,
) -> Option<String> {
    inline.or_else(|| {
        file.and_then(|f| {
            read_secret(&absolute(cwd, &f).to_string_lossy()).map_err(|e| errors.add(key, e)).ok()
        })
    })
}

pub(crate) fn api_config(file: FileApi, env: &Env, cwd: &Path, errors: &mut Errors) -> ApiConfig {
    let host = env_str(env, "RELAY_HOST");
    let port = env_str(env, "RELAY_PORT");
    let listen = match (file.listen, host, port) {
        (listen, None, None) => listen.unwrap_or_else(|| "127.0.0.1:7780".into()),
        (listen, host, port) => {
            let from_file: Option<SocketAddr> = listen.as_deref().and_then(|l| l.parse().ok());
            let host = host.unwrap_or_else(|| from_file.map_or("127.0.0.1".into(), |a| a.ip().to_string()));
            let port = port.unwrap_or_else(|| from_file.map_or("7780".into(), |a| a.port().to_string()));
            let host = if host == "localhost" { "127.0.0.1".to_string() } else { host };
            if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") }
        }
    };
    let listen: SocketAddr = listen.parse().unwrap_or_else(|_| {
        errors.add("RELAY_HOST/RELAY_PORT", format!("invalid listen address {listen}"));
        SocketAddr::from(([127, 0, 0, 1], 7780))
    });
    let allow_non_loopback =
        env_flag(env, "RELAY_ALLOW_NON_LOOPBACK", errors).or(file.allow_non_loopback).unwrap_or(false);
    let tls_cert = env_str(env, "RELAY_TLS_CERT").or(file.tls_cert).map(|p| absolute(cwd, &p));
    let tls_key = env_str(env, "RELAY_TLS_KEY").or(file.tls_key).map(|p| absolute(cwd, &p));
    if tls_cert.is_some() != tls_key.is_some() {
        errors.add("RELAY_TLS_CERT/RELAY_TLS_KEY", "give both the certificate and the key");
    }
    if !is_loopback(&listen) && !allow_non_loopback {
        errors.add(
            "RELAY_HOST",
            "must be a loopback address (set RELAY_ALLOW_NON_LOOPBACK=true to listen on a private network)",
        );
    }
    let token = env_secret(env, "RELAY_API_TOKEN", cwd, errors)
        .or_else(|| file_secret(cwd, file.token, file.token_file, "api.token_file", errors));
    let admin_token = env_secret(env, "RELAY_ADMIN_TOKEN", cwd, errors).or_else(|| {
        file_secret(cwd, file.admin_token, file.admin_token_file, "api.admin_token_file", errors)
    });
    for (key, t) in [("RELAY_API_TOKEN", &token), ("RELAY_ADMIN_TOKEN", &admin_token)] {
        if t.as_ref().is_some_and(|t| t.len() < MIN_TOKEN) {
            errors.add(key, format!("must be at least {MIN_TOKEN} characters"));
        }
    }
    let public_url =
        env_str(env, "RELAY_PUBLIC_URL").or(file.public_url).map(|u| u.trim_end_matches('/').to_string());
    if public_url.as_deref().is_some_and(|u| !valid_url(u)) {
        errors.add("RELAY_PUBLIC_URL", "must be an http(s) URL");
    }

    let restrict_files = env_flag(env, "RELAY_RESTRICT_FILES", errors).or(file.restrict_files);
    let send_dirs: Vec<PathBuf> = match env.get("RELAY_SEND_DIRS").filter(|v| !v.trim().is_empty()) {
        Some(v) => std::env::split_paths(v).map(|p| absolute(cwd, &p.to_string_lossy())).collect(),
        None => file.send_dirs.iter().map(|p| absolute(cwd, p)).collect(),
    };
    ApiConfig {
        listen,
        token,
        admin_token,
        allow_non_loopback,
        public_url,
        tls_cert,
        tls_key,
        send_dirs,
        restrict_files,
    }
}

pub(crate) fn webhook_config(file: FileWebhook, env: &Env, cwd: &Path, errors: &mut Errors) -> WebhookConfig {
    let url = env_str(env, "RELAY_WEBHOOK_URL").or(file.url);
    if url.as_deref().is_some_and(|u| !valid_url(u)) {
        errors.add("RELAY_WEBHOOK_URL", "must be an http(s) URL");
    }
    let token = env_secret(env, "RELAY_WEBHOOK_TOKEN", cwd, errors)
        .or_else(|| file_secret(cwd, file.token, file.token_file, "webhook.token_file", errors));
    let signing_key = env_secret(env, "RELAY_WEBHOOK_SIGNING_KEY", cwd, errors).or_else(|| {
        file_secret(cwd, file.signing_key, file.signing_key_file, "webhook.signing_key_file", errors)
    });
    let signing_key = signing_key.as_deref().map(crate::signing::SigningKey::parse);
    if let Some(Err(e)) = &signing_key {
        // Name where the bad secret came from.
        let from_env = ["RELAY_WEBHOOK_SIGNING_KEY", "RELAY_WEBHOOK_SIGNING_KEY_FILE"]
            .iter()
            .any(|k| env_str(env, k).is_some());
        errors.add(if from_env { "RELAY_WEBHOOK_SIGNING_KEY" } else { "webhook.signing_key" }, e.clone());
    }
    let signing_key = signing_key.and_then(Result::ok);
    let label = |key: &str, file: Option<String>, default: &str, errors: &mut Errors| {
        let v = env_str(env, key).or(file).unwrap_or_else(|| default.into());
        if v.is_empty() || v.len() > 64 {
            errors.add(key, "must be 1-64 characters");
        }
        v
    };
    let bot_label = label("RELAY_WEBHOOK_BOT_LABEL", file.bot_label, "bot", errors);
    let relay_label = label("RELAY_WEBHOOK_RELAY_LABEL", file.relay_label, "relay", errors);
    WebhookConfig {
        url,
        token,
        signing_key,
        bot_label,
        relay_label,
        rejected_retry: std::time::Duration::from_secs(60),
    }
}

/// The cap of a batch is never shorter than the quiet time.
pub(crate) fn debounce_config(file: FileDebounce, env: &Env, errors: &mut Errors) -> DebounceConfig {
    let quiet_ms = env_ms(env, "RELAY_DEBOUNCE_MS", errors).or(file.quiet_ms).unwrap_or(8_000);
    let max_wait_ms =
        env_ms(env, "RELAY_DEBOUNCE_MAX_WAIT_MS", errors).or(file.max_wait_ms).unwrap_or(30_000);
    let answer_quiet_ms =
        env_ms(env, "RELAY_ANSWER_DEBOUNCE_MS", errors).or(file.answer_quiet_ms).unwrap_or(3_000);
    let answer_max_wait_ms = env_ms(env, "RELAY_ANSWER_DEBOUNCE_MAX_WAIT_MS", errors)
        .or(file.answer_max_wait_ms)
        .unwrap_or(10_000);
    DebounceConfig {
        quiet_ms,
        max_wait_ms: max_wait_ms.max(quiet_ms),
        answer_quiet_ms,
        answer_max_wait_ms: answer_max_wait_ms.max(answer_quiet_ms),
    }
}

pub(crate) fn transcription_config(
    file: FileTranscription,
    env: &Env,
    cwd: &Path,
    errors: &mut Errors,
) -> TranscriptionConfig {
    TranscriptionConfig {
        enabled: env_flag(env, "RELAY_TRANSCRIPTION_ENABLED", errors).or(file.enabled),
        ffmpeg: tool_path(
            cwd,
            env_str(env, "RELAY_FFMPEG_BIN").or(file.ffmpeg).unwrap_or_else(|| "ffmpeg".into()),
        ),
        whisper: env_str(env, "RELAY_WHISPER_BIN").or(file.whisper).map(|v| tool_path(cwd, v)),
        model: env_str(env, "RELAY_WHISPER_MODEL")
            .or(file.model)
            .map(|v| absolute(cwd, &v).to_string_lossy().into_owned()),
        language: env_str(env, "RELAY_WHISPER_LANG").or(file.language).unwrap_or_else(|| "auto".into()),
        echo: env_flag(env, "RELAY_TRANSCRIPT_ECHO", errors).or(file.echo).unwrap_or(true),
    }
}

/// One connector of the file; `at` names it in errors.
pub(crate) fn connector_config(c: FileConnector, at: &str, errors: &mut Errors) -> ConnectorConfig {
    if c.id.is_empty() || !c.id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_') {
        errors.add(&format!("{at}.id"), "must be letters, digits, - or _");
    }
    if !matches!(c.kind.as_str(), "telegram" | "whatsapp-rust" | "external") {
        errors.add(&format!("{at}.kind"), "must be telegram, whatsapp-rust or external");
    }
    if c.kind == "external" && c.command.is_empty() {
        errors.add(&format!("{at}.command"), "an external connector needs a command");
    }
    let settings =
        c.settings.map(|t| serde_json::to_value(t).unwrap_or(Value::Null)).unwrap_or_else(|| json!({}));
    if let Some(g) = settings.get("groups")
        && g.as_str().and_then(GroupMode::parse).is_none()
    {
        errors.add(&format!("{at}.settings.groups"), "must be off, mentions or all");
    }
    if let Some(g) = settings.get("groupSenders")
        && !matches!(g.as_str(), Some("allowed" | "anyone"))
    {
        errors.add(&format!("{at}.settings.groupSenders"), "must be allowed or anyone");
    }
    ConnectorConfig {
        channel: c.channel.unwrap_or_else(|| default_channel(&c.kind, &c.id)),
        id: c.id,
        kind: c.kind,
        command: c.command,
        name: c.name,
        folder: c.folder.map(PathBuf::from),
        approved: c.approved,
        secrets: c.secrets,
        settings,
        enabled: c.enabled.unwrap_or(true),
        platform: None,
        route: None,
    }
}

fn build(fc: FileConfig, file: Option<&Path>, env: &Env, cwd: &Path) -> Result<Config, String> {
    let mut errors = Errors(Vec::new());
    let mut ignored = Vec::new();

    let bot_name = env_str(env, "RELAY_BOT_NAME").or(fc.bot_name).unwrap_or_else(|| "The bot".into());
    let bot_name = bot_name.trim().to_string();
    if bot_name.is_empty() || bot_name.chars().count() > 64 {
        errors.add("RELAY_BOT_NAME", "must be 1-64 characters");
    }

    let orca_bot_id = fc.orca_bot_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if orca_bot_id.as_ref().is_some_and(|id| id.len() > 128 || id.chars().any(char::is_control)) {
        errors.add("orca_bot_id", "must be 1-128 printable characters");
    }

    let state_dir =
        absolute(cwd, &env_str(env, "RELAY_STATE_DIR").or(fc.state_dir).unwrap_or_else(|| "data".into()));
    let inbox_dir = env_str(env, "RELAY_INBOX_DIR")
        .or(fc.inbox_dir)
        .map_or_else(|| state_dir.join("inbox"), |p| absolute(cwd, &p));
    let database = env_str(env, "RELAY_DATABASE")
        .or(fc.database)
        .map_or_else(|| state_dir.join("relay.db"), |p| absolute(&state_dir, &p));

    let api = api_config(fc.api, env, cwd, &mut errors);
    let webhook = webhook_config(fc.webhook, env, cwd, &mut errors);
    let debounce = debounce_config(fc.debounce, env, &mut errors);
    let transcription = transcription_config(fc.transcription, env, cwd, &mut errors);
    let all_label = env_str(env, "RELAY_TELEGRAM_ALL_LABEL")
        .or(fc.questions.all_label)
        .unwrap_or_else(|| relay_core::questions::DEFAULT_ALL_LABEL.into());
    if all_label.is_empty() || all_label.chars().count() > 60 {
        errors.add("RELAY_TELEGRAM_ALL_LABEL", "must be 1-60 characters");
    }

    // Connectors from the file.
    let mut connectors: Vec<ConnectorConfig> = Vec::new();
    for (i, c) in fc.connectors.into_iter().enumerate() {
        connectors.push(connector_config(c, &format!("connector[{i}]"), &mut errors));
    }

    apply_telegram_env(env, cwd, &mut connectors, &mut errors);
    apply_whatsapp_env(env, &mut connectors, &mut errors);
    let env_managed = env_managed(env, &connectors);

    let mut seen = std::collections::HashSet::new();
    for c in connectors.iter().filter(|c| c.enabled) {
        if !seen.insert(c.channel.clone()) {
            errors.add("connector", format!("two enabled connectors serve the channel {}", c.channel));
        }
    }
    // Ids name each connector's storage and route its events: they must differ too, ignoring
    // case (they name folders, and Windows and macOS file systems ignore case).
    let mut ids = std::collections::HashSet::new();
    for c in &connectors {
        if !ids.insert(c.id.to_lowercase()) {
            errors.add("connector", format!("two connectors have the id {}", c.id));
        }
    }

    for key in ["RELAY_BRIDGE_URL", "RELAY_BRIDGE_TOKEN", "RELAY_BRIDGE_ADDR", "RELAY_BRIDGE_INBOUND_URL"] {
        if env_str(env, key).is_some() {
            ignored.push(format!("{key} (wa-bridge is now a connector the relay starts itself)"));
        }
    }

    if !errors.0.is_empty() {
        return Err(format!("Invalid configuration:\n  {}", errors.0.join("\n  ")));
    }
    Ok(Config {
        base_dir: cwd.to_path_buf(),
        bot_name,
        orca_bot_id,
        state_dir,
        inbox_dir,
        database,
        api,
        webhook,
        debounce,
        transcription,
        all_label,
        connectors,
        ignored,
        file: file.map(Path::to_path_buf),
        env_managed,
        managed_env: ManagedEnv(
            env.iter()
                .filter(|(k, _)| {
                    TELEGRAM_ENV.contains(&k.as_str())
                        || WHATSAPP_ENV.contains(&k.as_str())
                        || BEHAVIOR_ENV.contains(&k.as_str())
                })
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        ),
        central: None,
    })
}

/// Variables that configure the Telegram connector, and the WhatsApp one.
const TELEGRAM_ENV: [&str; 4] = [
    "RELAY_TELEGRAM_BOT_TOKEN",
    "RELAY_TELEGRAM_BOT_TOKEN_FILE",
    "RELAY_TELEGRAM_ALLOWED_USERS",
    "RELAY_TELEGRAM_API_URL",
];
/// Variables of the relay-wide settings the API edits (`PUT /v1/settings`).
pub const BEHAVIOR_ENV: [&str; 13] = [
    "RELAY_TRANSCRIPTION_ENABLED",
    "RELAY_FFMPEG_BIN",
    "RELAY_WHISPER_BIN",
    "RELAY_WHISPER_MODEL",
    "RELAY_WHISPER_LANG",
    "RELAY_TRANSCRIPT_ECHO",
    "RELAY_DEBOUNCE_MS",
    "RELAY_BOT_NAME",
    "RELAY_WEBHOOK_URL",
    "RELAY_WEBHOOK_TOKEN",
    "RELAY_WEBHOOK_TOKEN_FILE",
    "RELAY_WEBHOOK_SIGNING_KEY",
    "RELAY_WEBHOOK_SIGNING_KEY_FILE",
];
const WHATSAPP_ENV: [&str; 4] =
    ["RELAY_WHATSAPP_ENABLED", "RELAY_ALLOWED_NUMBERS", "RELAY_WHATSAPP_CONNECTOR", "RELAY_WA_DB"];

/// Connectors the environment configures (see `Config::env_managed`).
fn env_managed(env: &Env, connectors: &[ConnectorConfig]) -> Vec<String> {
    let set = |keys: &[&str]| keys.iter().any(|k| env_str(env, k).is_some());
    let telegram = set(&TELEGRAM_ENV);
    let whatsapp = set(&WHATSAPP_ENV);
    connectors
        .iter()
        .filter(|c| (telegram && c.kind == "telegram") || (whatsapp && c.channel == "whatsapp"))
        .map(|c| c.id.clone())
        .collect()
}

pub(crate) fn default_channel(kind: &str, id: &str) -> String {
    match kind {
        "telegram" => "telegram".into(),
        "whatsapp-rust" => "whatsapp".into(),
        _ => id.into(),
    }
}

fn settings_mut(c: &mut ConnectorConfig) -> &mut Map<String, Value> {
    if !c.settings.is_object() {
        c.settings = json!({});
    }
    c.settings.as_object_mut().expect("settings is an object")
}

/// `RELAY_TELEGRAM_*`: configure (or create) the Telegram connector.
fn apply_telegram_env(env: &Env, cwd: &Path, connectors: &mut Vec<ConnectorConfig>, errors: &mut Errors) {
    let token = env_secret(env, "RELAY_TELEGRAM_BOT_TOKEN", cwd, errors);
    let users = env_str(env, "RELAY_TELEGRAM_ALLOWED_USERS");
    let api_url = env_str(env, "RELAY_TELEGRAM_API_URL");
    if let Some(u) = &api_url
        && !valid_url(u)
    {
        errors.add("RELAY_TELEGRAM_API_URL", "must be an http(s) URL");
    }
    let existing = connectors.iter().position(|c| c.kind == "telegram");
    if existing.is_none() && token.is_none() {
        return;
    }
    let index = existing.unwrap_or_else(|| {
        connectors.push(ConnectorConfig {
            id: "telegram".into(),
            kind: "telegram".into(),
            channel: "telegram".into(),
            command: Vec::new(),
            settings: json!({}),
            enabled: true,
            ..Default::default()
        });
        connectors.len() - 1
    });
    let s = settings_mut(&mut connectors[index]);
    if let Some(t) = token {
        s.insert("token".into(), Value::String(t));
    }
    if let Some(u) = users {
        let ids: Vec<Value> = u
            .split(',')
            .map(str::trim)
            .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
            .map(|v| Value::String(v.into()))
            .collect();
        s.insert("allowed".into(), Value::Array(ids));
    }
    if let Some(u) = api_url {
        s.insert("apiUrl".into(), Value::String(u.trim_end_matches('/').into()));
    }
    if !s.get("token").is_some_and(|t| t.as_str().is_some_and(|t| !t.is_empty())) {
        errors.add("RELAY_TELEGRAM_BOT_TOKEN", "the telegram connector needs a bot token");
    }
}

/// `RELAY_WHATSAPP_ENABLED` / `RELAY_ALLOWED_NUMBERS`: configure (or create) the WhatsApp
/// connector (the whatsmeow connector unless `RELAY_WHATSAPP_CONNECTOR` says otherwise).
fn apply_whatsapp_env(env: &Env, connectors: &mut Vec<ConnectorConfig>, errors: &mut Errors) {
    let enabled = env_flag(env, "RELAY_WHATSAPP_ENABLED", errors);
    let numbers: Option<Vec<String>> = env_str(env, "RELAY_ALLOWED_NUMBERS").map(|raw| {
        raw.split(',')
            .map(|n| n.chars().filter(char::is_ascii_digit).collect::<String>())
            .filter(|n| !n.is_empty())
            .collect()
    });
    let existing = connectors.iter().position(|c| c.channel == "whatsapp");
    if enabled == Some(false) {
        if let Some(i) = existing {
            connectors[i].enabled = false;
        }
        return;
    }
    if existing.is_none() && numbers.as_ref().is_none_or(Vec::is_empty) {
        if enabled == Some(true) {
            errors.add(
                "RELAY_ALLOWED_NUMBERS",
                "must list at least one phone number while WhatsApp is enabled",
            );
        }
        return;
    }
    let index = existing.unwrap_or_else(|| {
        let (kind, command) = match env_str(env, "RELAY_WHATSAPP_CONNECTOR").as_deref() {
            Some("whatsapp-rust") => ("whatsapp-rust", Vec::new()),
            Some("whatsmeow") | None => ("external", vec!["whatsmeow-connector".to_string()]),
            Some(other) => ("external", other.split_whitespace().map(String::from).collect()),
        };
        connectors.push(ConnectorConfig {
            id: "whatsapp".into(),
            kind: kind.into(),
            channel: "whatsapp".into(),
            command,
            settings: json!({}),
            enabled: true,
            ..Default::default()
        });
        connectors.len() - 1
    });
    let c = &mut connectors[index];
    // A connector from the file keeps its own `enabled` unless the variable says otherwise.
    if enabled == Some(true) {
        c.enabled = true;
    }
    let s = settings_mut(c);
    if let Some(n) = numbers {
        s.insert("allowed".into(), Value::Array(n.into_iter().map(Value::String).collect()));
    }
    if let Some(db) = env_str(env, "RELAY_WA_DB") {
        s.insert("db".into(), Value::String(db));
    }
}

impl Config {
    /// The bots this relay serves.
    pub fn bots(&self) -> Vec<BotConfig> {
        match &self.central {
            Some(c) => c.bots.clone(),
            None => vec![self.bot()],
        }
    }

    /// The bot a file without bots of its own describes.
    pub(crate) fn bot(&self) -> BotConfig {
        BotConfig {
            id: self.orca_bot_id.clone().unwrap_or_default(),
            name: self.bot_name.clone(),
            token: self.api.token.clone(),
            channels: Default::default(),
            orca_bot_id: self.orca_bot_id.clone(),
            state_dir: self.state_dir.clone(),
            inbox_dir: self.inbox_dir.clone(),
            database: self.database.clone(),
            webhook: self.webhook.clone(),
            debounce: self.debounce,
            transcription: self.transcription.clone(),
            all_label: self.all_label.clone(),
            public_url: self.api.public_url.clone(),
            send_dirs: self.api.send_dirs.clone(),
            restricted_files: self.restricted_files(),
        }
    }

    /// The webhook label for a stored sender value (`bot`, `relay`, `owner`).
    pub fn label(&self, from: &str) -> String {
        self.webhook.label(from)
    }

    /// Whether the API is served on a loopback address.
    pub fn loopback(&self) -> bool {
        is_loopback(&self.api.listen)
    }

    /// Whether bots may send only uploads, received files and `api.send_dirs`. Bots on other
    /// machines are expected when the API listens off loopback or when `public_url` is set (a
    /// reverse proxy or a tunnel in front of a loopback relay); `api.restrict_files` decides
    /// explicitly.
    pub fn restricted_files(&self) -> bool {
        self.api.restrict_files.unwrap_or(!self.loopback() || self.api.public_url.is_some())
    }

    /// Effective configuration with secrets masked (`orca-relay config check`).
    pub fn masked(&self) -> Value {
        let mask = |s: &Option<String>| s.as_ref().map(|_| "********");
        let connectors: Vec<Value> = self
            .connectors
            .iter()
            .map(|c| {
                // Settings and arguments can hold anything a connector needs, secrets included:
                // only the allowlist is shown, and the program without its arguments.
                let mut settings = c.settings.clone();
                if let Some(obj) = settings.as_object_mut() {
                    for (k, v) in obj.iter_mut() {
                        if k != "allowed" {
                            *v = json!("********");
                        }
                    }
                }
                let command = match c.command.split_first() {
                    Some((program, [])) => json!([program]),
                    Some((program, args)) => json!([program, format!("({} argument(s) hidden)", args.len())]),
                    None => json!([]),
                };
                let mut out = json!({"id": c.id, "kind": c.kind, "channel": c.channel, "command": command, "enabled": c.enabled, "settings": settings});
                if let Some(route) = &c.route {
                    out["bot"] = json!(route.bot);
                    let groups = route.groups.iter().map(|g| json!({"id": g.id, "bot": g.bot}));
                    out["groups"] = groups.collect();
                }
                out
            })
            .collect();
        let mut out = json!({
            "botName": self.bot_name,
            "orcaBotId": self.orca_bot_id,
            "stateDir": self.state_dir,
            "inboxDir": self.inbox_dir,
            "database": self.database,
            "api": {
                "listen": self.api.listen.to_string(),
                "token": mask(&self.api.token),
                "adminToken": mask(&self.api.admin_token),
                "allowNonLoopback": self.api.allow_non_loopback,
                "publicUrl": self.api.public_url,
                "restrictFiles": self.restricted_files(),
                "tls": self.api.tls_cert.is_some(),
            },
            "webhook": {
                "url": self.webhook.url.as_ref().map(|_| "(set)"),
                "token": mask(&self.webhook.token),
                "signingKey": self.webhook.signing_key.as_ref().map(|_| "********"),
                "botLabel": self.webhook.bot_label,
                "relayLabel": self.webhook.relay_label,
            },
            "debounce": {
                "quietMs": self.debounce.quiet_ms,
                "maxWaitMs": self.debounce.max_wait_ms,
                "answerQuietMs": self.debounce.answer_quiet_ms,
                "answerMaxWaitMs": self.debounce.answer_max_wait_ms,
            },
            "transcription": {
                "enabled": self.transcription.enabled(),
                "ffmpeg": self.transcription.ffmpeg,
                "whisper": self.transcription.whisper,
                "model": self.transcription.model,
                "language": self.transcription.language,
                "echo": self.transcription.echo,
            },
            "allLabel": self.all_label,
            "connectors": connectors,
        });
        if let Some(central) = &self.central {
            // What each bot has for itself is shown with it; at the top it would mean nothing.
            for key in ["botName", "orcaBotId", "webhook", "debounce", "allLabel"] {
                out.as_object_mut().map(|o| o.remove(key));
            }
            if let Some(api) = out["api"].as_object_mut() {
                api.remove("token");
                api.remove("restrictFiles");
            }
            let bots = central.bots.iter().map(|b| {
                json!({
                    "id": b.id,
                    "name": b.name,
                    "stateDir": b.state_dir,
                    "inboxDir": b.inbox_dir,
                    "database": b.database,
                    "sendDirs": b.send_dirs,
                    "token": mask(&b.token),
                    "webhook": {
                        "url": b.webhook.url.as_ref().map(|_| "(set)"),
                        "token": mask(&b.webhook.token),
                        "signingKey": b.webhook.signing_key.as_ref().map(|_| "********"),
                    },
                    "quietMs": b.debounce.quiet_ms,
                    "transcription": b.transcription.enabled(),
                    "channels": b.channels,
                })
            });
            out["bots"] = bots.collect();
            out["problems"] = json!(central.problems);
        }
        out
    }
}

/// Reads `KEY=VALUE` lines of a `.env` file (comments, `export`, single or double quotes) into
/// the environment map, without overriding variables that are already set.
pub fn merge_dotenv(text: &str, env: &mut Env) {
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else { continue };
        let key = key.trim();
        if key.is_empty() || env.contains_key(key) {
            continue;
        }
        let value = value.trim();
        let value = if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value[1..value.len() - 1].to_string()
        } else {
            // Unquoted: a ` #` starts a comment.
            value.split(" #").next().unwrap_or("").trim().to_string()
        };
        env.insert(key.to_string(), value);
    }
}

/// Whether an IP is a loopback address (exported for `doctor`).
pub fn ip_is_loopback(ip: IpAddr) -> bool {
    ip.is_loopback()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    fn cwd() -> PathBuf {
        std::env::temp_dir()
    }

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn defaults_match_the_typescript_relay() {
        let c = load(None, &env(&[]), &cwd()).unwrap();
        assert_eq!(c.api.listen.to_string(), "127.0.0.1:7780");
        assert_eq!(c.bot_name, "The bot");
        assert_eq!(c.state_dir, cwd().join("data"));
        assert_eq!(c.inbox_dir, cwd().join("data").join("inbox"));
        assert_eq!(c.database, cwd().join("data").join("relay.db"));
        assert_eq!(
            c.debounce,
            DebounceConfig {
                quiet_ms: 8_000,
                max_wait_ms: 30_000,
                answer_quiet_ms: 3_000,
                answer_max_wait_ms: 10_000
            }
        );
        assert!(c.transcription.echo);
        assert_eq!(c.transcription.language, "auto");
        assert_eq!(c.all_label, "All recommended");
        assert!(c.connectors.is_empty());
    }

    #[test]
    fn the_signing_key_is_validated_read_from_a_file_and_masked() {
        let err = load(None, &env(&[("RELAY_WEBHOOK_SIGNING_KEY", "whsec_not-base64-secret!")]), &cwd())
            .unwrap_err();
        assert!(err.contains("RELAY_WEBHOOK_SIGNING_KEY"), "{err}");
        assert!(!err.contains("not-base64-secret"), "the secret is echoed: {err}");

        let encoded = STANDARD.encode(b"relay config test key bytes");
        let secret = format!("whsec_{encoded}");
        let dir = std::env::temp_dir().join(format!("relay-config-signing-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("signing.txt"), format!("{secret}\n")).unwrap();
        let file = dir.join("relay.toml");
        std::fs::write(&file, "[webhook]\nsigning_key_file = \"signing.txt\"\n").unwrap();
        let c = load(Some(&file), &env(&[]), &dir).unwrap();
        assert_eq!(c.webhook.signing_key, Some(crate::signing::SigningKey::parse(&secret).unwrap()));
        // Neither the effective configuration nor its debug form shows it.
        assert!(!format!("{c:?}").contains(&encoded[..12]), "debug output shows the key");
        let shown = c.masked().to_string();
        assert!(shown.contains(r#""signingKey":"********""#), "{shown}");
        assert!(!shown.contains(&encoded[..12]), "{shown}");
        // A bad secret in the file is named by its file setting.
        let short_key = STANDARD.encode(b"short");
        std::fs::write(&file, format!("[webhook]\nsigning_key = \"whsec_{short_key}\"\n")).unwrap();
        let err = load(Some(&file), &env(&[]), &dir).unwrap_err();
        assert!(err.contains("webhook.signing_key"), "{err}");
        assert!(load(None, &env(&[]), &dir).unwrap().webhook.signing_key.is_none());
        // A pasted secret missing its closing quote: the parse error names the place, not the line.
        std::fs::write(&file, format!("[webhook]\nsigning_key = \"{secret}\n")).unwrap();
        let err = load(Some(&file), &env(&[]), &dir).unwrap_err();
        assert!(err.contains("line 2"), "{err}");
        assert!(!err.contains(&encoded[..12]), "the parse error shows the secret: {err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_the_old_environment() {
        let c = load(
            None,
            &env(&[
                ("RELAY_PORT", "7790"),
                ("RELAY_API_TOKEN", TOKEN),
                ("RELAY_WEBHOOK_URL", "http://127.0.0.1:9/hook"),
                ("RELAY_DEBOUNCE_MS", "40000"),
                ("RELAY_TRANSCRIPT_ECHO", "off"),
                ("RELAY_TELEGRAM_BOT_TOKEN", "123:abc"),
                ("RELAY_TELEGRAM_ALLOWED_USERS", "42, x, 7"),
                ("RELAY_ALLOWED_NUMBERS", "+1 (555) 123-4567"),
                ("RELAY_BRIDGE_TOKEN", TOKEN),
            ]),
            &cwd(),
        )
        .unwrap();
        assert_eq!(c.api.listen.port(), 7790);
        assert_eq!(c.debounce.max_wait_ms, 40_000);
        assert!(!c.transcription.echo);
        let tg = c.connectors.iter().find(|c| c.kind == "telegram").unwrap();
        assert_eq!(tg.allowed(), vec!["42", "7"]);
        assert_eq!(tg.settings["token"], "123:abc");
        let wa = c.connectors.iter().find(|c| c.channel == "whatsapp").unwrap();
        assert_eq!(wa.kind, "external");
        assert_eq!(wa.command, vec!["whatsmeow-connector"]);
        assert_eq!(wa.allowed(), vec!["15551234567"]);
        assert_eq!(c.ignored.len(), 1);
    }

    #[test]
    fn refuses_invalid_values_naming_them() {
        let err = load(
            None,
            &env(&[
                ("RELAY_HOST", "0.0.0.0"),
                ("RELAY_API_TOKEN", "short"),
                ("RELAY_WEBHOOK_URL", "not a url"),
                ("RELAY_DEBOUNCE_MS", "-1"),
                ("RELAY_WHATSAPP_ENABLED", "true"),
            ]),
            &cwd(),
        )
        .unwrap_err();
        for key in [
            "RELAY_HOST",
            "RELAY_API_TOKEN",
            "RELAY_WEBHOOK_URL",
            "RELAY_DEBOUNCE_MS",
            "RELAY_ALLOWED_NUMBERS",
        ] {
            assert!(err.contains(key), "{key} missing from {err}");
        }
    }

    #[test]
    fn whatsapp_can_be_turned_off() {
        let c =
            load(None, &env(&[("RELAY_WHATSAPP_ENABLED", "false"), ("RELAY_ALLOWED_NUMBERS", "1")]), &cwd())
                .unwrap();
        assert!(c.connectors.is_empty());
    }

    #[test]
    fn reads_the_toml_file_with_env_overrides() {
        let dir = std::env::temp_dir().join(format!("relay-config-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("relay.toml");
        std::fs::write(dir.join("token.txt"), format!("{TOKEN}\n")).unwrap();
        std::fs::write(
            &file,
            format!(
                r#"
bot_name = "Nova"
state_dir = "state"
[api]
listen = "127.0.0.1:7781"
token_file = "{}"
[webhook]
url = "https://example.invalid/hook"
bot_label = "nova"
[[connector]]
id = "wa"
kind = "external"
channel = "whatsapp"
command = ["node", "connectors/baileys/src/main.js"]
[connector.settings]
allowed = ["15551234567"]
"#,
                dir.join("token.txt").display().to_string().replace('\\', "/")
            ),
        )
        .unwrap();
        let c = load(Some(&file), &env(&[("RELAY_BOT_NAME", "Override")]), &dir).unwrap();
        assert_eq!(c.bot_name, "Override");
        assert_eq!(c.state_dir, dir.join("state"));
        assert_eq!(c.api.token.as_deref(), Some(TOKEN));
        assert_eq!(c.api.listen.port(), 7781);
        assert_eq!(c.label("bot"), "nova");
        assert_eq!(c.connectors[0].allowed(), vec!["15551234567"]);
        assert_eq!(c.masked()["api"]["token"], "********");
        let shown = c.masked()["connectors"][0].clone();
        assert_eq!(shown["command"], json!(["node", "(1 argument(s) hidden)"]));
        assert_eq!(shown["settings"]["allowed"], json!(["15551234567"]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_dotenv_files() {
        let mut e = env(&[("RELAY_PORT", "1")]);
        merge_dotenv(
            "# comment\nRELAY_PORT=2\nexport RELAY_BOT_NAME=\"Nova Bot\"\nRELAY_X=a # note\nEMPTY=\n",
            &mut e,
        );
        assert_eq!(e["RELAY_PORT"], "1");
        assert_eq!(e["RELAY_BOT_NAME"], "Nova Bot");
        assert_eq!(e["RELAY_X"], "a");
        assert_eq!(e["EMPTY"], "");
    }

    #[test]
    fn a_disabled_connector_in_the_file_stays_disabled_and_ids_are_unique() {
        let dir = std::env::temp_dir().join(format!("relay-config-flags-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("relay.toml");
        let wa = "[[connector]]
id = \"whatsapp\"
kind = \"external\"
channel = \"whatsapp\"
command = [\"x\"]
enabled = false
[connector.settings]
allowed = [\"1\"]
";
        std::fs::write(&file, wa).unwrap();
        let c = load(Some(&file), &env(&[("RELAY_ALLOWED_NUMBERS", "15551234567")]), &dir).unwrap();
        assert!(!c.connectors[0].enabled);
        let c = load(Some(&file), &env(&[("RELAY_WHATSAPP_ENABLED", "true")]), &dir).unwrap();
        assert!(c.connectors[0].enabled);
        let twice = "[[connector]]
id = \"wa\"
kind = \"external\"
channel = \"a\"
command = [\"x\"]
[[connector]]
id = \"wa\"
kind = \"external\"
channel = \"b\"
command = [\"x\"]
";
        std::fs::write(&file, twice).unwrap();
        assert!(load(Some(&file), &env(&[]), &dir).unwrap_err().contains("two connectors have the id wa"));
        // Ids that differ only in case name one state folder on Windows and macOS.
        std::fs::write(&file, twice.replacen("id = \"wa\"", "id = \"WA\"", 1)).unwrap();
        let err = load(Some(&file), &env(&[]), &dir).unwrap_err();
        assert!(err.contains("two connectors have the id"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
