//! Commands the bot runs against the relay's API (`send`, `react`, `typing`, `edit`, `delete`,
//! `history`, `fetch`, `status`). The API URL and token come from `--api-url`/`--token`,
//! `RELAY_API_URL`/`RELAY_API_TOKEN`, or the relay's own configuration on this machine.

use std::path::{Path, PathBuf};

use clap::Args;
use reqwest::Url;
use serde_json::{Value, json};

use crate::Global;
use crate::setup;

#[derive(Args, Clone, Default)]
pub struct ApiArgs {
    /// Relay API base URL (default: RELAY_API_URL, or the local relay's address).
    #[arg(long, env = "RELAY_API_URL")]
    pub api_url: Option<String>,
    /// Bearer token (default: RELAY_API_TOKEN, or the local relay's token).
    #[arg(long, env = "RELAY_API_TOKEN", hide_env_values = true)]
    pub token: Option<String>,
    /// The Orca bot (name or id) whose relay runs on this computer: its address and token come
    /// from that relay's discovery file, whatever relay.toml is near.
    #[arg(long)]
    pub bot: Option<String>,
}

#[derive(Args)]
pub struct Target {
    /// Channel from the webhook payload (telegram, whatsapp, ...).
    #[arg(long)]
    pub channel: String,
    /// Chat id from the webhook payload.
    #[arg(long, alias = "chat-id")]
    pub chat: String,
}

#[derive(Args)]
pub struct SendArgs {
    #[command(flatten)]
    pub target: Target,
    #[command(flatten)]
    pub api: ApiArgs,
    /// Message text (WhatsApp-style *bold* _italic_ ~strike~ `code`).
    #[arg(long)]
    pub text: Option<String>,
    /// Read the text from a UTF-8 file ("-" reads stdin).
    #[arg(long)]
    pub text_file: Option<PathBuf>,
    /// Files to send after the text (repeat for several).
    #[arg(long = "file")]
    pub files: Vec<PathBuf>,
    /// Message id to reply to (quote).
    #[arg(long)]
    pub reply_to: Option<String>,
    /// Inline buttons: 'Q1:opt A|opt B*;Q2:Yes*|No' (* = recommended) or JSON.
    #[arg(long)]
    pub buttons: Option<String>,
    /// Add a button answering every open question with its recommended option.
    #[arg(long)]
    pub all_recommended: bool,
    /// Label of that button.
    #[arg(long)]
    pub all_label: Option<String>,
    /// A native poll question (with --option, 2-10 times, or 'a,b,c').
    #[arg(long)]
    pub poll: Option<String>,
    #[arg(long = "option", alias = "options")]
    pub options: Vec<String>,
    /// Several poll options may be chosen.
    #[arg(long)]
    pub multi: bool,
    /// Ask for a reply (the owner's answer quotes this message).
    #[arg(long)]
    pub force_reply: bool,
    #[arg(long)]
    pub placeholder: Option<String>,
    /// A sticker: a .webp path or a platform sticker id.
    #[arg(long)]
    pub sticker: Option<String>,
    /// A location: latitude (with --longitude).
    #[arg(long, allow_hyphen_values = true, requires = "longitude")]
    pub latitude: Option<f64>,
    #[arg(long, allow_hyphen_values = true, requires = "latitude")]
    pub longitude: Option<f64>,
    #[arg(long)]
    pub location_name: Option<String>,
    #[arg(long)]
    pub address: Option<String>,
    /// A contact card: name (with --contact-phone).
    #[arg(long, requires = "contact_phone")]
    pub contact_name: Option<String>,
    #[arg(long, requires = "contact_name")]
    pub contact_phone: Option<String>,
    /// Upload files instead of passing paths (automatic when the relay is not local).
    #[arg(long)]
    pub upload: bool,
}

#[derive(Args)]
pub struct ReactArgs {
    #[command(flatten)]
    pub target: Target,
    #[command(flatten)]
    pub api: ApiArgs,
    #[arg(long)]
    pub message_id: String,
    /// The emoji ("" removes the reaction).
    #[arg(long, default_value = "")]
    pub emoji: String,
}

#[derive(Args)]
pub struct TypingArgs {
    #[command(flatten)]
    pub target: Target,
    #[command(flatten)]
    pub api: ApiArgs,
    /// on or off.
    #[arg(value_parser = ["on", "off"])]
    pub state: String,
}

#[derive(Args)]
pub struct EditArgs {
    #[command(flatten)]
    pub target: Target,
    #[command(flatten)]
    pub api: ApiArgs,
    #[arg(long)]
    pub message_id: String,
    #[arg(long)]
    pub text: String,
}

#[derive(Args)]
pub struct DeleteArgs {
    #[command(flatten)]
    pub target: Target,
    #[command(flatten)]
    pub api: ApiArgs,
    #[arg(long)]
    pub message_id: String,
}

#[derive(Args)]
pub struct HistoryArgs {
    #[command(flatten)]
    pub target: Target,
    #[command(flatten)]
    pub api: ApiArgs,
    /// How many messages (1-500).
    #[arg(long, default_value_t = 20)]
    pub limit: u32,
    /// Only messages before this message id, ISO time or epoch milliseconds.
    #[arg(long)]
    pub before: Option<String>,
    /// One line per message instead of JSON.
    #[arg(long)]
    pub text: bool,
}

#[derive(Args)]
pub struct FetchArgs {
    /// The attachment's `url` from the webhook payload.
    pub url: String,
    #[command(flatten)]
    pub api: ApiArgs,
    /// Folder to save into.
    #[arg(long, default_value = ".")]
    pub out: PathBuf,
}

/// Where and how to reach the relay.
pub struct Api {
    pub base: String,
    pub token: Option<String>,
    /// Where the token came from, for the message of a refused request.
    pub source: String,
    /// The token is the API token of a relay.toml (commands that need more may use its admin token).
    pub from_config: bool,
    http: reqwest::Client,
}

/// Whether two URLs identify the same HTTP origin.
pub fn same_address(a: &str, b: &str) -> bool {
    let origin = |url: &str| {
        let url = Url::parse(url).ok()?;
        matches!(url.scheme(), "http" | "https").then(|| url.origin())
    };
    origin(a).is_some_and(|a| Some(a) == origin(b))
}

/// The running relay of a bot, by its Orca bot id or its name (case-insensitive). A name that
/// two bots have finds neither: it would be a guess whose chats to write in.
pub fn relay_of_bot<'a>(found: &'a [crate::mcp::Found], bot: &str) -> Option<&'a crate::mcp::Found> {
    let bot = bot.trim();
    found.iter().find(|f| f.orca_bot_id.as_deref() == Some(bot)).or_else(|| {
        let mut named =
            found.iter().filter(|f| f.bot_name.as_deref().is_some_and(|n| n.eq_ignore_ascii_case(bot)));
        let first = named.next()?;
        named.all(|f| f.orca_bot_id == first.orca_bot_id).then_some(first)
    })
}

impl Api {
    /// The relay and token, most specific first: `--token` (or `RELAY_API_TOKEN`); `--bot`; the
    /// discovery file of the relay at `--api-url`; an explicit `--config`; the relay of the bot
    /// whose `bot.json` is in the current folder; then `./relay.toml` or the user's relay.toml.
    /// A relay.toml's token only goes to the address that relay.toml listens on.
    pub async fn resolve(global: &Global, args: &ApiArgs) -> anyhow::Result<Self> {
        Self::resolve_as(global, args, false).await
    }

    /// [`Api::resolve`] for a command of the owner, about the relay and not one bot: in a relay
    /// for several bots it uses the owner's key.
    pub async fn resolve_owner(global: &Global, args: &ApiArgs) -> anyhow::Result<Self> {
        Self::resolve_as(global, args, true).await
    }

    async fn resolve_as(global: &Global, args: &ApiArgs, owner: bool) -> anyhow::Result<Self> {
        // No redirects: a redirect could carry the bearer token to another origin.
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build()?;
        let local_http =
            || reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build();
        let dir = setup::discovery_dir();
        let found = dir.as_deref().map(crate::mcp::instances).unwrap_or_default();
        let shared = dir.as_deref().and_then(crate::mcp::shared);
        // The token for a relay found: the bot's, or the owner's for the owner's commands.
        let token_of = |f: &crate::mcp::Found| match &shared {
            Some(s) if owner && s.owner.url == f.url && s.owner.boot_id == f.boot_id => s.owner.token.clone(),
            _ => f.token.clone(),
        };
        let given_url = args.api_url.as_deref().map(|u| u.trim_end_matches('/').to_string());
        let flag = |what: &str| format!("the token given with --token or RELAY_API_TOKEN{what}");

        if let Some(bot) = &args.bot {
            let f = relay_of_bot(&found, bot).ok_or_else(|| {
                anyhow::anyhow!(
                    "no relay of bot \"{bot}\" is running on this computer (none in the discovery files)"
                )
            })?;
            if let Some(url) = &given_url
                && !same_address(url, &f.url)
            {
                anyhow::bail!("bot \"{bot}\" has its relay at {}, not {url}", f.url);
            }
            let (token, source) = match &args.token {
                Some(t) => (Some(t.clone()), flag("")),
                None => (Some(token_of(f)), format!("the discovery file of bot \"{bot}\"")),
            };
            let http = local_http()?;
            if args.token.is_none() && !crate::mcp::verify_instance(&http, f).await {
                anyhow::bail!("the relay's discovery file does not match the running process");
            }
            return Ok(Self { base: f.url.clone(), token, source, from_config: false, http });
        }

        // Which bot a call is for is never a guess.
        let one_of = |url: &str| -> anyhow::Result<Option<&crate::mcp::Found>> {
            let mut there = found.iter().filter(|f| same_address(&f.url, url));
            let first = there.next();
            let several = there.any(|f| shared.as_ref().is_some_and(|s| s.bots.contains(f)));
            if several && !owner {
                anyhow::bail!("the relay at {url} serves several bots: add --bot <bot name or id>");
            }
            Ok(first)
        };
        if let (Some(url), None) = (&given_url, &args.token)
            && let Some(f) = one_of(url)?
        {
            let source = format!("the discovery file of the relay at {}", f.url);
            let http = local_http()?;
            if !crate::mcp::verify_instance(&http, f).await {
                anyhow::bail!("the relay's discovery file does not match the running process");
            }
            return Ok(Self {
                base: f.url.clone(),
                token: Some(token_of(f)),
                source,
                from_config: false,
                http,
            });
        }

        if global.config.is_none() && given_url.is_none() && args.token.is_none() {
            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            if let Some(f) = crate::mcp::bot_id(&cwd)
                .and_then(|id| found.iter().find(|f| f.orca_bot_id.as_deref() == Some(&id)))
            {
                let source = "the discovery file of the bot whose bot.json is in this folder".to_string();
                let http = local_http()?;
                if !crate::mcp::verify_instance(&http, f).await {
                    anyhow::bail!("the relay's discovery file does not match the running process");
                }
                return Ok(Self {
                    base: f.url.clone(),
                    token: Some(token_of(f)),
                    source,
                    from_config: false,
                    http,
                });
            }
        }

        let local = setup::load(global).ok();
        let local_file = local.as_ref().and_then(|l| l.file.clone());
        let listen = local.as_ref().map(|l| {
            let scheme = if l.config.api.tls_cert.is_some() { "https" } else { "http" };
            format!("{scheme}://{}", l.config.api.listen)
        });
        let base =
            given_url.clone().or_else(|| listen.clone()).unwrap_or_else(|| "http://127.0.0.1:7780".into());
        let config_name = local
            .as_ref()
            .and_then(|l| l.file.as_ref())
            .map_or_else(|| "RELAY_* variables".to_string(), |f| f.display().to_string());
        let (token, source, from_config) = match (&args.token, &local, &listen) {
            (Some(t), _, _) => (Some(t.clone()), flag(""), false),
            (None, Some(l), Some(at)) if same_address(at, &base) => {
                (l.config.api.token.clone(), format!("the API token of {config_name}"), true)
            }
            (None, Some(_), Some(at)) => {
                (None, format!("no token: {config_name} is for the relay at {at}, not {base}"), false)
            }
            _ => (None, "no token: no relay.toml found".to_string(), false),
        };
        // A relay for several bots keeps no bot's token in relay.toml's [api]. Without a file near,
        // the owner means the one relay of this computer.
        let nothing_said = args.token.is_none() && given_url.is_none();
        if let Some(s) = shared.as_ref().filter(|_| args.token.is_none()) {
            let same = same_address(&s.owner.url, &base) || (nothing_said && owner && local_file.is_none());
            let f = if owner { Some(&s.owner) } else { one_of(&base)?.filter(|f| s.bots.contains(f)) };
            if let Some(f) = f.filter(|_| same) {
                let http = local_http()?;
                if !crate::mcp::verify_instance(&http, f).await {
                    anyhow::bail!("the relay's discovery file does not match the running process");
                }
                return Ok(Self {
                    base: f.url.clone(),
                    token: Some(f.token.clone()),
                    source: "the discovery file of this computer's relay".into(),
                    from_config: false,
                    http,
                });
            }
        }
        let http = if from_config { local_http()? } else { http };
        Ok(Self { base, token, source, from_config, http })
    }

    /// Says which token a refused request carried and how to give the right one.
    fn explain(&self, status: u16) {
        if status == 401 || status == 403 {
            eprintln!(
                "orca-relay: the relay at {} refused the request ({status}); it was sent with {}. \
                 For a relay on this computer pass --bot <bot name or id>; otherwise --config <that bot's relay.toml> or --token.",
                self.base, self.source
            );
        }
    }

    /// Whether the relay runs on this machine (paths can be passed instead of uploads).
    pub fn is_local(&self) -> bool {
        Url::parse(&self.base).ok().and_then(|u| u.host_str().map(String::from)).is_some_and(|h| {
            h == "localhost" || h.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback()) || h == "[::1]"
        })
    }

    fn auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.token {
            Some(t) => req.bearer_auth(t),
            None => req,
        }
    }

    pub async fn get(&self, path: &str, query: &[(&str, String)]) -> anyhow::Result<(u16, Value)> {
        let res = self.auth(self.http.get(format!("{}{path}", self.base)).query(query)).send().await?;
        let status = res.status().as_u16();
        self.explain(status);
        Ok((status, res.json().await.unwrap_or(Value::Null)))
    }

    pub async fn post(&self, path: &str, body: &Value) -> anyhow::Result<(u16, Value)> {
        let res = self.auth(self.http.post(format!("{}{path}", self.base)).json(body)).send().await?;
        let status = res.status().as_u16();
        self.explain(status);
        Ok((status, res.json().await.unwrap_or(Value::Null)))
    }

    pub async fn delete(&self, path: &str) -> anyhow::Result<(u16, Value)> {
        let res = self.auth(self.http.delete(format!("{}{path}", self.base))).send().await?;
        let status = res.status().as_u16();
        self.explain(status);
        Ok((status, res.json().await.unwrap_or(Value::Null)))
    }

    async fn post_multipart(
        &self,
        path: &str,
        body: &Value,
        files: &[PathBuf],
        sticker: Option<&Path>,
    ) -> anyhow::Result<(u16, Value)> {
        let mut form = reqwest::multipart::Form::new().text("request", body.to_string());
        let parts = files
            .iter()
            .enumerate()
            .map(|(i, f)| (format!("file{i}"), f.as_path()))
            .chain(sticker.map(|s| ("sticker".to_string(), s)));
        for (field, f) in parts {
            let data =
                tokio::fs::read(f).await.map_err(|e| anyhow::anyhow!("cannot read {}: {e}", f.display()))?;
            let name = f
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "upload.bin".into());
            form = form.part(field, reqwest::multipart::Part::bytes(data).file_name(name));
        }
        let res = self.auth(self.http.post(format!("{}{path}", self.base)).multipart(form)).send().await?;
        let status = res.status().as_u16();
        self.explain(status);
        Ok((status, res.json().await.unwrap_or(Value::Null)))
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.http
    }
}

/// Prints the relay's answer; `true` when it is `ok`.
fn report((status, body): (u16, Value)) -> bool {
    println!("{}", if body.is_null() { json!({"ok": false, "status": status}) } else { body.clone() });
    body.get("ok").and_then(Value::as_bool).unwrap_or(false) && status < 300
}

fn absolute(p: &Path) -> anyhow::Result<PathBuf> {
    Ok(if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir()?.join(p) })
}

fn split_options(options: &[String]) -> Vec<String> {
    if options.len() == 1 {
        let one = &options[0];
        let sep = if one.contains('|') { '|' } else { ',' };
        return one.split(sep).map(|o| o.trim().to_string()).filter(|o| !o.is_empty()).collect();
    }
    options.to_vec()
}

/// The JSON body of a send.
pub fn send_body(a: &SendArgs) -> anyhow::Result<Value> {
    let mut body = json!({"channel": a.target.channel, "chatId": a.target.chat});
    let text = match (&a.text, &a.text_file) {
        (Some(t), _) => Some(t.clone()),
        (None, Some(f)) if f.as_os_str() == "-" => {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)?;
            Some(s)
        }
        (None, Some(f)) => Some(
            std::fs::read_to_string(f).map_err(|e| anyhow::anyhow!("cannot read {}: {e}", f.display()))?,
        ),
        (None, None) => None,
    };
    if let Some(t) = text {
        body["text"] = json!(t);
    }
    if let Some(r) = &a.reply_to {
        body["replyTo"] = json!(r);
    }
    if let Some(b) = &a.buttons {
        body["buttons"] = if a.all_recommended || a.all_label.is_some() {
            let mut o = json!({"questions": b, "allRecommended": a.all_recommended});
            if let Some(l) = &a.all_label {
                o["allLabel"] = json!(l);
            }
            o
        } else {
            json!(b)
        };
    }
    if let Some(q) = &a.poll {
        body["poll"] = json!({"question": q, "options": split_options(&a.options), "multi": a.multi});
    }
    if a.force_reply {
        body["forceReply"] = match &a.placeholder {
            Some(p) => json!({"placeholder": p}),
            None => json!(true),
        };
    }
    if let Some(s) = &a.sticker {
        let as_path = Path::new(s);
        body["sticker"] =
            if as_path.extension().is_some_and(|e| e.eq_ignore_ascii_case("webp")) || as_path.is_file() {
                json!({"path": absolute(as_path)?})
            } else {
                json!({"fileId": s})
            };
    }
    if let (Some(lat), Some(lon)) = (a.latitude, a.longitude) {
        let mut l = json!({"latitude": lat, "longitude": lon});
        if let Some(n) = &a.location_name {
            l["name"] = json!(n);
        }
        if let Some(ad) = &a.address {
            l["address"] = json!(ad);
        }
        body["location"] = l;
    }
    if let (Some(n), Some(p)) = (&a.contact_name, &a.contact_phone) {
        body["contact"] = json!({"name": n, "phone": p});
    }
    Ok(body)
}

pub async fn send(global: &Global, a: SendArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api).await?;
    let mut body = send_body(&a)?;
    let files: Vec<PathBuf> = a.files.iter().map(|f| absolute(f)).collect::<anyhow::Result<_>>()?;
    let sticker_file = body.pointer("/sticker/path").and_then(Value::as_str).map(PathBuf::from);
    let upload = (!files.is_empty() || sticker_file.is_some()) && (a.upload || !api.is_local());
    if upload {
        // A relay on another machine cannot read local paths: the files and the sticker go along.
        if sticker_file.is_some() {
            body.as_object_mut().map(|o| o.remove("sticker"));
        }
        return Ok(report(api.post_multipart("/v1/send", &body, &files, sticker_file.as_deref()).await?));
    }
    if !files.is_empty() {
        body["files"] = json!(files);
    }
    Ok(report(api.post("/v1/send", &body).await?))
}

pub async fn react(global: &Global, a: ReactArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api).await?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "messageId": a.message_id, "emoji": a.emoji});
    Ok(report(api.post("/v1/react", &body).await?))
}

pub async fn typing(global: &Global, a: TypingArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api).await?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "on": a.state == "on"});
    Ok(report(api.post("/v1/typing", &body).await?))
}

pub async fn edit(global: &Global, a: EditArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api).await?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "messageId": a.message_id, "text": a.text});
    Ok(report(api.post("/v1/edit", &body).await?))
}

pub async fn delete(global: &Global, a: DeleteArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api).await?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "messageId": a.message_id});
    Ok(report(api.post("/v1/delete", &body).await?))
}

pub async fn history(global: &Global, a: HistoryArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api).await?;
    let mut query = vec![
        ("channel", a.target.channel.clone()),
        ("chatId", a.target.chat.clone()),
        ("limit", a.limit.to_string()),
    ];
    if let Some(b) = &a.before {
        query.push(("before", b.clone()));
    }
    let (status, body) = api.get("/v1/history", &query).await?;
    let ok = status < 300 && body.get("ok") == Some(&json!(true));
    if !a.text || !ok {
        println!("{body}");
        return Ok(ok);
    }
    for m in body["messages"].as_array().into_iter().flatten() {
        let files = m["attachments"].as_array().map_or(0, Vec::len);
        println!(
            "{} {} [{}]{}: {}{}",
            m["ts"].as_str().unwrap_or(""),
            m["from"].as_str().unwrap_or(""),
            m["messageId"].as_str().unwrap_or("-"),
            m["replyTo"].as_str().map(|r| format!(" ↩{r}")).unwrap_or_default(),
            m["transcript"].as_str().or(m["text"].as_str()).unwrap_or(""),
            if files > 0 { format!(" (+{files} file(s))") } else { String::new() }
        );
    }
    Ok(true)
}

/// Whether `url` is a file of the relay at `base` (same scheme, host and port, under
/// `/v1/files/`): only then may the bearer token go with the request.
pub fn is_relay_file(url: &str, base: &str) -> bool {
    let (Ok(u), Ok(b)) = (Url::parse(url), Url::parse(base)) else { return false };
    let base_path = b.path().trim_end_matches('/');
    u.scheme() == b.scheme()
        && u.host_str() == b.host_str()
        && u.port_or_known_default() == b.port_or_known_default()
        && u.username().is_empty()
        && u.path().starts_with(&format!("{base_path}/v1/files/"))
        && !u.path().contains("/../")
}

pub async fn fetch(global: &Global, a: FetchArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api).await?;
    if !is_relay_file(&a.url, &api.base) {
        anyhow::bail!(
            "{} is not a file of the relay at {} (set --api-url or RELAY_API_URL to the relay the URL came from)",
            a.url,
            api.base
        );
    }
    let mut req = api.client().get(&a.url);
    if let Some(t) = &api.token {
        req = req.bearer_auth(t);
    }
    let res = req.send().await?;
    if !res.status().is_success() {
        eprintln!("{} answered {}", a.url, res.status());
        return Ok(false);
    }
    let name = res
        .headers()
        .get(reqwest::header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split("filename=").nth(1))
        .map(|n| n.trim_matches('"').to_string())
        .filter(|n| !n.is_empty() && !n.contains(['/', '\\']) && n != ".." && n != ".")
        .unwrap_or_else(|| "attachment.bin".into());
    let data = res.bytes().await?;
    std::fs::create_dir_all(&a.out)?;
    let path = absolute(&a.out.join(name))?;
    std::fs::write(&path, &data)?;
    println!("{}", path.display());
    Ok(true)
}

pub async fn health(global: &Global, a: ApiArgs) -> anyhow::Result<bool> {
    let api = Api::resolve_owner(global, &a).await?;
    let ok = api
        .client()
        .get(format!("{}/healthz", api.base))
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .is_ok_and(|r| r.status().is_success());
    println!("{}", if ok { "ok" } else { "unreachable" });
    Ok(ok)
}

/// The relay's API as its owner uses it.
async fn owner_api(global: &Global, a: &ApiArgs) -> anyhow::Result<Api> {
    let mut api = Api::resolve_owner(global, a).await?;
    if api.from_config
        && let Ok(l) = setup::load(global)
    {
        api.token = l.config.api.admin_token.or(api.token);
    }
    Ok(api)
}

#[derive(Args)]
pub struct TurnOnArgs {
    /// What to turn on; without it, what is off is listed.
    #[arg(value_parser = ["bot", "connection"], requires = "id")]
    pub kind: Option<String>,
    /// The id of the bot or connection.
    pub id: Option<String>,
    #[command(flatten)]
    pub api: ApiArgs,
}

/// The parts that wait for the owner, as `GET /v1/connectors` tells: what each is, and its id.
fn held_parts(view: &Value) -> Vec<(&'static str, &str)> {
    let list = |kind: &'static str, key: &str| {
        let parts = view[key].as_array().into_iter().flatten();
        parts.filter(|p| p["held"] == true).filter_map(move |p| Some((kind, p["id"].as_str()?)))
    };
    list("connection", "connectors").chain(list("bot", "bots")).collect()
}

/// `orca-relay turn-on`: the way back after the relay held its parts for repeated crashes.
pub async fn turn_on(global: &Global, a: TurnOnArgs) -> anyhow::Result<bool> {
    let api = owner_api(global, &a.api).await?;
    let (Some(kind), Some(id)) = (&a.kind, &a.id) else {
        let (status, view) = api.get("/v1/connectors", &[]).await?;
        if status >= 300 {
            return Ok(report((status, view)));
        }
        let parts = held_parts(&view);
        if parts.is_empty() {
            println!("nothing waits to be turned on");
        }
        for (kind, id) in parts {
            println!("off: orca-relay turn-on {kind} {id}");
        }
        return Ok(true);
    };
    let mut url = Url::parse(&api.base)?;
    let part = if kind == "bot" { "bots" } else { "connectors" };
    url.path_segments_mut().map_err(|()| anyhow::anyhow!("the relay's address is not usable"))?.extend([
        "v1",
        "held",
        part,
        id.as_str(),
    ]);
    Ok(report(api.delete(url.path()).await?))
}

pub async fn status(global: &Global, a: ApiArgs) -> anyhow::Result<bool> {
    let api = owner_api(global, &a).await?;
    let (status, body) = api.get("/v1/status", &[]).await?;
    println!("{}", serde_json::to_string_pretty(&body)?);
    Ok(status < 300)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct T {
        #[command(flatten)]
        send: SendArgs,
    }

    fn body(args: &[&str]) -> Value {
        let t = T::parse_from(std::iter::once("send").chain(args.iter().copied()));
        send_body(&t.send).unwrap()
    }

    #[test]
    fn lists_the_parts_that_wait_for_the_owner() {
        let view = json!({
            "bots": [{"id": "nova", "held": true}, {"id": "atlas", "held": false}],
            "connectors": [{"id": "wa", "held": true}, {"id": "tg"}],
        });
        assert_eq!(held_parts(&view), [("connection", "wa"), ("bot", "nova")]);
        assert!(held_parts(&json!({"connectors": [{"id": "telegram"}]})).is_empty(), "a relay for one bot");
    }

    #[test]
    fn finds_a_bots_relay_by_id_or_name_and_compares_exact_origins() {
        let relay = |id: &str, name: &str, port: u16| crate::mcp::Found {
            url: format!("http://127.0.0.1:{port}"),
            token: format!("t{port}"),
            orca_bot_id: Some(id.into()),
            bot_name: Some(name.into()),
            boot_id: None,
            pid: 42,
        };
        let found = [relay("c951", "Nemo", 7781), relay("a1b2", "Orion", 7780)];
        assert_eq!(relay_of_bot(&found, "nemo").map(|f| f.token.as_str()), Some("t7781"));
        assert_eq!(relay_of_bot(&found, "a1b2").map(|f| f.token.as_str()), Some("t7780"));
        assert!(relay_of_bot(&found, "Nova").is_none());
        let twins = [relay("a", "Nova", 7780), relay("b", "Nova", 7780)];
        assert!(relay_of_bot(&twins, "nova").is_none(), "two bots of one name");
        assert!(relay_of_bot(&twins, "b").is_some());
        assert!(same_address("http://127.0.0.1:7781/", "http://127.0.0.1:7781"));
        assert!(!same_address("http://localhost:7781/", "http://127.0.0.1:7781"));
        assert!(!same_address("http://[::1]:7781", "http://127.0.0.1:7781"));
        assert!(!same_address("http://127.0.0.1:7781", "http://127.0.0.1:7780"));
        assert!(!same_address("https://127.0.0.1:7781", "http://127.0.0.1:7781"));
    }

    #[test]
    fn sends_the_token_only_to_the_relays_file_route() {
        let base = "http://100.64.0.10:7780";
        assert!(is_relay_file("http://100.64.0.10:7780/v1/files/6162", base));
        assert!(is_relay_file("http://100.64.0.10/v1/files/6162", "http://100.64.0.10:80"));
        for other in [
            "https://100.64.0.10:7780/v1/files/6162",
            "http://100.64.0.11:7780/v1/files/6162",
            "http://100.64.0.10:7781/v1/files/6162",
            "http://100.64.0.10:7780/v1/send",
            "http://100.64.0.10:7780/v1/files/../status",
            "http://user@100.64.0.10:7780/v1/files/6162",
            "https://example.com/v1/files/6162",
            "not a url",
        ] {
            assert!(!is_relay_file(other, base), "{other}");
        }
    }

    #[test]
    fn builds_send_bodies_like_the_powershell_script() {
        assert_eq!(
            body(&["--channel", "telegram", "--chat", "42", "--text", "hi", "--reply-to", "9"]),
            json!({"channel": "telegram", "chatId": "42", "text": "hi", "replyTo": "9"})
        );
        assert_eq!(
            body(&[
                "--channel",
                "telegram",
                "--chat",
                "42",
                "--text",
                "Two",
                "--buttons",
                "A?:x*|y;B?:z*",
                "--all-recommended"
            ])["buttons"],
            json!({"questions": "A?:x*|y;B?:z*", "allRecommended": true})
        );
        assert_eq!(
            body(&[
                "--channel",
                "telegram",
                "--chat",
                "42",
                "--poll",
                "Where?",
                "--options",
                "home,office",
                "--multi"
            ])["poll"],
            json!({"question": "Where?", "options": ["home", "office"], "multi": true})
        );
        assert_eq!(
            body(&[
                "--channel",
                "telegram",
                "--chat",
                "42",
                "--text",
                "Why?",
                "--force-reply",
                "--placeholder",
                "x"
            ])["forceReply"],
            json!({"placeholder": "x"})
        );
        assert_eq!(
            body(&[
                "--channel",
                "telegram",
                "--chat",
                "42",
                "--latitude",
                "-1.5",
                "--longitude",
                "2",
                "--location-name",
                "Cafe"
            ])["location"],
            json!({"latitude": -1.5, "longitude": 2.0, "name": "Cafe"})
        );
        assert_eq!(
            body(&["--channel", "telegram", "--chat", "42", "--sticker", "CAACAgI"])["sticker"],
            json!({"fileId": "CAACAgI"})
        );
        assert_eq!(
            body(&["--channel", "whatsapp", "--chat", "x", "--contact-name", "Sam", "--contact-phone", "+1"])
                ["contact"],
            json!({"name": "Sam", "phone": "+1"})
        );
    }
}
