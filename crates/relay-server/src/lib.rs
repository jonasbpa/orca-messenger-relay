//! The orca-relay runtime: configuration, the bot-facing API, webhook delivery with debounce,
//! the connector host (built-in and external connectors), and voice-note transcription.

mod answers;
pub mod api;
pub mod app;
pub mod audit;
pub mod bot;
mod bots;
pub mod central;
pub mod config;
mod connectors;
pub mod core;
pub mod custom;
pub mod discovery;
mod events;
pub mod files;
mod forward;
pub mod jobs;
pub mod manage;
mod moves;
pub mod outbox;
pub mod private_file;
pub mod process;
mod recovery;
pub mod requests;
mod send;
pub mod signing;
pub mod stdio;
#[cfg(feature = "tls")]
mod tls;
pub mod transcriber;
mod transfer;
mod trial;

pub use app::{Exit, RunOptions, build, run};
pub use config::Config;
pub use core::{ConnectorFactory, Core, LegacyTelegram, VERSION};
pub use send::SendError;
pub use transfer::as_file;
