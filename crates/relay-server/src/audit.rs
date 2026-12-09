//! Append-only JSONL record of relay events (`<state dir>/audit.jsonl`). It never holds message
//! text.

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};
use tracing::warn;

#[derive(Clone)]
pub struct Audit {
    file: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl Audit {
    pub fn new(state_dir: &std::path::Path) -> Self {
        let _ = std::fs::create_dir_all(state_dir);
        Self { file: state_dir.join("audit.jsonl"), lock: Arc::default() }
    }

    /// Writes `{"ts": ..., "event": ..., ...fields}`.
    pub fn write(&self, event: &str, fields: Value) {
        let mut entry = Map::new();
        entry.insert("ts".into(), json!(relay_core::time::iso_ms(relay_core::time::now_ms())));
        entry.insert("event".into(), json!(event));
        if let Value::Object(f) = fields {
            for (k, v) in f {
                if k != "ts" && k != "event" {
                    entry.insert(k, v);
                }
            }
        }
        let line = format!("{}\n", Value::Object(entry));
        let _guard = self.lock.lock();
        let result = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file)
            .and_then(|mut f| f.write_all(line.as_bytes()));
        if result.is_err() {
            warn!("could not write the audit log");
        }
    }
}
