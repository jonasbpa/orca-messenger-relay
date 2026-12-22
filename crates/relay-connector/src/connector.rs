use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::sync::{mpsc, oneshot};

use crate::error::ConnectorError;
use crate::types::{
    Answer, AnswerResult, AuditEvent, Command, CommandResult, Inbound, InboundResult, InitializeParams,
    InitializeResult, LogLine, Pairing, Status, Stranger, StrangerResult,
};

/// A link between the relay and one messaging platform.
///
/// Built-in connectors implement this directly; external ones are wrapped by the relay's stdio
/// host, which implements it by speaking the JSON protocol. Both pass the same conformance suite.
#[async_trait]
pub trait Connector: Send + Sync + 'static {
    /// Implementation name (`telegram`, `whatsapp-rust`, `external`).
    fn kind(&self) -> &str;

    /// The handshake: returns identity and capabilities quickly, then connects in the
    /// background and reports progress through `ctx.events`.
    async fn start(&self, ctx: ConnectorContext) -> Result<InitializeResult, ConnectorError>;

    /// Runs a command (send, react, ...).
    async fn call(&self, command: Command) -> Result<CommandResult, ConnectorError>;

    /// Looks up an existing private chat's display name and username when supported.
    async fn private_chat_profile(&self, _id: &str) -> Option<(Option<String>, Option<String>)> {
        None
    }

    /// Disconnects. Called once, before the relay exits.
    async fn shutdown(&self) -> Result<(), ConnectorError>;
}

/// Small persistent key-value state a connector may keep in the relay's database (for example
/// the Telegram update offset). Keys are namespaced per connector instance by the relay.
pub trait StateStore: Send + Sync {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, value: &str);
}

/// In-memory [`StateStore`] (tests, conformance).
#[derive(Default)]
pub struct MemoryState(Mutex<HashMap<String, String>>);

impl StateStore for MemoryState {
    fn get(&self, key: &str) -> Option<String> {
        self.0.lock().ok()?.get(key).cloned()
    }

    fn set(&self, key: &str, value: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.insert(key.into(), value.into());
        }
    }
}

/// Everything a connector gets at start.
#[derive(Clone)]
pub struct ConnectorContext {
    pub params: InitializeParams,
    pub events: EventSink,
    pub state: Arc<dyn StateStore>,
}

/// An event from a connector to the relay. Inbound messages dominate the traffic, so their
/// variant is not boxed.
#[derive(Debug)]
#[non_exhaustive]
#[allow(clippy::large_enum_variant)]
pub enum Event {
    /// An allowed message from the owner. Reply once it is stored durably.
    Inbound {
        message: Inbound,
        reply: oneshot::Sender<Result<InboundResult, ConnectorError>>,
    },
    /// (1.2) Someone the connector does not forward wrote to the bot.
    Stranger {
        stranger: Stranger,
        reply: oneshot::Sender<Result<StrangerResult, ConnectorError>>,
    },
    /// A button tap or poll vote.
    Answer {
        answer: Answer,
        reply: oneshot::Sender<Result<AnswerResult, ConnectorError>>,
    },
    Status(Status),
    /// A (re)started connector finished its handshake: identity and current capabilities.
    Ready(InitializeResult),
    Pairing(Pairing),
    /// The relay could not run the connector (never sent by the connector itself). Cleared by
    /// the next good start.
    Problem(Problem),
    Log(LogLine),
    Audit(AuditEvent),
}

/// Why the relay could not run an external connector.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[non_exhaustive]
pub struct Problem {
    /// `missingRuntime`, `dependencies`, `protocol`, `crashed`, `needsReview`...
    pub code: String,
    /// What to do about it, in the relay's words.
    pub message: String,
    /// The connector's own last words (untrusted).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl Problem {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into(), detail: None }
    }
}

/// An event tagged with the connector instance that sent it.
#[derive(Debug)]
pub struct SourcedEvent {
    pub instance: String,
    pub event: Event,
}

/// Where a connector sends its events.
#[derive(Clone, Debug)]
pub struct EventSink {
    instance: String,
    tx: mpsc::Sender<SourcedEvent>,
}

impl EventSink {
    pub fn new(instance: impl Into<String>, tx: mpsc::Sender<SourcedEvent>) -> Self {
        Self { instance: instance.into(), tx }
    }

    /// A sink and the receiving end, for tests and harnesses.
    pub fn channel(instance: &str, capacity: usize) -> (Self, mpsc::Receiver<SourcedEvent>) {
        let (tx, rx) = mpsc::channel(capacity);
        (Self::new(instance, tx), rx)
    }

    pub fn instance(&self) -> &str {
        &self.instance
    }

    async fn send(&self, event: Event) -> Result<(), ConnectorError> {
        self.tx
            .send(SourcedEvent { instance: self.instance.clone(), event })
            .await
            .map_err(|_| ConnectorError::failed("the relay is shutting down"))
    }

    /// Hands a message to the relay and waits until it is stored. Only then may the connector
    /// acknowledge it on the platform (read receipt, update offset).
    pub async fn inbound(&self, message: Inbound) -> Result<InboundResult, ConnectorError> {
        let (reply, rx) = oneshot::channel();
        self.send(Event::Inbound { message, reply }).await?;
        rx.await.map_err(|_| ConnectorError::failed("the relay dropped the message"))?
    }

    /// (1.2) Tells the relay about someone it does not forward; returns whether the relay let
    /// them in (an invite) and what to reply.
    pub async fn stranger(&self, stranger: Stranger) -> Result<StrangerResult, ConnectorError> {
        let (reply, rx) = oneshot::channel();
        self.send(Event::Stranger { stranger, reply }).await?;
        rx.await.map_err(|_| ConnectorError::failed("the relay dropped the request"))?
    }

    /// Hands an answer to the relay and returns what to show.
    pub async fn answer(&self, answer: Answer) -> Result<AnswerResult, ConnectorError> {
        let (reply, rx) = oneshot::channel();
        self.send(Event::Answer { answer, reply }).await?;
        rx.await.map_err(|_| ConnectorError::failed("the relay dropped the answer"))?
    }

    pub async fn status(&self, status: Status) {
        let _ = self.send(Event::Status(status)).await;
    }

    pub async fn ready(&self, result: InitializeResult) {
        let _ = self.send(Event::Ready(result)).await;
    }

    pub async fn pairing(&self, pairing: Pairing) {
        let _ = self.send(Event::Pairing(pairing)).await;
    }

    pub async fn problem(&self, problem: Problem) {
        let _ = self.send(Event::Problem(problem)).await;
    }

    pub async fn log(&self, level: &str, message: impl Into<String>) {
        let _ = self.send(Event::Log(LogLine { level: level.into(), message: message.into() })).await;
    }

    pub async fn audit(&self, event: AuditEvent) {
        let _ = self.send(Event::Audit(event)).await;
    }
}
