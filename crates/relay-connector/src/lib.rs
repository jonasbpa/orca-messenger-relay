//! The connector side of orca-relay: the [`Connector`] trait every messaging platform link
//! implements, the protocol v1 wire types, the JSON-RPC transport external connectors speak, and
//! the protocol's JSON Schema. See `docs/connector-protocol.md`.

mod connector;
mod error;
pub mod rpc;
pub mod schema;
mod types;

pub use connector::{Connector, ConnectorContext, Event, EventSink, MemoryState, SourcedEvent, StateStore};
pub use error::*;
pub use types::*;
