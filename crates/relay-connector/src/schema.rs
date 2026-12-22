//! JSON Schema of the protocol, generated from the Rust types. `orca-relay schema` writes it to
//! `schema/v1/`, where CI checks that it is up to date.

use schemars::{JsonSchema, Schema, schema_for};
use serde_json::{Value, json};

use crate::types::*;

fn entry<T: JsonSchema>() -> Value {
    let schema: Schema = schema_for!(T);
    schema.to_value()
}

/// `(file name, schema)` for every protocol message, and the connector manifest.
pub fn protocol_schemas() -> Vec<(&'static str, Value)> {
    vec![
        ("initialize.params.json", entry::<InitializeParams>()),
        ("initialize.result.json", entry::<InitializeResult>()),
        ("capabilities.json", entry::<Capabilities>()),
        ("inbound.params.json", entry::<Inbound>()),
        ("inbound.result.json", entry::<InboundResult>()),
        ("stranger.params.json", entry::<Stranger>()),
        ("stranger.result.json", entry::<StrangerResult>()),
        ("answer.params.json", entry::<Answer>()),
        ("answer.result.json", entry::<AnswerResult>()),
        ("status.params.json", entry::<Status>()),
        ("pairing.params.json", entry::<Pairing>()),
        ("log.params.json", entry::<LogLine>()),
        ("audit.params.json", entry::<AuditEvent>()),
        ("send.text.params.json", entry::<SendText>()),
        ("send.file.params.json", entry::<SendFile>()),
        ("send.poll.params.json", entry::<SendPoll>()),
        ("send.poll.result.json", entry::<PollSent>()),
        ("send.sticker.params.json", entry::<SendSticker>()),
        ("send.location.params.json", entry::<SendLocation>()),
        ("send.contact.params.json", entry::<SendContact>()),
        ("send.result.json", entry::<Sent>()),
        ("edit.params.json", entry::<Edit>()),
        ("delete.params.json", entry::<Delete>()),
        ("react.params.json", entry::<React>()),
        ("typing.params.json", entry::<Typing>()),
        ("media.download.params.json", entry::<MediaDownload>()),
        ("media.download.result.json", entry::<Downloaded>()),
        ("group.leave.params.json", entry::<LeaveGroup>()),
        ("health.result.json", entry::<Health>()),
        ("test.simulateInbound.params.json", entry::<SimulateInbound>()),
        ("test.simulateInbound.result.json", entry::<Simulated>()),
        // Not a message: the file that describes a connector folder.
        ("connector-manifest.json", entry::<crate::manifest::Manifest>()),
    ]
}

/// Schema of an incoming message by method, for validation (`None` for unknown methods).
pub fn params_schema(method: &str) -> Option<Value> {
    let name = format!("{method}.params.json");
    protocol_schemas().into_iter().find(|(file, _)| *file == name).map(|(_, s)| s)
}

/// Schema of a result by method.
pub fn result_schema(method: &str) -> Option<Value> {
    let name = match method {
        "send.text" | "send.file" | "send.sticker" | "send.location" | "send.contact" => {
            "send.result.json".to_string()
        }
        m => format!("{m}.result.json"),
    };
    protocol_schemas().into_iter().find(|(file, _)| *file == name).map(|(_, s)| s)
}

/// An index listing every schema file.
pub fn index() -> Value {
    let files: Vec<&str> = protocol_schemas().iter().map(|(f, _)| *f).collect();
    json!({ "protocol": PROTOCOL_VERSION, "files": files })
}
