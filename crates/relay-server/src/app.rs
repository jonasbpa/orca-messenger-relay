//! Runs the relay: store, connectors, replay of what a previous run left, the API, and a clean
//! stop (open batches flushed, connectors shut down).

use std::future::Future;
use std::sync::Arc;

use anyhow::Context;
use relay_store::Store;
use tracing::{info, warn};

use crate::api::router;
use crate::config::{BotConfig, Config};
use crate::core::{ConnectorFactory, Core, LegacyTelegram};

pub struct RunOptions {
    pub factory: ConnectorFactory,
    pub legacy_telegram: Option<LegacyTelegram>,
    /// Folder of the discovery files (`discovery.rs`); `None` writes none.
    pub discovery: Option<std::path::PathBuf>,
}

/// Says at start how a bot gets its messages.
fn report(bot: &BotConfig, several: bool) {
    let who = if several { format!("bot {}: ", bot.id) } else { String::new() };
    match (&bot.webhook.url, &bot.orca_bot_id) {
        (Some(_), _) => {}
        (None, _) if several => {
            warn!("{who}no url under [bot.webhook]: its messages wait until there is one.")
        }
        (None, Some(_)) => {
            warn!(
                "{who}RELAY_WEBHOOK_URL is not set: messages wait in the outbox for the Orca plugin to hand them over."
            )
        }
        (None, None) => warn!("{who}RELAY_WEBHOOK_URL is not set: inbound messages will be dropped."),
    }
    let d = bot.debounce;
    info!(
        "{who}debounce: {} ms quiet, {} ms max per batch (answers: {} ms, {} ms)",
        d.quiet_ms, d.max_wait_ms, d.answer_quiet_ms, d.answer_max_wait_ms
    );
}

/// How a run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// A stop signal or `POST /v1/shutdown`.
    Stopped,
    /// A connector edit through the API rewrote `relay.toml`: load it and run again.
    Restart,
}

/// Runs until `shutdown` resolves, the API asks for a stop, or a connector edit asks for a
/// restart.
pub async fn run(
    config: Config,
    options: RunOptions,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<Exit> {
    #[cfg(not(feature = "tls"))]
    if config.api.tls_cert.is_some() {
        anyhow::bail!("TLS is configured but this build has no `tls` feature");
    }
    for setting in &config.ignored {
        warn!("ignored setting {setting}");
    }
    std::fs::create_dir_all(&config.state_dir)
        .with_context(|| format!("cannot create {}", config.state_dir.display()))?;
    std::fs::create_dir_all(&config.inbox_dir)
        .with_context(|| format!("cannot create {}", config.inbox_dir.display()))?;
    let store = match config.central {
        Some(_) => crate::recovery::open_connections(&config.database)?,
        None => Store::open(&config.database)?,
    };
    if config.central.is_some() {
        if crate::moves::settle(&config, &store).await {
            return Ok(Exit::Restart);
        }
        crate::bots::clear_removed(&config.state_dir);
    }
    for bot in config.bots() {
        report(&bot, config.central.is_some());
    }
    for p in config.central.iter().flat_map(|c| &c.problems) {
        warn!("{} {}: {}", p.section, p.id, p.message);
    }
    if config.api.token.is_none() && config.central.is_none() {
        warn!("RELAY_API_TOKEN is not set: the API refuses every call.");
    }
    let listen = config.api.listen;
    let tls = config.api.tls_cert.clone().zip(config.api.tls_key.clone());
    let core = Core::new(config, store, options.factory, options.legacy_telegram)?;
    for bot in core.bots.running() {
        bot.transcriber.report();
    }

    let listener =
        tokio::net::TcpListener::bind(listen).await.with_context(|| format!("cannot listen on {listen}"))?;
    let bound = listener.local_addr()?;
    if core.central() {
        crate::recovery::started(&core.config.state_dir);
    }
    // From here on a stop is heard, also while the connectors start.
    let mut stop = core.stream_stop.subscribe();
    let asked = core.clone();
    tokio::spawn(async move {
        tokio::select! {
            () = shutdown => {}
            () = asked.stop_requested() => if asked.restart_requested() {
                info!("restarting with the edited configuration");
            } else {
                info!("stop requested through the API");
            },
        }
        if asked.central() {
            crate::recovery::ended(&asked.config.state_dir);
        }
        asked.stream_stop.send_replace(true);
    });
    let discovery = options.discovery.as_ref().and_then(|dir| {
        let mut address = bound;
        if address.ip().is_unspecified() {
            let loopback = if address.is_ipv4() {
                std::net::Ipv4Addr::LOCALHOST.into()
            } else {
                std::net::Ipv6Addr::LOCALHOST.into()
            };
            address.set_ip(loopback);
        }
        if !address.ip().is_loopback() {
            return None;
        }
        let scheme = if tls.is_some() { "https" } else { "http" };
        let url = format!("{scheme}://{address}");
        match core.announce_in(dir, bound.port(), &url) {
            Ok(path) => Some(path),
            Err(e) => {
                warn!("could not write the discovery file in {}: {e}", dir.display());
                None
            }
        }
    });
    if core.central() {
        crate::moves::open_doors(&core).await;
    }
    let trial = core.central() && crate::trial::asked(&core.config.state_dir);
    if trial {
        core.trial.begin();
    }
    core.start_connectors().await;
    core.rearm_leaves();
    if trial {
        // Connection states are heard; messages, new and old, wait until the update is approved.
        info!("an update is being checked: messages wait");
        core.listen();
        let core = core.clone();
        tokio::spawn(async move {
            if crate::trial::approved(&core.config.state_dir, core.stream_stop.subscribe()).await {
                core.replay();
                core.take_kept();
            } else {
                core.trial.fail();
            }
        });
    } else {
        core.replay();
        core.take_kept();
        core.listen();
    }

    let summary = format!(
        "relay listening on {}://{listen} ({}, connectors: {})",
        if tls.is_some() { "https" } else { "http" },
        match core.config.central {
            Some(_) => format!("bots: {} of {}", core.bots.running().len(), core.bots.all().len()),
            None if core.config.webhook.url.is_some() => "webhook: set".into(),
            None => "webhook: NOT SET".into(),
        },
        if core.handles().is_empty() {
            "none".to_string()
        } else {
            core.handles().iter().map(|h| h.config.id.clone()).collect::<Vec<_>>().join(", ")
        }
    );
    info!("{summary}");
    let app = router(core.clone());
    let wait_stop = async move {
        let _ = stop.wait_for(|s| *s).await;
    };
    let served = match tls {
        #[cfg(feature = "tls")]
        Some((cert, key)) => crate::tls::serve(listener, app, &cert, &key, wait_stop).await,
        #[cfg(not(feature = "tls"))]
        Some(_) => anyhow::bail!("TLS is configured but this build has no `tls` feature"),
        None => axum::serve(listener, app.into_make_service_with_connect_info::<crate::api::Peer>())
            .with_graceful_shutdown(wait_stop)
            .await
            .map_err(anyhow::Error::from),
    };
    if served.is_err() && core.central() {
        // An API that cannot be served, with a wrong certificate for example, is no crash.
        crate::recovery::ended(&core.config.state_dir);
    }
    served?;
    info!("stopping");
    if let Some(path) = &discovery {
        crate::discovery::remove(path);
    }
    crate::moves::close_doors(&core);
    core.shutdown().await;
    Ok(if core.restart_requested() { Exit::Restart } else { Exit::Stopped })
}

/// Opens the store and builds the hub without serving (tests, tools).
pub fn build(config: Config, options: RunOptions) -> anyhow::Result<Arc<Core>> {
    let store = Store::open(&config.database)?;
    Core::new(config, store, options.factory, options.legacy_telegram)
}
