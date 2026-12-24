//! Forwards every allowed inbound message to the Orca bot through its webhook. Consecutive
//! messages of a chat are debounced into one POST; answers to questions join the same batch with
//! a shorter timing. A relay that serves an Orca bot but has no webhook yet keeps each batch in
//! the outbox instead, until the webhook is set (`outbox.rs`).

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use relay_connector::{Capability, Command, Inbound, MediaDownload, MessageKind, SendText};
use relay_core::history::{Direction, HistoryRecord};
use relay_core::time::{now_ms, parse_iso};
use relay_core::webhook::{
    RETRY_DELAYS_MS, WEBHOOK_SCHEMA, WebhookMessage, WebhookPayload, merge_messages, retryable, to_payload,
    transcript_echo,
};
use serde_json::json;
use tracing::{error, info, warn};

use crate::bot::Bot;
use crate::files::file_id;
use crate::signing;

const POST_TIMEOUT: Duration = Duration::from_secs(30);
/// One short webhook attempt per batch while stopping; what fails is replayed on the next start.
const SHUTDOWN_POST_TIMEOUT: Duration = Duration::from_secs(5);
/// Longest wait between two tries of a batch whose credentials the webhook rejected.
const REJECTED_RETRY_MAX: Duration = Duration::from_secs(600);
const TEST_CHANNEL: &str = "relay-test";
pub(crate) const TEST_BUFFER_CHANNEL: &str = ":relay-test";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Delivery {
    Delivered,
    CredentialsRejected,
    Failed,
}

/// One message (or answer) waiting in a chat's batch.
#[derive(Debug, Clone)]
pub struct Item {
    pub channel: String,
    pub chat: String,
    /// The inbound message; `None` for an answer to a question.
    pub message: Option<Inbound>,
    pub payload: WebhookMessage,
    /// Kept in the buffer until done with.
    pub persisted: bool,
    /// Its media was still on its way when the relay stopped: replay it rather than send it bare.
    pub cut_short: bool,
}

/// Identity of an inbound event for the in-memory dedupe.
pub(crate) fn dedupe_key(channel: &str, message: &Inbound) -> String {
    format!("{channel}|{}|{}", message.chat, relay_store::buffer_id(message))
}

pub(crate) fn batch_key(channel: &str, chat: &str) -> String {
    format!("{channel}\u{1f}{chat}")
}

impl Bot {
    /// Queues a message in its chat's batch. The future resolves once that batch is done with
    /// (delivered, or the owner told it was not) and fails when the relay stopped first (the
    /// message stays buffered for the next start). A message seen before resolves at once.
    /// With `turn`, its files wait for that lock and the attempt is counted then.
    pub(crate) fn process(
        self: &Arc<Self>,
        channel: &str,
        message: Inbound,
        turn: Option<Arc<tokio::sync::Mutex<()>>>,
    ) -> impl std::future::Future<Output = Result<(), String>> + Send + 'static {
        let fresh = self.first_sight(dedupe_key(channel, &message));
        let bot = self.clone();
        let fallback_bot = self.clone();
        let fallback_message = message.clone();
        let channel_name = channel.to_string();
        let fallback_channel = channel.to_string();
        let added = fresh.then(|| {
            self.debouncer.add(
                batch_key(channel, &message.chat),
                async move {
                    let _turn = match turn {
                        Some(turn) => {
                            let turn = turn.lock_owned().await;
                            let _ = bot.store.buffer_attempt(&channel_name, &message);
                            Some(turn)
                        }
                        None => None,
                    };
                    let chat = message.chat.clone();
                    let full = bot.with_media(&channel_name, message).await;
                    let payload = bot.payload(&channel_name, &full).await;
                    if bot.shared {
                        // What is left is waiting for the webhook: a relay that ends meanwhile
                        // did not end because of this message.
                        let _ = bot.store.buffer_reset_attempts(&channel_name, &full);
                    }
                    Ok(Item {
                        channel: channel_name,
                        chat,
                        message: Some(full),
                        payload,
                        persisted: true,
                        cut_short: false,
                    })
                },
                move |reason| Item {
                    channel: fallback_channel.clone(),
                    chat: fallback_message.chat.clone(),
                    payload: fallback_bot.fallback(&fallback_channel, &fallback_message, &reason),
                    message: Some(fallback_message),
                    persisted: true,
                    cut_short: fallback_bot.stopping(),
                },
                None,
            )
        });
        async move {
            match added {
                Some(done) => done.await,
                None => Ok(()),
            }
        }
    }

    /// The owner's answer to a question (button tap, poll vote). It joins the chat's batch with
    /// the short answer timing, so taps close together reach the bot as one POST, together with any
    /// typed messages still waiting. Later taps on the same message are another call with its own
    /// `eventId`: Orca folds calls of one subject into its unfinished run, which may never look at
    /// the later body. Answers are not replayed after a crash.
    pub(crate) fn forward_answer(self: &Arc<Self>, channel: &str, mut payload: WebhookMessage) {
        // The same labels as ordinary messages (`quoted.from` is the bot).
        self.decorate(&mut payload);
        let item = Item {
            channel: channel.into(),
            chat: payload.chat_id.clone(),
            message: None,
            payload,
            persisted: false,
            cut_short: false,
        };
        let fallback = item.clone();
        let done = self.debouncer.add(
            batch_key(channel, &item.chat),
            async move { Ok(item) },
            move |_| fallback,
            Some(self.answer_timing()),
        );
        tokio::spawn(async move {
            if let Err(e) = done.await {
                error!("answer not forwarded: {e}");
            }
        });
    }

    /// Downloads media the connector left for later (`ref`), inside the batch's window.
    async fn with_media(&self, channel: &str, mut message: Inbound) -> Inbound {
        let Some(media) = message.media.as_mut() else { return message };
        let (Some(reference), None, None) = (media.reference.clone(), &media.path, &media.error) else {
            return message;
        };
        let Some(handle) = self.connection(channel) else { return message };
        let mut cmd = MediaDownload::default();
        cmd.chat = message.chat.clone();
        cmd.message_id = message.id.clone();
        cmd.reference = reference;
        cmd.mime = media.mime.clone();
        cmd.file_name = media.file_name.clone();
        match handle.call(Command::MediaDownload(cmd)).await {
            Ok(relay_connector::CommandResult::Downloaded(d)) => {
                let from = self.hub().filter(|h| h.central()).map(|h| h.media_dir(&handle.config.id));
                media.path =
                    Some(from.map_or_else(|| d.path.clone(), |from| self.adopt_file(&from, &d.path)));
            }
            Ok(_) => media.error = Some("download failed".into()),
            Err(e) => {
                warn!("download failed: {e}");
                media.error = Some(match e.kind {
                    relay_connector::ErrorKind::TooLarge => e.message,
                    _ => "download failed".into(),
                });
            }
        }
        message
    }

    /// Webhook message for an inbound message, with its transcript (voice notes).
    async fn payload(&self, channel: &str, message: &Inbound) -> WebhookMessage {
        let stored = self.stored_quote(channel, message);
        let mut payload = to_payload(channel, message, &self.config.inbox_dir, stored.as_ref());
        self.decorate(&mut payload);
        let path = payload.attachments.first().map(|a| a.path.clone());
        if let (MessageKind::Audio, Some(path)) = (message.kind, path)
            && self.config.transcription.enabled()
        {
            let (transcript, error) = match self.transcriber.unavailable() {
                Some(problem) => (None, Some(problem)),
                None => {
                    let t = self.transcriber.transcribe(Path::new(&path)).await;
                    (t.text, t.error)
                }
            };
            payload.transcript = transcript.clone();
            // The audio file still goes along as an attachment; say why there is no transcript.
            if let (Some(e), None) = (&error, &payload.media_error) {
                payload.media_error = Some(format!("not transcribed: {e}"));
                payload.media_error_late = true;
            }
            // A replayed voice note (the relay stopped before its batch was done) was echoed already.
            let echoed =
                self.store.replied(channel, &payload.chat_id, &payload.message_id, "relay").unwrap_or(false);
            if self.config.transcription.echo && !echoed {
                self.echo(
                    channel,
                    message,
                    &payload,
                    transcript_echo(transcript.as_deref(), error.as_deref()),
                )
                .await;
            }
        }
        payload
    }

    /// The message without its media work, when the download or transcription took too long.
    fn fallback(&self, channel: &str, message: &Inbound, reason: &str) -> WebhookMessage {
        if !self.stopping() {
            warn!("message {} went without its media: {reason}", message.id);
        }
        let stored = self.stored_quote(channel, message);
        let mut payload = to_payload(channel, message, &self.config.inbox_dir, stored.as_ref());
        self.decorate(&mut payload);
        if payload.media_error.is_none() {
            let what = if message.kind == MessageKind::Audio && self.config.transcription.enabled() {
                "not transcribed"
            } else {
                "media not processed"
            };
            payload.media_error = Some(format!("{what}: {reason}"));
            payload.media_error_late = true;
        }
        payload
    }

    /// Labels and download URLs the configuration asks for.
    fn decorate(&self, payload: &mut WebhookMessage) {
        if let Some(q) = payload.quoted.as_mut() {
            q.from = self.config.webhook.label(&q.from);
        }
        if let Some(base) = &self.config.public_url {
            let quoted = payload.quoted.iter_mut().flat_map(|q| q.attachments.iter_mut().flatten());
            for a in payload.attachments.iter_mut().chain(quoted) {
                if let Some(id) = file_id(&self.config.inbox_dir, Path::new(&a.path)) {
                    a.url = Some(format!("{base}/v1/files/{id}"));
                }
            }
        }
    }

    /// The history's copy of the quoted message, to fill what the platform did not send.
    fn stored_quote(&self, channel: &str, message: &Inbound) -> Option<HistoryRecord> {
        let q = message.quoted.as_ref()?;
        self.store.find(channel, &message.chat, &q.id).ok().flatten()
    }

    /// Replies to the voice note with its transcript (or a failure notice), kept in the history.
    async fn echo(&self, channel: &str, message: &Inbound, payload: &WebhookMessage, text: String) {
        let Some((handle, chat)) = self.reach(channel, &message.chat) else { return };
        let mut cmd = SendText::default();
        cmd.chat = chat;
        cmd.text = text.clone();
        cmd.reply_to = handle.caps().supports(Capability::Reply).then(|| message.id.clone());
        match handle.call(Command::SendText(cmd)).await {
            Ok(result) => self.store.record(&HistoryRecord {
                channel: channel.into(),
                chat_id: payload.chat_id.clone(),
                message_id: result.message_id().map(String::from),
                direction: Direction::Out,
                from: "relay".into(),
                text,
                reply_to: Some(payload.message_id.clone()),
                ts: now_ms(),
                ..Default::default()
            }),
            Err(e) => warn!("could not echo the transcript: {e}"),
        }
    }

    /// One webhook POST for a closed batch of one chat.
    pub(crate) async fn deliver(self: &Arc<Self>, items: Vec<Item>) -> Result<(), String> {
        let Some(first) = items.first() else { return Ok(()) };
        let (channel, chat) = (first.channel.clone(), first.chat.clone());
        let mut payload = merge_messages(items.iter().map(|i| i.payload.clone()).collect());
        let answers = items.iter().filter(|i| i.message.is_none()).count();
        let count = format!(
            "{} {channel} message(s){}",
            items.len(),
            if answers > 0 { format!(" ({answers} answer(s))") } else { String::new() }
        );
        if items.iter().any(|i| i.cut_short) {
            // Kept whole in the buffer, so the next start downloads and transcribes again and
            // sends the batch once, complete.
            warn!("stopping: {count} still processing media; kept for the next start");
            return Err("media still processing at shutdown".into());
        }
        let url = self.config.webhook.url.clone();
        // Messages by their identity; an answer (never replayed) by its content. Scoped to this
        // installation, so another relay never produces the same id.
        let members: Vec<String> = std::iter::once(format!("installation|{}", self.installation))
            .chain(items.iter().map(|i| match &i.message {
                Some(m) => dedupe_key(&i.channel, m),
                None => format!("answer|{}", serde_json::to_string(&i.payload).unwrap_or_default()),
            }))
            .collect();
        let batch_id = signing::batch_id(&members);
        payload.event_id = Some(batch_id.clone());
        let mut delivered = false;
        match &url {
            None if self.config.orca_bot_id.is_some() => {
                // No webhook yet: the batch waits for one, or for a client that takes it.
                if !self
                    .wait_in_outbox(&batch_id, self.put_outbox(&batch_id, &channel, &chat, &payload, false))
                    .await
                {
                    info!("stopping: {count} not taken from the outbox yet; kept for the next start");
                    return Err("not taken from the outbox before shutdown".into());
                }
                delivered = true;
                self.audit.write("relay-outbox", json!({"channel": channel, "messages": items.len()}));
                info!("{count} taken from the outbox by a client");
            }
            None => warn!("RELAY_WEBHOOK_URL is not set: dropped {count}."),
            Some(url) => {
                let result = self.post(url, &payload, &batch_id).await;
                delivered = result == Delivery::Delivered;
                self.report_delivery(result);
                let mut fields = json!({"channel": channel, "delivered": delivered, "messages": items.len()});
                if answers > 0 {
                    fields["answers"] = json!(answers);
                }
                self.audit.write("relay-forward", fields);
                if result == Delivery::CredentialsRejected {
                    for item in &items {
                        if let (true, Some(message)) = (item.persisted, &item.message) {
                            let _ = self.store.buffer_reset_attempts(&item.channel, message);
                        }
                    }
                    let held = self.put_outbox(&batch_id, &channel, &chat, &payload, true);
                    if !self.hold_rejected(url, &payload, &batch_id, held).await {
                        return Err("webhook credentials rejected; messages kept for the next start".into());
                    }
                    delivered = true;
                }
                if !delivered && self.stopping() {
                    error!("stopping: could not deliver {count}; kept for the next start");
                    return Err("not delivered before shutdown".into());
                }
                if delivered {
                    info!("forwarded {count} as one webhook POST");
                }
            }
        }
        for item in &items {
            self.remember(item);
            if let (true, Some(m)) = (item.persisted, &item.message) {
                let _ = self.store.buffer_done(&item.channel, m);
            }
        }
        if url.is_some() && !delivered {
            let bot = &self.config.name;
            let text = if answers == items.len() {
                let what = if answers > 1 { format!("last {answers} answers") } else { "answer".into() };
                format!(
                    "⚠️ {bot} did not receive your {what} (the Orca webhook is unreachable). Try again in a moment."
                )
            } else if items.len() > 1 {
                format!(
                    "⚠️ {bot} did not receive your last {} messages (the Orca webhook is unreachable). Try again in a moment.",
                    items.len()
                )
            } else {
                format!(
                    "⚠️ {bot} did not receive this message (the Orca webhook is unreachable). Try again in a moment."
                )
            };
            self.tell(&channel, &chat, &text, None).await;
        }
        Ok(())
    }

    /// A test message from the owner's panel, through the path real messages take now: POSTed to
    /// the webhook, or kept in the outbox until there is one. Nothing is recorded in the history.
    pub async fn send_test(self: &Arc<Self>) -> Result<&'static str, String> {
        let at = now_ms();
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| "could not create a test message ID".to_string())?;
        let id = signing::batch_id(&[format!("test|{random:?}")]);
        let mut message = Inbound::new(id, TEST_CHANNEL, "owner", at / 1000);
        message.text = "Test message from the Messenger Relay panel: if you read this, messages reach you. No answer is needed.".into();
        message.kind = MessageKind::Text;
        match (&self.config.webhook.url, &self.config.orca_bot_id) {
            (Some(url), _) => {
                let result = self.post(url, &self.test_payload(&message), &message.id).await;
                self.report_delivery(result);
                match result {
                    Delivery::Delivered => Ok("webhook"),
                    Delivery::CredentialsRejected => Err("the webhook rejected the test credentials".into()),
                    Delivery::Failed => Err("the webhook did not accept the test call; check its URL".into()),
                }
            }
            (None, Some(_)) => {
                self.store
                    .buffer_add(TEST_BUFFER_CHANNEL, &message)
                    .map_err(|_| "could not keep the test message")?;
                self.replay_test(message);
                Ok("outbox")
            }
            (None, None) => {
                Err("no webhook is set and no Orca bot is linked: there is nowhere to deliver".into())
            }
        }
    }

    fn test_payload(&self, message: &Inbound) -> WebhookPayload {
        let mut msg = to_payload(TEST_CHANNEL, message, &self.config.inbox_dir, None);
        msg.from_name = Some("Messenger Relay".into());
        let mut payload = merge_messages(vec![msg]);
        payload.event_id = Some(message.id.clone());
        payload
    }

    pub(crate) fn replay_test(self: &Arc<Self>, message: Inbound) {
        let bot = self.clone();
        let payload = self.test_payload(&message);
        let pending = self
            .config
            .webhook
            .url
            .is_none()
            .then(|| self.put_outbox(&message.id, TEST_CHANNEL, TEST_CHANNEL, &payload, false));
        tokio::spawn(async move {
            let accepted = if let Some(pending) = pending {
                bot.wait_in_outbox(&message.id, pending).await
            } else if let Some(url) = &bot.config.webhook.url {
                let result = bot.post(url, &payload, &message.id).await;
                bot.report_delivery(result);
                match result {
                    Delivery::Delivered => true,
                    Delivery::CredentialsRejected => {
                        let held = bot.put_outbox(&message.id, TEST_CHANNEL, TEST_CHANNEL, &payload, true);
                        bot.hold_rejected(url, &payload, &message.id, held).await
                    }
                    Delivery::Failed => false,
                }
            } else {
                false
            };
            if accepted {
                let _ = bot.store.buffer_done(TEST_BUFFER_CHANNEL, &message);
            }
        });
    }

    fn report_delivery(&self, result: Delivery) {
        let at = now_ms();
        if let Ok(mut last) = self.last_webhook.lock() {
            *last = Some((at, result));
        }
        self.publish(json!({"type": "webhook", "delivered": result == Delivery::Delivered, "at": at}));
        if result == Delivery::Delivered {
            self.webhook_accepted.notify_waiters();
        }
    }

    /// Adds a batch to the outbox and returns what tells when it is done.
    fn put_outbox(
        &self,
        id: &str,
        channel: &str,
        chat: &str,
        payload: &WebhookPayload,
        credentials_rejected: bool,
    ) -> tokio::sync::watch::Receiver<bool> {
        let body = serde_json::to_value(payload).unwrap_or_default();
        let done = self.outbox.put(id, channel, chat, now_ms(), body, credentials_rejected);
        self.publish(json!({"type": "outbox", "pending": self.outbox.len()}));
        done
    }

    /// Keeps a batch the webhook refused to authenticate and tries it again: after a while, and
    /// as soon as another call is accepted. The receiver may be fixed (a signing secret changed
    /// or removed there) without any change here, and later messages of the chat wait behind it.
    async fn hold_rejected(
        &self,
        url: &str,
        payload: &WebhookPayload,
        id: &str,
        done: tokio::sync::watch::Receiver<bool>,
    ) -> bool {
        let mut wait = self.config.webhook.rejected_retry;
        loop {
            tokio::select! {
                taken = self.wait_in_outbox(id, done.clone()) => return taken,
                () = self.webhook_accepted.notified() => {}
                () = tokio::time::sleep(wait) => {}
            }
            let result = self.post(url, payload, id).await;
            self.report_delivery(result);
            if result == Delivery::Delivered {
                self.outbox.done(id);
                self.publish(json!({"type": "outbox", "pending": self.outbox.len()}));
                return true;
            }
            wait = (wait * 2).min(REJECTED_RETRY_MAX);
        }
    }

    /// Waits until the plugin is done with a batch of the outbox (`true`), or until the relay
    /// stops (`false`: the batch stays buffered for the next start).
    async fn wait_in_outbox(&self, id: &str, mut done: tokio::sync::watch::Receiver<bool>) -> bool {
        loop {
            if *done.borrow_and_update() {
                self.publish(json!({"type": "outbox", "pending": self.outbox.len()}));
                return true;
            }
            if self.stopping() {
                self.outbox.drop_entry(id);
                return false;
            }
            // Wakes when the plugin is done with it; looks at `stopping` every half second.
            let _ = tokio::time::timeout(Duration::from_millis(500), done.changed()).await;
        }
    }

    /// Records a forwarded message. An answer has no message id of its own: it is stored as a
    /// reply to the question.
    fn remember(&self, item: &Item) {
        if item.message.as_ref().is_some_and(|m| m.deleted) {
            return;
        }
        let p = &item.payload;
        self.store.record(&HistoryRecord {
            channel: p.channel.clone(),
            chat_id: p.chat_id.clone(),
            message_id: item.message.as_ref().map(|_| p.message_id.clone()),
            direction: Direction::In,
            from: "owner".into(),
            from_name: p.from_name.clone(),
            text: p.text.clone(),
            transcript: p.transcript.clone(),
            attachments: p.attachments.iter().map(|a| a.path.clone()).collect(),
            reply_to: p.reply_to.clone(),
            ts: parse_iso(&p.ts).unwrap_or_else(now_ms),
        });
    }

    /// POSTs with retries and backoff (one short try while stopping); `true` once accepted.
    async fn post(&self, url: &str, payload: &WebhookPayload, id: &str) -> Delivery {
        let body = match serde_json::to_vec(payload) {
            Ok(b) => b,
            Err(e) => {
                error!("could not encode the webhook body: {e}");
                return Delivery::Failed;
            }
        };
        let attempts = if self.stopping() { 1 } else { RETRY_DELAYS_MS.len() + 1 };
        let signing = self.config.webhook.signing_key.as_ref();
        for attempt in 0..attempts {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(RETRY_DELAYS_MS[attempt - 1])).await;
            }
            if self.discarded() {
                return Delivery::Failed;
            }
            let timeout = if self.stopping() { SHUTDOWN_POST_TIMEOUT } else { POST_TIMEOUT };
            let mut req = self
                .http
                .post(url)
                .header("content-type", "application/json")
                .header("x-relay-schema", WEBHOOK_SCHEMA)
                .timeout(timeout)
                .body(body.clone());
            if let Some(token) = &self.config.webhook.token {
                req = req.bearer_auth(token);
            }
            if let Some(key) = signing {
                // Each attempt is signed with its own time, so a late retry stays inside the
                // receiver's tolerance window.
                let ts = now_ms() / 1000;
                req = req
                    .header(signing::ID_HEADER, id)
                    .header(signing::TIMESTAMP_HEADER, ts.to_string())
                    .header(signing::SIGNATURE_HEADER, key.sign(id, ts, &body));
            }
            match req.send().await {
                Ok(res) if res.status().is_success() => return Delivery::Delivered,
                Ok(res) => {
                    let status = res.status().as_u16();
                    if matches!(status, 401 | 403) {
                        warn!("webhook rejected delivery credentials ({status})");
                        return Delivery::CredentialsRejected;
                    }
                    if res.status().is_redirection() {
                        warn!("webhook answered {status}, a redirect: set the final URL as the webhook URL");
                    } else {
                        warn!("webhook answered {status} (attempt {})", attempt + 1);
                    }
                    if !retryable(status) {
                        break;
                    }
                }
                Err(e) => {
                    let kind = if e.is_timeout() {
                        "timeout"
                    } else if e.is_connect() {
                        "connection refused"
                    } else {
                        "error"
                    };
                    warn!("webhook unreachable (attempt {}): {kind}", attempt + 1);
                }
            }
            // A stop arrived while retrying: stop here, the batch is kept for the next start.
            if self.stopping() {
                break;
            }
        }
        let n = payload.messages.len();
        error!(
            "gave up forwarding {} message {}{}",
            payload.top.channel,
            payload.top.message_id,
            if n > 1 { format!(" (batch of {n})") } else { String::new() }
        );
        Delivery::Failed
    }
}
