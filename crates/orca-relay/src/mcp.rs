//! `orca-relay mcp`: a Model Context Protocol server on stdio that gives an Orca bot tools to
//! answer through its relay (`relay_send`, `relay_react`, `relay_history`). The Orca plugin
//! offers it to the agents Orca launches, so a bot needs no token and no command line setup: the
//! server finds the relay of the bot it runs for (the `bot.json` of its working folder) in the
//! relays' discovery files and uses the session token written there.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use crate::setup;

const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

/// A running relay found in the discovery folder.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub url: String,
    pub token: String,
    pub orca_bot_id: Option<String>,
    pub bot_name: Option<String>,
}

/// The discovery files of `dir`, newest first.
pub fn instances(dir: &Path) -> Vec<Found> {
    let mut list: Vec<(std::time::SystemTime, Found)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("relay-"))
        .filter_map(|e| {
            let modified = e.metadata().and_then(|m| m.modified()).ok()?;
            let v: Value = serde_json::from_str(&std::fs::read_to_string(e.path()).ok()?).ok()?;
            Some((
                modified,
                Found {
                    url: v.get("url")?.as_str()?.to_string(),
                    token: v.get("token")?.as_str()?.to_string(),
                    orca_bot_id: v.get("orcaBotId").and_then(Value::as_str).map(String::from),
                    bot_name: v.get("botName").and_then(Value::as_str).map(String::from),
                },
            ))
        })
        .collect();
    list.sort_by_key(|f| std::cmp::Reverse(f.0));
    list.into_iter().map(|(_, f)| f).collect()
}

/// The Orca bot whose folder holds `start` (its `bot.json` id), looking a few folders up.
pub fn bot_id(start: &Path) -> Option<String> {
    start.ancestors().take(6).find_map(|dir| {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("bot.json")).ok()?).ok()?;
        v.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from)
    })
}

/// The relay for a bot: the one linked to it, else the only relay running.
pub fn pick(found: &[Found], bot: Option<&str>) -> Result<Found, String> {
    if let Some(bot) = bot
        && let Some(f) = found.iter().find(|f| f.orca_bot_id.as_deref() == Some(bot))
    {
        return Ok(f.clone());
    }
    match found {
        [] => Err("no orca-relay is running on this computer".into()),
        [one] if one.orca_bot_id.is_none() || bot.is_none() => Ok(one.clone()),
        _ => Err("no orca-relay is linked to this bot: link one in Orca's Messenger Relay panel".into()),
    }
}

fn tools() -> Value {
    let target = json!({
        "channel": {"type": "string", "description": "channel from the webhook body (telegram, whatsapp, ...)"},
        "chatId": {"type": "string", "description": "chatId from the webhook body"},
    });
    let with = |extra: Value, required: &[&str]| {
        let mut props = target.clone();
        props.as_object_mut().expect("object").extend(extra.as_object().expect("object").clone());
        json!({"type": "object", "properties": props, "required": required})
    };
    json!([
        {
            "name": "relay_send",
            "description": "Send a message (text and/or files) to a Telegram or WhatsApp chat through the bot's orca-relay. Use the channel and chatId of the webhook body you are answering.",
            "inputSchema": with(json!({
                "text": {"type": "string", "description": "message text (*bold* _italic_ ~strike~ `code`)"},
                "files": {"type": "array", "items": {"type": "string"}, "description": "absolute paths of files to send"},
                "replyTo": {"type": "string", "description": "messageId to quote"},
            }), &["channel", "chatId"]),
        },
        {
            "name": "relay_react",
            "description": "React to a message with an emoji (\"\" removes the reaction).",
            "inputSchema": with(json!({
                "messageId": {"type": "string"},
                "emoji": {"type": "string"},
            }), &["channel", "chatId", "messageId", "emoji"]),
        },
        {
            "name": "relay_history",
            "description": "The latest messages of a chat, oldest first.",
            "inputSchema": with(json!({"limit": {"type": "integer", "minimum": 1, "maximum": 500}}), &["channel", "chatId"]),
        },
    ])
}

/// What a tool sends to the relay: method, path, JSON body or query.
fn request_for(name: &str, args: &Value) -> Result<(reqwest::Method, String, Value), String> {
    let s = |k: &str| args.get(k).and_then(Value::as_str).map(String::from);
    let channel = s("channel").ok_or("channel is required")?;
    let chat = s("chatId").ok_or("chatId is required")?;
    match name {
        "relay_send" => {
            let mut body = json!({"channel": channel, "chatId": chat});
            for key in ["text", "replyTo"] {
                if let Some(v) = s(key) {
                    body[key] = json!(v);
                }
            }
            if let Some(files) = args.get("files").filter(|f| f.is_array()) {
                body["files"] = files.clone();
            }
            Ok((reqwest::Method::POST, "/v1/send".into(), body))
        }
        "relay_react" => {
            let body = json!({"channel": channel, "chatId": chat, "messageId": s("messageId").ok_or("messageId is required")?, "emoji": s("emoji").unwrap_or_default()});
            Ok((reqwest::Method::POST, "/v1/react".into(), body))
        }
        "relay_history" => {
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 500);
            Ok((
                reqwest::Method::GET,
                "/v1/history".into(),
                json!({"channel": channel, "chatId": chat, "limit": limit}),
            ))
        }
        other => Err(format!("unknown tool {other}")),
    }
}

/// The bot named with `orca-relay mcp --bot` (set once when the server starts).
static BOT: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

async fn call_tool(name: &str, args: &Value) -> Result<Value, String> {
    let (method, path, body) = request_for(name, args)?;
    let dir = setup::discovery_dir().ok_or("no user data folder")?;
    let found = instances(&dir);
    let relay = match BOT.get().cloned().flatten() {
        // Named: only that bot's relay, by id or name, never another one.
        Some(bot) => crate::client::relay_of_bot(&found, &bot)
            .cloned()
            .ok_or_else(|| format!("the relay of bot {bot} is not running on this computer"))?,
        None => {
            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            pick(&found, bot_id(&cwd).as_deref())?
        }
    };
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())?;
    let url = format!("{}{path}", relay.url);
    let req = if method == reqwest::Method::GET {
        let query: Vec<(String, String)> = body
            .as_object()
            .into_iter()
            .flatten()
            .map(|(k, v)| (k.clone(), v.as_str().map_or_else(|| v.to_string(), String::from)))
            .collect();
        http.get(&url).query(&query)
    } else {
        http.request(method, &url).json(&body)
    };
    let res = req
        .bearer_auth(&relay.token)
        .send()
        .await
        .map_err(|_| format!("the relay at {} does not answer", relay.url))?;
    let status = res.status();
    let answer: Value = res.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        Ok(answer)
    } else {
        Err(answer
            .get("error")
            .and_then(Value::as_str)
            .map_or_else(|| format!("HTTP {status}"), String::from))
    }
}

/// One JSON-RPC message in, the answer out (`None` for notifications).
pub async fn handle(msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned()?;
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
            let version = PROTOCOLS.iter().find(|v| **v == asked).copied().unwrap_or(PROTOCOLS[0]);
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "orca-relay", "version": env!("CARGO_PKG_VERSION")},
                "instructions": "Answer Telegram and WhatsApp messages that reached you through the orca-relay webhook: relay_send to the channel and chatId of the webhook body.",
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools": tools()}),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match call_tool(name, &args).await {
                Ok(v) => json!({"content": [{"type": "text", "text": v.to_string()}], "isError": false}),
                Err(e) => json!({"content": [{"type": "text", "text": e}], "isError": true}),
            }
        }
        _ => {
            return Some(
                json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("method not found: {method}")}}),
            );
        }
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

/// Serves MCP over stdio (one JSON message per line) until stdin closes.
pub async fn serve(bot: Option<String>) -> anyhow::Result<bool> {
    let _ = BOT.set(bot.map(|b| b.trim().to_string()).filter(|b| !b.is_empty()));
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(16);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    while let Some(line) = rx.recv().await {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        if let Some(answer) = handle(&msg).await {
            let mut out = std::io::stdout().lock();
            writeln!(out, "{answer}")?;
            out.flush()?;
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(bot: Option<&str>) -> Found {
        Found {
            url: "http://127.0.0.1:1".into(),
            token: "t".into(),
            orca_bot_id: bot.map(String::from),
            bot_name: None,
        }
    }

    #[test]
    fn picks_the_relay_of_the_bot() {
        let a = found(Some("a"));
        let b = found(Some("b"));
        assert_eq!(pick(&[a.clone(), b.clone()], Some("b")), Ok(b.clone()));
        assert!(pick(&[a.clone(), b], Some("c")).is_err());
        assert!(pick(&[], Some("a")).is_err());
        // A single unlinked relay serves whoever asks; a relay linked to another bot does not.
        assert_eq!(pick(&[found(None)], Some("x")), Ok(found(None)));
        assert!(pick(&[a], Some("x")).is_err());
    }

    #[test]
    fn reads_discovery_files_and_the_bot_folder() {
        let dir = std::env::temp_dir().join(format!("relay-mcp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bot/sub")).unwrap();
        std::fs::write(
            dir.join("relay-7.json"),
            r#"{"url":"http://127.0.0.1:7","token":"k","orcaBotId":"b1"}"#,
        )
        .unwrap();
        std::fs::write(dir.join("other.json"), "{}").unwrap();
        std::fs::write(dir.join("bot/bot.json"), r#"{"id":"b1","name":"Nova"}"#).unwrap();
        assert_eq!(instances(&dir), vec![found(Some("b1")).clone_with("http://127.0.0.1:7", "k")]);
        assert_eq!(bot_id(&dir.join("bot/sub")).as_deref(), Some("b1"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    impl Found {
        fn clone_with(mut self, url: &str, token: &str) -> Self {
            self.url = url.into();
            self.token = token.into();
            self
        }
    }

    #[tokio::test]
    async fn speaks_mcp() {
        let init = handle(
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}),
        )
        .await
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert!(handle(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})).await.is_none());
        let list = handle(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"})).await.unwrap();
        let names: Vec<&str> =
            list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["relay_send", "relay_react", "relay_history"]);
        let missing = handle(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"relay_send","arguments":{"channel":"telegram"}}}))
            .await
            .unwrap();
        assert_eq!(missing["result"]["isError"], true);
        let unknown = handle(&json!({"jsonrpc":"2.0","id":4,"method":"nope"})).await.unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
    }

    #[test]
    fn builds_relay_requests() {
        let (m, path, body) = request_for(
            "relay_send",
            &json!({"channel":"telegram","chatId":"42","text":"hi","files":["/a.png"],"replyTo":"9"}),
        )
        .unwrap();
        assert_eq!((m, path.as_str()), (reqwest::Method::POST, "/v1/send"));
        assert_eq!(
            body,
            json!({"channel":"telegram","chatId":"42","text":"hi","files":["/a.png"],"replyTo":"9"})
        );
        let (m, _, q) =
            request_for("relay_history", &json!({"channel":"telegram","chatId":"42","limit":900})).unwrap();
        assert_eq!((m, q["limit"].as_u64()), (reqwest::Method::GET, Some(500)));
    }
}
