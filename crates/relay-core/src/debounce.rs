//! Groups consecutive items per key (chat) into one batch. Each item restarts the quiet timer;
//! the batch closes once the chat stayed quiet for `quiet` and no item is still pending, or at
//! `max_wait` after its first item (then it waits for pending items, each bounded by
//! `pending_timeout`). Batches of one key are flushed in order, one at a time.
//!
//! An item may bring its own timing (an answer to a question: shorter): its quiet time replaces
//! the batch's after it, and its max wait can only bring the batch's deadline closer. It joins
//! the chat's open batch like any other item, so everything waiting goes out together.
//!
//! The state lives in one task; timers and work report back to it as messages.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;
/// Sends one closed batch; an error fails every item of the batch.
pub type FlushFn<T> = Arc<dyn Fn(String, Vec<T>) -> BoxFuture<Result<(), String>> + Send + Sync>;
type Fallback<T> = Box<dyn FnOnce(String) -> T + Send>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DebounceOptions {
    /// Quiet time after the last item of a chat before its batch is sent.
    pub quiet: Duration,
    /// Longest a batch stays open after its first item, however busy the chat is.
    pub max_wait: Duration,
    /// Longest one item may stay pending (download, transcription) before its fallback is used.
    pub pending_timeout: Duration,
    /// Pending bound while shutting down, so a stop is not held up by a transcription.
    pub shutdown_pending_timeout: Duration,
}

/// Timing of one item: overrides the debouncer's own for the batch it joins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BatchTiming {
    pub quiet: Duration,
    pub max_wait: Duration,
}

enum Msg<T> {
    Add {
        key: String,
        timing: Option<BatchTiming>,
        work: BoxFuture<Result<T, String>>,
        fallback: Fallback<T>,
        done: oneshot::Sender<Result<(), String>>,
    },
    Settled {
        entry: u64,
        value: Result<T, String>,
    },
    PendingTimeout {
        entry: u64,
        generation: u64,
    },
    Quiet {
        key: String,
        batch: u64,
        generation: u64,
    },
    Max {
        key: String,
        batch: u64,
        generation: u64,
    },
    Flushed {
        key: String,
        result: Result<(), String>,
    },
    FlushAll {
        done: oneshot::Sender<()>,
    },
    OpenKeys {
        reply: oneshot::Sender<Vec<String>>,
    },
}

struct Entry<T> {
    value: Option<T>,
    fallback: Option<Fallback<T>>,
    done: Option<oneshot::Sender<Result<(), String>>>,
    timer: u64,
    key: String,
    batch: u64,
}

impl<T> Entry<T> {
    fn pending(&self) -> bool {
        self.value.is_none()
    }
}

struct Batch {
    id: u64,
    entries: Vec<u64>,
    quiet_elapsed: bool,
    deadline: Option<Instant>,
    quiet_gen: u64,
    max_gen: u64,
}

struct Actor<T> {
    options: DebounceOptions,
    flush: FlushFn<T>,
    tx: mpsc::UnboundedSender<Msg<T>>,
    entries: HashMap<u64, Entry<T>>,
    open: HashMap<String, Batch>,
    closed: HashMap<String, VecDeque<Batch>>,
    in_flight: HashMap<String, Vec<u64>>,
    closing: bool,
    waiters: Vec<oneshot::Sender<()>>,
    next_id: u64,
}

/// Handle to a debouncer; cheap to clone.
pub struct Debouncer<T> {
    tx: mpsc::UnboundedSender<Msg<T>>,
}

impl<T> Clone for Debouncer<T> {
    fn clone(&self) -> Self {
        Self { tx: self.tx.clone() }
    }
}

impl<T: Send + 'static> Debouncer<T> {
    /// Starts the debouncer on the current Tokio runtime.
    pub fn new(options: DebounceOptions, flush: FlushFn<T>) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let actor = Actor {
            options,
            flush,
            tx: tx.clone(),
            entries: HashMap::new(),
            open: HashMap::new(),
            closed: HashMap::new(),
            in_flight: HashMap::new(),
            closing: false,
            waiters: Vec::new(),
            next_id: 0,
        };
        tokio::spawn(actor.run(rx));
        Self { tx }
    }

    /// Adds an item whose content may still be on its way (`work`). It joins the chat's open
    /// batch at once (in call order). The returned future resolves when that batch was flushed
    /// and fails when the flush failed. `fallback` builds the item when the work fails or
    /// times out; `timing` overrides the quiet time and max wait for this item.
    pub fn add(
        &self,
        key: impl Into<String>,
        work: impl Future<Output = Result<T, String>> + Send + 'static,
        fallback: impl FnOnce(String) -> T + Send + 'static,
        timing: Option<BatchTiming>,
    ) -> impl Future<Output = Result<(), String>> + Send + 'static {
        let (done, rx) = oneshot::channel();
        let sent = self.tx.send(Msg::Add {
            key: key.into(),
            timing,
            work: Box::pin(work),
            fallback: Box::new(fallback),
            done,
        });
        async move {
            if sent.is_err() {
                return Err("debouncer stopped".to_string());
            }
            rx.await.unwrap_or_else(|_| Err("debouncer stopped".into()))
        }
    }

    /// Closes every open batch now and waits until all were flushed (pending items get the
    /// shutdown timeout). Items added afterwards are flushed at once.
    pub async fn flush_all(&self) {
        let (done, rx) = oneshot::channel();
        if self.tx.send(Msg::FlushAll { done }).is_ok() {
            let _ = rx.await;
        }
    }

    /// Chats with an open batch (not yet closed).
    pub async fn open_keys(&self) -> Vec<String> {
        let (reply, rx) = oneshot::channel();
        if self.tx.send(Msg::OpenKeys { reply }).is_err() {
            return Vec::new();
        }
        rx.await.unwrap_or_default()
    }
}

impl<T: Send + 'static> Actor<T> {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Msg<T>>) {
        while let Some(msg) = rx.recv().await {
            match msg {
                Msg::Add { key, timing, work, fallback, done } => self.add(key, timing, work, fallback, done),
                Msg::Settled { entry, value } => {
                    let value = match value {
                        Ok(v) => Some(v),
                        Err(reason) => {
                            self.entries.get_mut(&entry).and_then(|e| e.fallback.take()).map(|f| f(reason))
                        }
                    };
                    self.settle(entry, value);
                }
                Msg::PendingTimeout { entry, generation } => {
                    let value = self
                        .entries
                        .get_mut(&entry)
                        .filter(|e| e.timer == generation && e.pending())
                        .and_then(|e| e.fallback.take())
                        .map(|f| f("timed out".to_string()));
                    self.settle(entry, value);
                }
                Msg::Quiet { key, batch, generation } => {
                    if let Some(b) =
                        self.open.get_mut(&key).filter(|b| b.id == batch && b.quiet_gen == generation)
                    {
                        b.quiet_elapsed = true;
                        self.check(&key);
                    }
                }
                Msg::Max { key, batch, generation } => {
                    if self.open.get(&key).is_some_and(|b| b.id == batch && b.max_gen == generation) {
                        self.close(&key);
                    }
                }
                Msg::Flushed { key, result } => {
                    for id in self.in_flight.remove(&key).unwrap_or_default() {
                        if let Some(mut e) = self.entries.remove(&id)
                            && let Some(done) = e.done.take()
                        {
                            let _ = done.send(result.clone());
                        }
                    }
                    self.try_flush(&key);
                    self.notify_idle();
                }
                Msg::FlushAll { done } => {
                    self.closing = true;
                    let pending: Vec<u64> =
                        self.entries.iter().filter(|(_, e)| e.pending()).map(|(id, _)| *id).collect();
                    for id in pending {
                        self.arm_pending(id, self.options.shutdown_pending_timeout);
                    }
                    let keys: Vec<String> = self.open.keys().cloned().collect();
                    for key in keys {
                        self.close(&key);
                    }
                    self.waiters.push(done);
                    self.notify_idle();
                }
                Msg::OpenKeys { reply } => {
                    let _ = reply.send(self.open.keys().cloned().collect());
                }
            }
        }
    }

    fn spawn_after(&self, after: Duration, msg: Msg<T>) {
        let tx = self.tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(after).await;
            let _ = tx.send(msg);
        });
    }

    fn arm_pending(&mut self, id: u64, after: Duration) {
        let Some(e) = self.entries.get_mut(&id) else { return };
        e.timer += 1;
        let generation = e.timer;
        self.spawn_after(after, Msg::PendingTimeout { entry: id, generation });
    }

    fn add(
        &mut self,
        key: String,
        timing: Option<BatchTiming>,
        work: BoxFuture<Result<T, String>>,
        fallback: Fallback<T>,
        done: oneshot::Sender<Result<(), String>>,
    ) {
        let timing =
            timing.unwrap_or(BatchTiming { quiet: self.options.quiet, max_wait: self.options.max_wait });
        let now = Instant::now();
        self.next_id += 1;
        let batch_id = self.next_id;
        let batch = self.open.entry(key.clone()).or_insert_with(|| Batch {
            id: batch_id,
            entries: Vec::new(),
            quiet_elapsed: false,
            deadline: None,
            quiet_gen: 0,
            max_gen: 0,
        });
        let deadline = now + timing.max_wait;
        let mut max_timer = None;
        if batch.deadline.is_none_or(|d| deadline < d) {
            batch.deadline = Some(deadline);
            batch.max_gen += 1;
            max_timer = Some(Msg::Max { key: key.clone(), batch: batch.id, generation: batch.max_gen });
        }
        self.next_id += 1;
        let id = self.next_id;
        batch.entries.push(id);
        let batch_id = batch.id;
        let mut quiet_timer = None;
        if !self.closing {
            batch.quiet_gen += 1;
            batch.quiet_elapsed = false;
            quiet_timer = Some(Msg::Quiet { key: key.clone(), batch: batch_id, generation: batch.quiet_gen });
        }
        if let Some(msg) = max_timer {
            self.spawn_after(timing.max_wait, msg);
        }
        if let Some(msg) = quiet_timer {
            self.spawn_after(timing.quiet, msg);
        }

        self.entries.insert(
            id,
            Entry {
                value: None,
                fallback: Some(fallback),
                done: Some(done),
                timer: 0,
                key: key.clone(),
                batch: batch_id,
            },
        );
        let bound =
            if self.closing { self.options.shutdown_pending_timeout } else { self.options.pending_timeout };
        self.arm_pending(id, bound);
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let value = work.await;
            let _ = tx.send(Msg::Settled { entry: id, value });
        });
        if self.closing {
            self.close(&key);
        }
    }

    fn settle(&mut self, id: u64, value: Option<T>) {
        let Some(value) = value else { return };
        let Some(e) = self.entries.get_mut(&id).filter(|e| e.pending()) else { return };
        e.value = Some(value);
        e.fallback = None;
        let key = e.key.clone();
        let batch = e.batch;
        if self.open.get(&key).is_some_and(|b| b.id == batch) {
            self.check(&key);
        } else {
            self.try_flush(&key);
        }
    }

    fn check(&mut self, key: &str) {
        let ready = self.open.get(key).is_some_and(|b| {
            b.quiet_elapsed && b.entries.iter().all(|id| self.entries.get(id).is_none_or(|e| !e.pending()))
        });
        if ready {
            self.close(key);
        }
    }

    /// Takes the batch out of the open set and queues its flush after the chat's previous one.
    fn close(&mut self, key: &str) {
        if let Some(batch) = self.open.remove(key) {
            self.closed.entry(key.to_string()).or_default().push_back(batch);
            self.try_flush(key);
        }
    }

    /// Starts the next flush of a chat once the previous one finished and its items are ready.
    fn try_flush(&mut self, key: &str) {
        if self.in_flight.contains_key(key) {
            return;
        }
        let Some(queue) = self.closed.get_mut(key) else { return };
        let ready = queue
            .front()
            .is_some_and(|b| b.entries.iter().all(|id| self.entries.get(id).is_none_or(|e| !e.pending())));
        if !ready {
            return;
        }
        let Some(batch) = queue.pop_front() else { return };
        if queue.is_empty() {
            self.closed.remove(key);
        }
        let items: Vec<T> = batch
            .entries
            .iter()
            .filter_map(|id| self.entries.get_mut(id).and_then(|e| e.value.take()))
            .collect();
        self.in_flight.insert(key.to_string(), batch.entries);
        let flush = self.flush.clone();
        let tx = self.tx.clone();
        let key = key.to_string();
        tokio::spawn(async move {
            let result = flush(key.clone(), items).await;
            let _ = tx.send(Msg::Flushed { key, result });
        });
    }

    fn notify_idle(&mut self) {
        if self.closing && self.open.is_empty() && self.closed.is_empty() && self.in_flight.is_empty() {
            for w in self.waiters.drain(..) {
                let _ = w.send(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    type Log = Arc<Mutex<Vec<(String, Vec<String>)>>>;

    fn options() -> DebounceOptions {
        DebounceOptions {
            quiet: Duration::from_millis(8_000),
            max_wait: Duration::from_millis(30_000),
            pending_timeout: Duration::from_millis(60_000),
            shutdown_pending_timeout: Duration::from_millis(3_000),
        }
    }

    fn answer_timing() -> Option<BatchTiming> {
        Some(BatchTiming { quiet: Duration::from_millis(3_000), max_wait: Duration::from_millis(10_000) })
    }

    fn debouncer() -> (Debouncer<String>, Log) {
        let log: Log = Arc::default();
        let l = log.clone();
        let d = Debouncer::new(
            options(),
            Arc::new(move |key, items| {
                l.lock().unwrap().push((key, items));
                Box::pin(async { Ok(()) })
            }),
        );
        (d, log)
    }

    fn add(d: &Debouncer<String>, key: &str, item: &str) -> BoxFuture<Result<(), String>> {
        let item = item.to_string();
        Box::pin(d.add(key, async move { Ok(item) }, |r| format!("fallback ({r})"), None))
    }

    fn add_answer(d: &Debouncer<String>, key: &str, item: &str) {
        let item = item.to_string();
        drop(d.add(key, async move { Ok(item) }, |r| r, answer_timing()));
    }

    async fn advance(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        // Let the actor and spawned tasks run.
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
    }

    fn flushed(log: &Log) -> Vec<(String, Vec<String>)> {
        log.lock().unwrap().clone()
    }

    fn batch(key: &str, items: &[&str]) -> (String, Vec<String>) {
        (key.into(), items.iter().map(|s| s.to_string()).collect())
    }

    #[tokio::test(start_paused = true)]
    async fn sends_a_single_message_once_the_chat_stayed_quiet() {
        let (d, log) = debouncer();
        let done = tokio::spawn(add(&d, "a", "hi"));
        advance(7_999).await;
        assert!(flushed(&log).is_empty());
        advance(1).await;
        assert_eq!(flushed(&log), vec![batch("a", &["hi"])]);
        assert_eq!(done.await.unwrap(), Ok(()));
    }

    #[tokio::test(start_paused = true)]
    async fn merges_a_burst_each_message_restarting_the_quiet_timer() {
        let (d, log) = debouncer();
        drop(add(&d, "a", "one"));
        advance(5_000).await;
        drop(add(&d, "a", "two"));
        advance(7_000).await;
        assert!(flushed(&log).is_empty());
        advance(1_000).await;
        assert_eq!(flushed(&log), vec![batch("a", &["one", "two"])]);
    }

    #[tokio::test(start_paused = true)]
    async fn closes_a_long_burst_at_the_max_wait() {
        let (d, log) = debouncer();
        for i in 0..7 {
            drop(add(&d, "a", &format!("m{i}")));
            advance(5_000).await;
        }
        assert_eq!(flushed(&log), vec![batch("a", &["m0", "m1", "m2", "m3", "m4", "m5"])]);
        advance(8_000).await;
        assert_eq!(
            flushed(&log),
            vec![batch("a", &["m0", "m1", "m2", "m3", "m4", "m5"]), batch("a", &["m6"])]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_chats_independent() {
        let (d, log) = debouncer();
        drop(add(&d, "a", "a1"));
        advance(4_000).await;
        drop(add(&d, "b", "b1"));
        advance(4_000).await;
        assert_eq!(flushed(&log), vec![batch("a", &["a1"])]);
        advance(4_000).await;
        assert_eq!(flushed(&log), vec![batch("a", &["a1"]), batch("b", &["b1"])]);
    }

    #[tokio::test(start_paused = true)]
    async fn holds_the_batch_open_while_work_is_pending() {
        let (d, log) = debouncer();
        let (tx, rx) = oneshot::channel::<String>();
        drop(d.add("a", async move { Ok(rx.await.unwrap()) }, |r| r, None));
        advance(2_000).await;
        drop(add(&d, "a", "text after the voice note"));
        advance(20_000).await;
        assert!(flushed(&log).is_empty());
        tx.send("voice: hello".into()).unwrap();
        advance(0).await;
        assert_eq!(flushed(&log), vec![batch("a", &["voice: hello", "text after the voice note"])]);
    }

    #[tokio::test(start_paused = true)]
    async fn pending_timeout_uses_the_fallback() {
        let (d, log) = debouncer();
        drop(d.add(
            "a",
            std::future::pending::<Result<String, String>>(),
            |r| format!("fallback ({r})"),
            None,
        ));
        advance(30_000).await;
        drop(add(&d, "a", "after the cap"));
        advance(10_000).await;
        assert!(flushed(&log).is_empty());
        advance(20_000).await; // 60 s after the first item
        // Closed at the max wait: the next message started its own batch, sent after this one.
        assert_eq!(
            flushed(&log),
            vec![batch("a", &["fallback (timed out)"]), batch("a", &["after the cap"])]
        );
        advance(60_000).await;
        assert_eq!(flushed(&log).len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn uses_the_fallback_when_the_work_fails() {
        let (d, log) = debouncer();
        drop(d.add("a", async { Err::<String, _>("boom".to_string()) }, |r| format!("fallback ({r})"), None));
        advance(8_000).await;
        assert_eq!(flushed(&log), vec![batch("a", &["fallback (boom)"])]);
    }

    #[tokio::test(start_paused = true)]
    async fn flushes_open_batches_at_shutdown_bounding_pending_work() {
        let (d, log) = debouncer();
        drop(add(&d, "a", "a1"));
        drop(d.add("b", std::future::pending::<Result<String, String>>(), |r| format!("b1 ({r})"), None));
        advance(1_000).await;
        let mut keys = d.open_keys().await;
        keys.sort();
        assert_eq!(keys, vec!["a", "b"]);
        let d2 = d.clone();
        let all = tokio::spawn(async move { d2.flush_all().await });
        advance(0).await;
        assert_eq!(flushed(&log), vec![batch("a", &["a1"])]);
        advance(3_000).await;
        all.await.unwrap();
        assert_eq!(flushed(&log), vec![batch("a", &["a1"]), batch("b", &["b1 (timed out)"])]);
        drop(add(&d, "a", "late"));
        advance(0).await;
        assert_eq!(flushed(&log).last().unwrap(), &batch("a", &["late"]));
    }

    #[tokio::test(start_paused = true)]
    async fn fails_every_item_of_a_batch_whose_flush_failed() {
        let d: Debouncer<String> =
            Debouncer::new(options(), Arc::new(|_, _| Box::pin(async { Err("webhook down".to_string()) })));
        let one = tokio::spawn(add(&d, "a", "1"));
        let two = tokio::spawn(add(&d, "a", "2"));
        advance(8_000).await;
        assert_eq!(one.await.unwrap(), Err("webhook down".into()));
        assert_eq!(two.await.unwrap(), Err("webhook down".into()));
    }

    #[tokio::test(start_paused = true)]
    async fn flushes_the_batches_of_one_chat_in_order() {
        let order: Arc<Mutex<Vec<String>>> = Arc::default();
        let gate = Arc::new(tokio::sync::Notify::new());
        let (o, g) = (order.clone(), gate.clone());
        let d: Debouncer<String> = Debouncer::new(
            options(),
            Arc::new(move |_, items: Vec<String>| {
                let (o, g) = (o.clone(), g.clone());
                Box::pin(async move {
                    if items[0] == "first" {
                        g.notified().await;
                    }
                    o.lock().unwrap().push(items[0].clone());
                    Ok(())
                })
            }),
        );
        drop(add(&d, "a", "first"));
        advance(8_000).await;
        drop(add(&d, "a", "second"));
        advance(8_000).await;
        assert!(order.lock().unwrap().is_empty());
        gate.notify_one();
        advance(0).await;
        assert_eq!(*order.lock().unwrap(), vec!["first", "second"]);
    }

    #[tokio::test(start_paused = true)]
    async fn answers_close_together_go_as_one_batch_after_their_quiet_time() {
        let (d, log) = debouncer();
        add_answer(&d, "a", "A1");
        advance(2_000).await;
        add_answer(&d, "a", "B2");
        advance(2_999).await;
        assert!(flushed(&log).is_empty());
        advance(1).await;
        assert_eq!(flushed(&log), vec![batch("a", &["A1", "B2"])]);
    }

    #[tokio::test(start_paused = true)]
    async fn closes_a_run_of_answers_at_their_max_wait() {
        let (d, log) = debouncer();
        for i in 0..6 {
            add_answer(&d, "a", &format!("q{i}"));
            advance(2_000).await;
        }
        assert_eq!(flushed(&log), vec![batch("a", &["q0", "q1", "q2", "q3", "q4"])]);
        advance(1_000).await;
        assert_eq!(flushed(&log).last().unwrap(), &batch("a", &["q5"]));
    }

    #[tokio::test(start_paused = true)]
    async fn folds_typed_messages_into_the_answer() {
        let (d, log) = debouncer();
        drop(add(&d, "a", "typed"));
        advance(1_000).await;
        add_answer(&d, "a", "A1");
        advance(3_000).await;
        assert_eq!(flushed(&log), vec![batch("a", &["typed", "A1"])]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_typed_message_after_an_answer_stays_within_the_answer_deadline() {
        let (d, log) = debouncer();
        add_answer(&d, "a", "A1");
        advance(2_500).await;
        drop(add(&d, "a", "typed"));
        advance(7_499).await;
        assert!(flushed(&log).is_empty());
        advance(1).await;
        assert_eq!(flushed(&log), vec![batch("a", &["A1", "typed"])]);
    }

    #[tokio::test(start_paused = true)]
    async fn never_pushes_an_earlier_deadline_further_out() {
        let log: Log = Arc::default();
        let l = log.clone();
        let mut opts = options();
        opts.quiet = Duration::from_millis(5_000);
        opts.max_wait = Duration::from_millis(12_000);
        let d: Debouncer<String> = Debouncer::new(
            opts,
            Arc::new(move |key, items| {
                l.lock().unwrap().push((key, items));
                Box::pin(async { Ok(()) })
            }),
        );
        drop(add(&d, "a", "t0")); // closes at 12 s at the latest
        advance(4_000).await;
        add_answer(&d, "a", "A1"); // its own cap would be 14 s
        advance(2_000).await;
        drop(add(&d, "a", "t1"));
        advance(3_000).await;
        drop(add(&d, "a", "t2")); // quiet until 14 s
        advance(2_999).await;
        assert!(flushed(&log).is_empty());
        advance(1).await; // 12 s
        assert_eq!(flushed(&log), vec![batch("a", &["t0", "A1", "t1", "t2"])]);
    }
}
