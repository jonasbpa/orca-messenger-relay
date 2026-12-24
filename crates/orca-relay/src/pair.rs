//! `orca-relay pair <connector>`: shows the QR code (or pairing code) a connector is waiting
//! for, until it reports connected.

use std::time::Duration;

use clap::Args;
use serde_json::Value;

use crate::Global;
use crate::client::{Api, ApiArgs};

#[derive(Args)]
pub struct PairArgs {
    /// Connector id from the configuration (for example `whatsapp`).
    pub connector: String,
    #[command(flatten)]
    pub api: ApiArgs,
    /// Print the current state once instead of waiting.
    #[arg(long)]
    pub once: bool,
}

/// A QR code drawn with half blocks, two modules per character row.
pub fn render_qr(value: &str) -> Option<String> {
    let code = qrcode::QrCode::new(value.as_bytes()).ok()?;
    let width = code.width();
    let dark = |x: i64, y: i64| -> bool {
        x >= 0
            && y >= 0
            && (x as usize) < width
            && (y as usize) < width
            && code[(x as usize, y as usize)] == qrcode::Color::Dark
    };
    let quiet = 2i64;
    let mut out = String::new();
    let mut y = -quiet;
    while y < width as i64 + quiet {
        for x in -quiet..width as i64 + quiet {
            // Light text on a dark terminal reads best inverted: dark modules as spaces.
            let top = !dark(x, y);
            let bottom = !dark(x, y + 1);
            out.push(match (top, bottom) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        out.push('\n');
        y += 2;
    }
    Some(out)
}

pub async fn pair(global: &Global, a: PairArgs) -> anyhow::Result<bool> {
    let mut api = Api::resolve_owner(global, &a.api).await?;
    if api.from_config
        && let Ok(l) = crate::setup::load(global)
    {
        api.token = l.config.api.admin_token.or(api.token);
    }
    let mut shown: Option<String> = None;
    loop {
        let (status, body) = api.get(&format!("/v1/connectors/{}/pairing", a.connector), &[]).await?;
        if status >= 300 {
            eprintln!("{body}");
            return Ok(false);
        }
        let state = body["state"].as_str().unwrap_or("").to_string();
        if state == "connected" {
            println!("{} is connected.", a.connector);
            return Ok(true);
        }
        match &body["pairing"] {
            Value::Object(p) => {
                let value = p.get("value").and_then(Value::as_str).unwrap_or("").to_string();
                if shown.as_ref() != Some(&value) {
                    match p.get("kind").and_then(Value::as_str) {
                        Some("code") => println!(
                            "Pairing code: {value}\nOn the phone: WhatsApp > Linked devices > Link a device > Link with phone number instead."
                        ),
                        _ => {
                            println!(
                                "Scan this QR code from the phone (WhatsApp > Linked devices > Link a device):"
                            );
                            match render_qr(&value) {
                                Some(qr) => println!("{qr}"),
                                None => println!("{value}"),
                            }
                        }
                    }
                    shown = Some(value);
                }
            }
            _ if a.once => println!("{} is {state}; no pairing pending.", a.connector),
            _ => {}
        }
        if a.once {
            return Ok(true);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn renders_a_qr_code() {
        let qr = super::render_qr("2@abc,def,ghi").unwrap();
        assert!(qr.lines().count() > 10);
        assert!(qr.contains('█'));
    }
}
