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
    http: reqwest::Client,
}

impl Api {
    pub fn resolve(global: &Global, args: &ApiArgs) -> anyhow::Result<Self> {
        let local = setup::load(global).ok();
        let base = match &args.api_url {
            Some(url) => url.trim_end_matches('/').to_string(),
            None => match &local {
                Some(l) => {
                    let scheme = if l.config.api.tls_cert.is_some() { "https" } else { "http" };
                    format!("{scheme}://{}", l.config.api.listen)
                }
                None => "http://127.0.0.1:7780".into(),
            },
        };
        let token = args.token.clone().or_else(|| local.and_then(|l| l.config.api.token));
        // No redirects: a redirect could carry the bearer token to another origin.
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build()?;
        Ok(Self { base, token, http })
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
        Ok((status, res.json().await.unwrap_or(Value::Null)))
    }

    pub async fn post(&self, path: &str, body: &Value) -> anyhow::Result<(u16, Value)> {
        let res = self.auth(self.http.post(format!("{}{path}", self.base)).json(body)).send().await?;
        let status = res.status().as_u16();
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
    let api = Api::resolve(global, &a.api)?;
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
    let api = Api::resolve(global, &a.api)?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "messageId": a.message_id, "emoji": a.emoji});
    Ok(report(api.post("/v1/react", &body).await?))
}

pub async fn typing(global: &Global, a: TypingArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api)?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "on": a.state == "on"});
    Ok(report(api.post("/v1/typing", &body).await?))
}

pub async fn edit(global: &Global, a: EditArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api)?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "messageId": a.message_id, "text": a.text});
    Ok(report(api.post("/v1/edit", &body).await?))
}

pub async fn delete(global: &Global, a: DeleteArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api)?;
    let body = json!({"channel": a.target.channel, "chatId": a.target.chat, "messageId": a.message_id});
    Ok(report(api.post("/v1/delete", &body).await?))
}

pub async fn history(global: &Global, a: HistoryArgs) -> anyhow::Result<bool> {
    let api = Api::resolve(global, &a.api)?;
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
    let api = Api::resolve(global, &a.api)?;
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
    let api = Api::resolve(global, &a)?;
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

pub async fn status(global: &Global, a: ApiArgs) -> anyhow::Result<bool> {
    let mut api = Api::resolve(global, &a)?;
    if a.token.is_none()
        && let Ok(l) = setup::load(global)
    {
        api.token = l.config.api.admin_token.or(api.token);
    }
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
