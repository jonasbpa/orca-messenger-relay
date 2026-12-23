//! The event loops: one per connection, so a connection whose events cannot be handled leaves
//! the others hearing. A loop that ends unexpectedly starts again and goes on with the next
//! event; the one it stopped at is answered with an error by its dropped reply.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use relay_connector::SourcedEvent;
use tokio::sync::{mpsc, watch};
use tracing::error;

use crate::core::Core;

/// Events a connection may have waiting.
const WAITING: usize = 1024;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd)]
enum Phase {
    /// Events wait: what a previous run left is replayed first.
    Held,
    Listening,
    Closed,
}

pub(crate) struct Loops {
    /// The sender of each connection's loop, by id; `None` before the start and after the end.
    senders: Mutex<Option<HashMap<String, mpsc::Sender<SourcedEvent>>>>,
    phase: watch::Sender<Phase>,
}

impl Default for Loops {
    fn default() -> Self {
        Self { senders: Mutex::new(None), phase: watch::channel(Phase::Held).0 }
    }
}

impl Loops {
    pub fn open(&self) {
        *self.senders.lock().unwrap_or_else(|e| e.into_inner()) = Some(HashMap::new());
    }

    pub fn listen(&self) {
        self.phase.send_if_modified(|p| {
            let held = *p == Phase::Held;
            if held {
                *p = Phase::Listening;
            }
            held
        });
    }

    /// Ends every loop. Connectors keep their senders: without this a loop (and the hub it
    /// holds) would outlive a restart.
    pub fn close(&self) {
        self.senders.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.phase.send_replace(Phase::Closed);
    }

    /// Forgets a removed connection; its loop ends once its connector is gone.
    pub fn remove(&self, id: &str) {
        if let Some(s) = self.senders.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            s.remove(id);
        }
    }

    /// Where a connection sends its events, with a loop that handles them. `None` when the
    /// relay is not running.
    pub fn sender(&self, core: &Arc<Core>, id: &str) -> Option<mpsc::Sender<SourcedEvent>> {
        let mut senders = self.senders.lock().unwrap_or_else(|e| e.into_inner());
        let senders = senders.as_mut()?;
        if let Some(tx) = senders.get(id) {
            return Some(tx.clone());
        }
        let (tx, rx) = mpsc::channel(WAITING);
        senders.insert(id.to_string(), tx.clone());
        let core = core.clone();
        tokio::spawn(supervise(id.to_string(), rx, self.phase.subscribe(), move |ev| {
            let core = core.clone();
            async move { core.on_event(ev).await }
        }));
        Some(tx)
    }
}

/// Handles events one after the other until the channel or the relay closes.
async fn supervise<E, F, Fut>(id: String, rx: mpsc::Receiver<E>, mut phase: watch::Receiver<Phase>, handle: F)
where
    E: Send + 'static,
    F: Fn(E) -> Fut + Clone + Send + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    if phase.wait_for(|p| *p != Phase::Held).await.is_err() {
        return;
    }
    let rx = Arc::new(tokio::sync::Mutex::new(rx));
    loop {
        let (rx, mut phase, handle) = (rx.clone(), phase.clone(), handle.clone());
        let run = tokio::spawn(async move {
            let mut rx = rx.lock().await;
            loop {
                // Nothing of the select lives while an event is handled.
                let ev = tokio::select! {
                    biased;
                    _ = async { phase.wait_for(|p| *p == Phase::Closed).await.is_ok() } => None,
                    ev = rx.recv() => ev,
                };
                match ev {
                    Some(ev) => handle(ev).await,
                    None => break,
                }
            }
        });
        match run.await {
            Err(e) if e.is_panic() => {
                error!("connector {id}: an event could not be handled; its event loop starts again")
            }
            _ => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_loop_goes_on_after_an_event_that_breaks_it() {
        let (tx, rx) = mpsc::channel::<u32>(8);
        let (phase, seen) = (watch::channel(Phase::Held).0, Arc::new(Mutex::new(Vec::new())));
        let log = seen.clone();
        let task = tokio::spawn(supervise("c".into(), rx, phase.subscribe(), move |n| {
            let log = log.clone();
            async move {
                assert_ne!(n, 2, "this event breaks the loop");
                log.lock().unwrap().push(n);
            }
        }));
        for n in 1..=3 {
            tx.send(n).await.unwrap();
        }
        tokio::task::yield_now().await;
        assert!(seen.lock().unwrap().is_empty(), "events wait for the replay");
        phase.send_replace(Phase::Listening);
        for _ in 0..200 {
            if seen.lock().unwrap().len() == 2 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(*seen.lock().unwrap(), [1, 3]);
        // The sender is still there, as a connector's is after a stop.
        phase.send_replace(Phase::Closed);
        tokio::time::timeout(std::time::Duration::from_secs(5), task).await.unwrap().unwrap();
    }
}
