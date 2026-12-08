//! `orca-relay doctor`: checks the configuration, the API port, the webhook, transcription and
//! each connector, without sending anything to the bot.

use std::time::Duration;

use relay_server::stdio::resolve_program;
use relay_server::transcriber::Transcriber;

use crate::Global;
use crate::setup;

fn line(ok: bool, what: &str, detail: &str) {
    println!(
        "{} {what}{}",
        if ok { "ok  " } else { "FAIL" },
        if detail.is_empty() { String::new() } else { format!(": {detail}") }
    );
}

pub async fn doctor(global: &Global) -> anyhow::Result<bool> {
    let mut all = true;
    let loaded = match setup::load(global) {
        Ok(l) => {
            line(
                true,
                "configuration",
                &l.file.as_ref().map_or("RELAY_* variables".into(), |f| f.display().to_string()),
            );
            l
        }
        Err(e) => {
            line(false, "configuration", &e);
            return Ok(false);
        }
    };
    let c = &loaded.config;
    let http = reqwest::Client::builder().timeout(Duration::from_secs(5)).build()?;

    // API: either a relay answers on the port, or the port is free.
    let scheme = if c.api.tls_cert.is_some() { "https" } else { "http" };
    let health = http.get(format!("{scheme}://{}/healthz", c.api.listen)).send().await;
    match health {
        Ok(r) if r.status().is_success() => {
            line(true, "relay API", &format!("a relay answers on {}", c.api.listen))
        }
        _ => match tokio::net::TcpListener::bind(c.api.listen).await {
            Ok(_) => line(true, "relay API", &format!("{} is free (relay not running)", c.api.listen)),
            Err(e) => {
                all = false;
                line(false, "relay API", &format!("{} is taken by something else: {e}", c.api.listen));
            }
        },
    }
    if c.api.token.is_none() {
        all = false;
        line(false, "API token", "RELAY_API_TOKEN is not set: the bot cannot send");
    } else {
        line(true, "API token", "set");
    }

    // Webhook: reachable without triggering a run (HEAD, never POST).
    match &c.webhook.url {
        None => {
            all = false;
            line(false, "webhook", "RELAY_WEBHOOK_URL is not set: inbound messages are dropped");
        }
        Some(url) => match http.head(url).send().await {
            Ok(r) => line(true, "webhook", &format!("reachable (HEAD answered {})", r.status().as_u16())),
            Err(e) => {
                all = false;
                let why = if e.is_timeout() {
                    "timeout"
                } else if e.is_connect() {
                    "cannot connect"
                } else {
                    "error"
                };
                line(false, "webhook", &format!("not reachable from this machine ({why})"));
            }
        },
    }

    let t = Transcriber::new(c.transcription.clone(), c.inbox_dir.clone());
    match t.unavailable() {
        None => line(true, "transcription", "ffmpeg, whisper.cpp and the model were found"),
        Some(p) => line(true, "transcription", &format!("off: {p} (voice notes go without a transcript)")),
    }

    if c.connectors.iter().all(|x| !x.enabled) {
        all = false;
        line(false, "connectors", "none configured (set RELAY_TELEGRAM_BOT_TOKEN or add a [[connector]])");
    }
    for x in c.connectors.iter().filter(|x| x.enabled) {
        let name = format!("connector {} ({} → {})", x.id, x.kind, x.channel);
        let built_in = crate::factory()(x).is_some();
        match x.kind.as_str() {
            "external" => {
                let program = resolve_program(&x.command[0], &std::env::current_dir()?);
                let found = program.is_file() || relay_server::process::find_on_path(&x.command[0]).is_some();
                all &= found;
                line(found, &name, &format!("command {}", program.display()));
            }
            kind if !built_in => {
                all = false;
                line(false, &name, &format!("this build does not include the {kind} connector"));
            }
            _ => line(true, &name, "built in"),
        }
        if x.allowed().is_empty() {
            line(true, &name, "no allowed senders yet: every message is dropped");
        }
    }
    Ok(all)
}
