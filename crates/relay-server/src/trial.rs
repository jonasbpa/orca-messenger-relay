//! The start after an update that changes the databases. The Orca plugin copies them first and
//! leaves the file [`FILE`]; while it is there the relay connects and answers its API, and
//! messages wait at their platform. The plugin then deletes the file, or stops this program and
//! puts the old one back with the copies, which lack nothing: nobody took a message in between.

use std::path::Path;
use std::time::Duration;

use tokio::sync::watch;

const FILE: &str = "checking-update";
/// The plugin can end before it decides. Bots must not stay silent for that.
const AT_MOST: Duration = Duration::from_secs(180);

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Waiting,
    Passed,
    Failed,
}

pub(crate) struct Trial(watch::Sender<State>);

impl Default for Trial {
    fn default() -> Self {
        Self(watch::channel(State::Passed).0)
    }
}

impl Trial {
    pub fn begin(&self) {
        self.0.send_replace(State::Waiting);
    }

    pub fn pass(&self) {
        self.0.send_replace(State::Passed);
    }

    pub fn fail(&self) {
        self.0.send_replace(State::Failed);
    }

    pub fn waiting(&self) -> bool {
        *self.0.borrow() == State::Waiting
    }

    /// Waits for the decision; whether messages may be taken now.
    pub async fn passed(&self) -> bool {
        self.0.subscribe().wait_for(|s| *s != State::Waiting).await.is_ok_and(|s| *s == State::Passed)
    }
}

pub(crate) fn asked(relay_dir: &Path) -> bool {
    relay_dir.join(FILE).is_file()
}

/// Waits until the file is gone. It stays when the relay stops first: that says that no message
/// was taken since the copies were made.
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
