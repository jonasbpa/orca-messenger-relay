//! Platform-neutral logic of orca-relay: the Orca webhook body (schema 1), per-chat debounce,
//! quote resolution, questions (buttons and polls), request validation and chunking. Pure or
//! timer-only code with unit tests; I/O lives in `relay-server`.

pub mod chunk;
pub mod debounce;
pub mod history;
pub mod mime;
pub mod questions;
pub mod request;
pub mod time;
pub mod webhook;
