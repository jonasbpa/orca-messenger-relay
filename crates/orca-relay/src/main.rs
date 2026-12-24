//! `orca-relay`: the relay itself (`run`) and the tools around it (send, history, pairing,
//! autostart, import, conformance).

mod client;
mod doctor;
mod import;
mod init;
mod mcp;
mod pair;
mod service;
mod setup;
mod transcription;

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};
use relay_connector::Connector;
use relay_server::config::ConnectorConfig;
use relay_server::{ConnectorFactory, LegacyTelegram, RunOptions};

#[derive(Parser)]
#[command(name = "orca-relay", version, about = "WhatsApp/Telegram gateway for an Orca bot")]
struct Cli {
    #[command(flatten)]
    global: Global,
    #[command(subcommand)]
    command: Option<Cmd>,
}

#[derive(Args, Clone, Default)]
pub struct Global {
    /// relay.toml to use (default: ./relay.toml, then the user config folder).
    #[arg(long, global = true, env = "RELAY_CONFIG")]
    pub config: Option<PathBuf>,
    /// .env file to read RELAY_* variables from (default: ./.env when present).
    #[arg(long, global = true)]
    pub env_file: Option<PathBuf>,
    /// Read no .env file, not even ./.env (the installed service uses it when the relay was
    /// set up without one).
    #[arg(long, global = true, conflicts_with = "env_file")]
    pub no_env_file: bool,
}

#[derive(Subcommand)]
#[allow(clippy::large_enum_variant)] // parsed once per process
enum Cmd {
    /// Run the relay (the default).
    Run(RunArgs),
    /// Send a message, files, a question, a sticker, a location or a contact.
    Send(client::SendArgs),
    /// React to a message ("" removes the reaction).
    React(client::ReactArgs),
    /// Turn the typing indicator on or off.
    Typing(client::TypingArgs),
    /// Edit a message the bot sent.
    Edit(client::EditArgs),
    /// Delete a message the bot sent.
    Delete(client::DeleteArgs),
    /// Recent messages of a chat.
    History(client::HistoryArgs),
    /// Download an attachment by its URL (relays on another machine).
    Fetch(client::FetchArgs),
    /// Show the pairing QR code or code of a connector (WhatsApp).
    Pair(pair::PairArgs),
    /// Connectors, webhook and queue status of the running relay.
    Status(client::ApiArgs),
    /// Turn on a bot or connection that waits after repeated crashes; without one, list them.
    TurnOn(client::TurnOnArgs),
    /// Exit 0 when the relay answers on its health endpoint (container health checks).
    Health(client::ApiArgs),
    /// Check configuration, ports, webhook, transcription and connectors.
    Doctor,
    /// Configuration tools.
    #[command(subcommand)]
    Config(ConfigCmd),
    /// Write a relay.toml with a fresh API token.
    Init(init::InitArgs),
    /// Print a new random token (API, admin).
    Token,
    /// Start the relay at logon (Windows Task Scheduler, systemd --user, macOS LaunchAgent).
    Service(service::ServiceArgs),
    /// Import the state and settings of a relay of the previous (TypeScript) generation.
    Import(import::ImportArgs),
    /// Write the Telegram update offset back into a previous relay's database (rollback).
    ExportOffset(import::ExportOffsetArgs),
    /// Run the connector conformance suite.
    Conformance(ConformanceArgs),
    /// Write (or check) the protocol JSON Schema.
    Schema(SchemaArgs),
    /// Serve MCP on stdio: tools an Orca bot uses to answer through its relay (the Orca plugin
    /// offers it to the agents Orca launches).
    Mcp(McpArgs),
    /// Show or set up voice note transcription of a relay on this computer (for agents: no
    /// token needed, it uses the relay's discovery file).
    Transcription(transcription::TranscriptionArgs),
    /// Print where orca-relay keeps its configuration, data and discovery files (JSON).
    Paths,
}

#[derive(Args, Default)]
struct McpArgs {
    /// The Orca bot (id or name) whose relay to use; default: the bot.json of the current folder,
    /// else the only relay running. The Orca plugin registers the server with it.
    #[arg(long, env = "ORCA_RELAY_BOT")]
    bot: Option<String>,
}

#[derive(Args, Default)]
struct RunArgs {
    /// Also write the log to this file (appended).
    #[arg(long)]
    log_file: Option<PathBuf>,
    /// Write no discovery file (the Orca plugin and `orca-relay mcp` then cannot find this relay).
    #[arg(long)]
    no_discovery: bool,
    /// Stop (as on Ctrl+C) when standard input closes: a parent that starts the relay (the Orca
    /// plugin) ends it by closing the pipe, and its death ends the relay too.
    #[arg(long)]
    exit_with_stdin: bool,
}

#[derive(Subcommand)]
enum ConfigCmd {
    /// Validate the configuration and print it with secrets masked.
    Check,
}

#[derive(Args)]
struct ConformanceArgs {
    /// A built-in connector to test (telegram, whatsapp-rust).
    #[arg(long, conflicts_with = "command")]
    builtin: Option<String>,
    /// A connector folder with an `orca-connector.json`, run the way the Orca panel runs it.
    #[arg(long, conflicts_with_all = ["command", "builtin"])]
    folder: Option<PathBuf>,
    /// Sender id the fixtures use as the owner (the connector's allowlist in the run).
    #[arg(long)]
    allowed: Vec<String>,
    /// Print the report as JSON.
    #[arg(long)]
    json: bool,
    /// The external connector's command and arguments.
    #[arg(last = true)]
    command: Vec<String>,
}

#[derive(Args)]
struct SchemaArgs {
    #[arg(long, default_value = "schema/v1")]
    out: PathBuf,
    /// Fail when the files on disk differ from the generated schema.
    #[arg(long)]
    check: bool,
}

/// Built-in connectors of this build.
pub fn factory() -> ConnectorFactory {
    Arc::new(|c: &ConnectorConfig| -> Option<Arc<dyn Connector>> {
        match c.kind.as_str() {
            #[cfg(feature = "telegram")]
            "telegram" => Some(Arc::new(relay_connector_telegram::TelegramConnector::new())),
            #[cfg(feature = "whatsapp-rust")]
            "whatsapp-rust" => Some(Arc::new(relay_connector_whatsapp_rust::WhatsAppConnector::new())),
            _ => None,
        }
    })
}

fn legacy_telegram() -> Option<LegacyTelegram> {
    #[cfg(feature = "telegram")]
    {
        Some(Arc::new(|json: &str, allowed: &[String]| {
            relay_connector_telegram::legacy_pending(json, allowed)
        }))
    }
    #[cfg(not(feature = "telegram"))]
    {
        None
    }
}

fn init_logging(file: Option<&PathBuf>) -> anyhow::Result<()> {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_env("RELAY_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let builder = tracing_subscriber::fmt().with_env_filter(filter).with_target(false);
    match file {
        Some(path) => {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let f = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
            builder.with_ansi(false).with_writer(std::sync::Mutex::new(f)).init();
        }
        None => builder.with_writer(std::io::stderr).init(),
    }
    Ok(())
}

/// Resolves (for every waiter, also later ones) once standard input reaches its end or fails.
fn watch_stdin() -> tokio::sync::watch::Receiver<bool> {
    let (tx, rx) = tokio::sync::watch::channel(false);
    std::thread::spawn(move || {
        let mut buf = [0u8; 256];
        let mut stdin = std::io::stdin();
        while matches!(std::io::Read::read(&mut stdin, &mut buf), Ok(n) if n > 0) {}
        let _ = tx.send(true);
    });
    rx
}

/// A stop signal, or the end of standard input with `--exit-with-stdin`.
async fn shutdown_signal(stdin: Option<tokio::sync::watch::Receiver<bool>>) {
    let closed = async move {
        match stdin {
            Some(mut rx) => {
                let _ = rx.wait_for(|c| *c).await;
                tracing::info!("standard input closed: stopping");
            }
            None => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        () = os_signal() => {}
        () = closed => {}
    }
}

async fn os_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("signal handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn run(global: &Global, args: RunArgs) -> anyhow::Result<()> {
    init_logging(args.log_file.as_ref())?;
    let loaded = setup::load(global).map_err(|e| anyhow::anyhow!(e))?;
    if let Some(path) = &loaded.file {
        tracing::info!("configuration: {}", path.display());
    }
    let mut config = loaded.config;
    let stdin_watch = args.exit_with_stdin.then(watch_stdin);
    loop {
        let discovery = if args.no_discovery { None } else { setup::discovery_dir() };
        let options = RunOptions { factory: factory(), legacy_telegram: legacy_telegram(), discovery };
        let stop = shutdown_signal(stdin_watch.clone());
        match relay_server::run(config.clone(), options, stop).await? {
            relay_server::Exit::Stopped => return Ok(()),
            // A connector edit through the API rewrote relay.toml (it was checked before it was
            // written). Should the environment make it fail now, keep the settings that ran.
            relay_server::Exit::Restart => match setup::load(global) {
                Ok(loaded) => config = loaded.config,
                Err(e) => {
                    tracing::error!("the edited configuration does not load, keeping the last one: {e}")
                }
            },
        }
    }
}

async fn conformance(mut args: ConformanceArgs) -> anyhow::Result<bool> {
    if let Some(folder) = &args.folder {
        let folder = std::path::absolute(folder)?;
        let review = relay_server::custom::review(&folder, &[]).map_err(|p| anyhow::anyhow!(p.message))?;
        if args.allowed.is_empty() {
            args.allowed.extend(review.check_sender());
        }
        let external = review.external();
        let log = external.log.clone();
        let report =
            relay_conformance::run(relay_conformance::Target::External(external), args.allowed).await;
        if !report.passed() {
            for line in log.lock().map(|l| l.clone()).unwrap_or_default() {
                eprintln!("{line}");
            }
        }
        return print_report(&report, args.json);
    }
    let target = match (&args.builtin, args.command.is_empty()) {
        (Some(kind), _) => {
            let kind = kind.clone();
            let config = ConnectorConfig {
                id: "conformance".into(),
                kind: kind.clone(),
                channel: kind.clone(),
                command: vec![],
                settings: serde_json::json!({}),
                enabled: true,
                ..Default::default()
            };
            let f = factory();
            if f(&config).is_none() {
                anyhow::bail!("this build has no built-in connector {kind}");
            }
            relay_conformance::Target::Builtin(Arc::new(move || f(&config).expect("checked above")))
        }
        (None, false) => relay_conformance::Target::Command(args.command.clone()),
        (None, true) => anyhow::bail!("give --folder <folder>, --builtin <kind> or `-- <command> [args...]`"),
    };
    let report = relay_conformance::run(target, args.allowed).await;
    print_report(&report, args.json)
}

fn print_report(report: &relay_conformance::Report, json: bool) -> anyhow::Result<bool> {
    if json {
        println!("{}", serde_json::to_string_pretty(report)?);
    } else {
        print!("{}", report.text());
    }
    Ok(report.passed())
}

fn schema(args: SchemaArgs) -> anyhow::Result<bool> {
    let mut files = relay_connector::schema::protocol_schemas();
    files.push(("index.json", relay_connector::schema::index()));
    let mut same = true;
    for (name, value) in files {
        let path = args.out.join(name);
        let text = format!("{}\n", serde_json::to_string_pretty(&value)?);
        if args.check {
            let current = std::fs::read_to_string(&path).unwrap_or_default().replace("\r\n", "\n");
            if current != text {
                eprintln!("out of date: {}", path.display());
                same = false;
            }
        } else {
            std::fs::create_dir_all(&args.out)?;
            std::fs::write(&path, text)?;
        }
    }
    if args.check && !same {
        eprintln!("run `orca-relay schema` and commit the result");
    }
    Ok(same)
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("orca-relay: {e}");
            return ExitCode::FAILURE;
        }
    };
    let global = cli.global.clone();
    let result: anyhow::Result<bool> = runtime.block_on(async move {
        match cli.command.unwrap_or(Cmd::Run(RunArgs::default())) {
            Cmd::Run(args) => run(&global, args).await.map(|()| true),
            Cmd::Send(a) => client::send(&global, a).await,
            Cmd::React(a) => client::react(&global, a).await,
            Cmd::Typing(a) => client::typing(&global, a).await,
            Cmd::Edit(a) => client::edit(&global, a).await,
            Cmd::Delete(a) => client::delete(&global, a).await,
            Cmd::History(a) => client::history(&global, a).await,
            Cmd::Fetch(a) => client::fetch(&global, a).await,
            Cmd::Status(a) => client::status(&global, a).await,
            Cmd::TurnOn(a) => client::turn_on(&global, a).await,
            Cmd::Health(a) => client::health(&global, a).await,
            Cmd::Pair(a) => pair::pair(&global, a).await,
            Cmd::Doctor => doctor::doctor(&global).await,
            Cmd::Config(ConfigCmd::Check) => setup::check(&global),
            Cmd::Init(a) => init::init(a),
            Cmd::Token => {
                println!("{}", init::token()?);
                Ok(true)
            }
            Cmd::Service(c) => service::service(&global, c).await,
            Cmd::Import(a) => import::import(&global, a).await,
            Cmd::ExportOffset(a) => import::export_offset(&global, a),
            Cmd::Conformance(a) => conformance(a).await,
            Cmd::Schema(a) => schema(a),
            Cmd::Mcp(a) => mcp::serve(a.bot).await,
            Cmd::Transcription(a) => transcription::transcription(a).await,
            Cmd::Paths => {
                println!(
                    "{}",
                    serde_json::json!({
                        "configDir": setup::user_config_dir(),
                        "dataDir": setup::user_data_dir(),
                        "discoveryDir": setup::discovery_dir(),
                        "version": env!("CARGO_PKG_VERSION"),
                        "databaseVersion": relay_store::SCHEMA_VERSION,
                        "features": { "transcriptionSetup": true, "transcriptionCli": true, "mcpBot": true, "mcpExactBot": true, "severalBots": true, "moves": true },
                        "build": relay_server::core::build_info(false),
                    })
                );
                Ok(true)
            }
        }
    });
    match result {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("orca-relay: {e:#}");
            ExitCode::FAILURE
        }
    }
}
