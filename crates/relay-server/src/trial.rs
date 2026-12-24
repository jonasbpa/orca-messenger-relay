//! The start after an update that changes the databases. The Orca plugin copies them first and
//! leaves the file [`FILE`]; while it is there the relay connects and answers its API, and no bot
//! gets a message. The plugin then deletes the file, or stops this program and puts the old one
//! back with the copies.
//!
//! The copies lack what arrived in between. Telegram offers that again, so there it is left
//! unanswered. Other platforms do not: it goes into the file [`KEPT`], outside the databases, and
//! the next program to take messages, new or old, begins with it.

use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use relay_connector::{Answer, Inbound, Stranger};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

const FILE: &str = "checking-update";
pub(crate) const KEPT: &str = "arrived-while-checking.jsonl";
/// The plugin can end before it decides. Bots must not stay silent for that.
const AT_MOST: Duration = Duration::from_secs(180);

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Waiting,
    Passed,
    Failed,
}

/// Something a connection reported while nobody could take it.
#[derive(Serialize, Deserialize)]
pub(crate) struct Kept {
    pub connection: String,
    /// Whose chat a message was sent in. It stays that bot's, whoever has the chat later.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    pub event: What,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum What {
    Inbound(Box<Inbound>),
    Stranger(Stranger),
    Answer(Answer),
}

pub(crate) struct Trial {
    state: watch::Sender<State>,
    /// Held while [`KEPT`] is written or read, so nothing is added to it after it was taken in.
    file: Mutex<()>,
}

impl Default for Trial {
    fn default() -> Self {
        Self { state: watch::channel(State::Passed).0, file: Mutex::default() }
    }
}

impl Trial {
    pub fn begin(&self) {
        self.state.send_replace(State::Waiting);
    }

    /// From now on messages are taken, first those that were kept. `take` answers whether it
    /// could; the rest stays until a bot or connection is turned on, or the next start.
    pub fn pass(&self, relay_dir: &Path, take: impl Fn(&Kept) -> bool) {
        let _file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        let path = relay_dir.join(KEPT);
        if let Ok(text) = std::fs::read_to_string(&path) {
            let left: String = text
                .lines()
                .filter(|line| match serde_json::from_str::<Kept>(line) {
                    Ok(kept) => !take(&kept),
                    Err(e) => {
                        tracing::error!("a message kept during an update cannot be read: {e}");
                        false
                    }
                })
                .map(|line| format!("{line}\n"))
                .collect();
            let done = match left.is_empty() {
                true => std::fs::remove_file(&path),
                false => crate::private_file::replace(&path, left.as_bytes()),
            };
            if let Err(e) = done {
                tracing::error!("could not clear {}: {e}", path.display());
            }
        }
        self.state.send_replace(State::Passed);
    }

    pub fn fail(&self) {
        self.state.send_replace(State::Failed);
    }

    pub fn waiting(&self) -> bool {
        *self.state.borrow() == State::Waiting
    }

    /// Whether messages are taken now.
    pub fn over(&self) -> bool {
        *self.state.borrow() == State::Passed
    }

    /// Waits for the decision; whether messages may be taken now.
    pub async fn passed(&self) -> bool {
        self.state.subscribe().wait_for(|s| *s != State::Waiting).await.is_ok_and(|s| *s == State::Passed)
    }

    /// Writes down what cannot be taken yet. `false`: it can by now.
    pub fn keep(&self, relay_dir: &Path, kept: &Kept) -> std::io::Result<bool> {
        let _file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        if self.over() {
            return Ok(false);
        }
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(relay_dir.join(KEPT))?;
        let mut line = serde_json::to_vec(kept)?;
        line.push(b'\n');
        file.write_all(&line)?;
        file.sync_data()?;
        Ok(true)
    }
}

pub(crate) fn asked(relay_dir: &Path) -> bool {
    relay_dir.join(FILE).is_file()
}

/// Waits until the file is gone. It stays when the relay stops first: that says that the databases
/// have no message the copies lack.
pub(crate) async fn approved(relay_dir: &Path, mut stop: watch::Receiver<bool>) -> bool {
    let file = relay_dir.join(FILE);
    let until = tokio::time::Instant::now() + AT_MOST;
    while file.exists() {
        if tokio::time::Instant::now() >= until {
            tracing::warn!("nobody decided about the update: the bots take messages now");
            if let Err(e) = std::fs::remove_file(&file) {
                tracing::error!("could not delete {}: {e}", file.display());
            }
            break;
        }
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return false,
            () = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
    !*stop.borrow()
}
