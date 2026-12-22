//! The connector side of orca-relay: the [`Connector`] trait every messaging platform link
//! implements, the protocol v1 wire types, the JSON-RPC transport external connectors speak, and
//! the protocol's JSON Schema. See `docs/connector-protocol.md`.

mod connector;
mod error;
pub mod manifest;
pub mod rpc;
pub mod schema;
mod types;

pub use connector::{
    Connector, ConnectorContext, Event, EventSink, MemoryState, Problem, SourcedEvent, StateStore,
};
pub use error::*;
pub use types::*;

/// Variables of the relay's own environment that hold secrets: never passed to a child process
/// (connectors, transcription, service tools, a connector under conformance test).
pub const SECRET_ENV: &[&str] = &[
    // The webhook URL can carry the hook's credential.
    "RELAY_WEBHOOK_URL",
    "RELAY_API_TOKEN",
    "RELAY_API_TOKEN_FILE",
    "RELAY_ADMIN_TOKEN",
    "RELAY_ADMIN_TOKEN_FILE",
    "RELAY_WEBHOOK_TOKEN",
    "RELAY_WEBHOOK_TOKEN_FILE",
    "RELAY_WEBHOOK_SIGNING_KEY",
    "RELAY_WEBHOOK_SIGNING_KEY_FILE",
    "RELAY_BRIDGE_TOKEN",
    "RELAY_TELEGRAM_BOT_TOKEN",
    "RELAY_TELEGRAM_BOT_TOKEN_FILE",
];
