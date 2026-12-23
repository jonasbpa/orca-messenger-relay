//! Sends what the bot asks for. Text first (chunked, the first chunk quoting `replyTo`, the last
//! one carrying buttons or a force reply), then each file; polls, stickers, locations and
//! contacts go alone. Every message sent is recorded in the history, so a later quote of it can
//! be resolved. A request needing something the connector does not advertise fails with
//! `unsupported`, never silently.

use std::sync::Arc;

use relay_connector::{
    Capability, Command, ConnectorError, Delete, Edit, ForceReply, React, SendContact, SendFile,
    SendLocation, SendPoll, SendSticker, SendText, Typing,
};
use relay_core::chunk::chunk_text;
use relay_core::history::{Direction, HistoryRecord};
use relay_core::mime::{base_name, is_photo, mime_for};
use relay_core::questions::{initial_answers, keyboard, questions_text};
use relay_core::request::{DeleteRequest, EditRequest, ReactRequest, SendRequest, Target, TypingRequest};
use relay_core::time::now_ms;
use relay_store::{StoredPoll, StoredQuestion};

use crate::bot::Bot;
use crate::core::Handle;

/// Why a request failed: the bot's fault (400) or the platform's (502).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendError {
    Request(String),
    Channel(String),
}

impl From<ConnectorError> for SendError {
    fn from(e: ConnectorError) -> Self {
        if e.is_client_error() { Self::Request(e.message) } else { Self::Channel(e.message) }
    }
}

type Result<T> = std::result::Result<T, SendError>;

impl Bot {
    /// The connection for a target, whose chat becomes the one the connector gets. A chat that
    /// is not this bot's is refused without saying whose it is.
    fn handle_for(&self, target: &mut Target) -> Result<Arc<Handle>> {
        let hub = self.hub().ok_or_else(|| SendError::Channel("the relay is stopping".into()))?;
        let handle = hub
            .connection_of(&self.config, &target.channel)
            .ok_or_else(|| SendError::Request(hub.channel_error(&target.channel)))?;
        target.chat_id = handle.may_write(&self.config.id, &target.chat_id).ok_or_else(|| {
            SendError::Request(format!(
                "not allowed: this bot does not write to that chat on {}",
                target.channel
            ))
        })?;
        if !handle.snapshot().started {
            return Err(SendError::Channel(format!("{} is not running", handle.label())));
        }
        Ok(handle)
    }

    fn require(&self, handle: &Handle, capability: Capability) -> Result<()> {
        if handle.caps().supports(capability) {
            Ok(())
        } else {
            Err(SendError::Request(format!("unsupported: {} on {}", capability.name(), handle.label())))
        }
    }

    fn record_out(
        &self,
        target: &Target,
        message_id: Option<String>,
        text: String,
        attachments: Vec<String>,
        reply_to: Option<String>,
    ) {
        self.store.record(&HistoryRecord {
            channel: target.channel.clone(),
            chat_id: target.chat_id.clone(),
            message_id,
            direction: Direction::Out,
            from: "bot".into(),
            text,
            attachments,
            reply_to,
            ts: now_ms(),
            ..Default::default()
        });
    }

    /// Sends a request; returns the ids of the messages sent, in order.
    pub async fn send(self: &Arc<Self>, req: SendRequest) -> Result<Vec<String>> {
        self.send_tracked(req, &mut Vec::new()).await
    }

    /// [`Bot::send`], noting in `delivered` the file paths that went out (and are in the
    /// history), also when a later part of the request fails.
    pub async fn send_tracked(
        self: &Arc<Self>,
        mut req: SendRequest,
        delivered: &mut Vec<String>,
    ) -> Result<Vec<String>> {
        let handle = self.handle_for(&mut req.target)?;
        let caps = handle.caps();
        if req.buttons.is_some() {
            self.require(&handle, Capability::Buttons)?;
        }
        if let Some(poll) = &req.poll {
            self.require(&handle, Capability::Polls)?;
            let polls = caps.questions.as_ref().and_then(|q| q.polls.clone()).unwrap_or_default();
            if poll.multi && !polls.multi {
                return Err(SendError::Request(format!(
                    "unsupported: multi-choice polls on {}",
                    handle.label()
                )));
            }
            let max = if polls.max_options == 0 { 10 } else { polls.max_options };
            if poll.options.len() > max {
                return Err(SendError::Request(format!(
                    "poll: {} allows at most {max} options",
                    handle.label()
                )));
            }
        }
        if req.force_reply.is_some() {
            self.require(&handle, Capability::ForceReply)?;
        }
        if req.sticker.is_some() {
            self.require(&handle, Capability::StickersOut)?;
        }
        if req.location.is_some() {
            self.require(&handle, Capability::LocationOut)?;
        }
        if req.contact.is_some() {
            self.require(&handle, Capability::ContactsOut)?;
        }
        if req.has_text() || req.buttons.is_some() {
            self.require(&handle, Capability::Text)?;
        }
        if !req.files.is_empty() {
            self.require(&handle, Capability::Files)?;
        }
        // A restricted bot (one on another machine, or a relay the Orca plugin set up) may only
        // send what it uploaded, received, or what the configuration allows; without the limit a
        // local bot sends any path. Each
        // path is resolved (links included) and the connector gets the resolved one it was
        // checked as; a path that does not resolve is refused.
        if self.config.restricted_files {
            let mut allowed = vec![self.uploads_dir.clone(), self.config.inbox_dir.clone()];
            allowed.extend(self.config.send_dirs.iter().cloned());
            let allowed: Vec<_> = allowed.iter().filter_map(|d| std::fs::canonicalize(d).ok()).collect();
            let check = |path: &str| -> Result<String> {
                let refused = || {
                    let dirs = &self.config.send_dirs;
                    SendError::Request(if dirs.is_empty() {
                        format!(
                            "not allowed: {path} (this relay sends uploads, received files or files in api.send_dirs)"
                        )
                    } else {
                        let dirs: Vec<_> = dirs.iter().map(|d| d.to_string_lossy()).collect();
                        format!(
                            "not allowed: {path}. This relay sends only files the bot received and files in {}. Copy \
                             the file there (create the folder if it is missing) and send that copy",
                            dirs.join(" or ")
                        )
                    })
                };
                let p = std::path::Path::new(path);
                if !p.is_absolute() {
                    return Err(refused());
                }
                let real = std::fs::canonicalize(p).map_err(|_| refused())?;
                let kept = self.hub().is_some_and(|h| h.central() && h.kept_from(&self.config.id, &real));
                if kept || !allowed.iter().any(|dir| real != *dir && real.starts_with(dir)) {
                    return Err(refused());
                }
                Ok(real.to_string_lossy().into_owned())
            };
            for f in req.files.iter_mut() {
                *f = check(f)?;
            }
            if let Some(path) = req.sticker.as_mut().and_then(|s| s.path.as_mut()) {
                *path = check(path)?;
            }
        }
        let files = &caps.files;
        for path in &req.files {
            let meta = std::fs::metadata(path).ok().filter(|m| m.is_file());
            let Some(meta) = meta else { return Err(SendError::Request(format!("not a file: {path}"))) };
            if let Some(f) = files {
                if meta.len() > f.max_bytes {
                    return Err(SendError::Request(format!(
                        "too large: {} allows files up to {} MB",
                        handle.label(),
                        f.max_bytes >> 20
                    )));
                }
                let photo = is_photo(mime_for(path));
                if !f.document && !(photo && f.photo) {
                    return Err(SendError::Request(format!("unsupported: documents on {}", handle.label())));
                }
            }
        }
        if let Some(path) = req.sticker.as_ref().and_then(|s| s.path.as_ref())
            && !std::path::Path::new(path).is_file()
        {
            return Err(SendError::Request(format!("not a file: {path}")));
        }
        let reply_supported = caps.supports(Capability::Reply);
        let mut reply_to = req.reply_to.clone().filter(|_| reply_supported);
        let target = &req.target;
        let chat = target.chat_id.clone();
        let mut ids = Vec::new();

        if let Some(poll) = &req.poll {
            let mut cmd = SendPoll::default();
            cmd.chat = chat.clone();
            cmd.question = poll.question.clone();
            cmd.options = poll.options.clone();
            cmd.multi = poll.multi;
            cmd.reply_to = reply_to.clone();
            let result = handle.call(Command::SendPoll(cmd)).await?;
            let relay_connector::CommandResult::Poll(sent) = result else {
                return Err(SendError::Channel("the connector did not return the poll id".into()));
            };
            let _ = self.store.save_poll(&StoredPoll {
                channel: target.channel.clone(),
                poll_id: sent.poll_id.clone(),
                chat_id: chat.clone(),
                message_id: sent.message_id.clone(),
                question: poll.question.clone(),
                options: poll.options.clone(),
                multi: poll.multi,
                answered: false,
            });
            let text = std::iter::once(format!("📊 {}", poll.question))
                .chain(poll.options.iter().map(|o| format!("- {o}")))
                .collect::<Vec<_>>()
                .join("\n");
            self.record_out(target, Some(sent.message_id.clone()), text, vec![], reply_to);
            ids.push(sent.message_id);
            return Ok(ids);
        }

        if let Some(sticker) = &req.sticker {
            let mut cmd = SendSticker::default();
            cmd.chat = chat.clone();
            cmd.path = sticker.path.clone();
            cmd.file_id = sticker.file_id.clone();
            cmd.reply_to = reply_to.clone();
            let id = handle.call(Command::SendSticker(cmd)).await?.message_id().map(String::from);
            let attachments: Vec<String> = sticker.path.iter().cloned().collect();
            delivered.extend(attachments.iter().cloned());
            self.record_out(target, id.clone(), "[sticker]".into(), attachments, reply_to);
            ids.extend(id);
            return Ok(ids);
        }
        if let Some(loc) = &req.location {
            let mut cmd = SendLocation::default();
            cmd.chat = chat.clone();
            cmd.latitude = loc.latitude;
            cmd.longitude = loc.longitude;
            cmd.name = loc.name.clone();
            cmd.address = loc.address.clone();
            cmd.reply_to = reply_to.clone();
            let id = handle.call(Command::SendLocation(cmd)).await?.message_id().map(String::from);
            let label = [loc.name.as_deref(), loc.address.as_deref()]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(", ");
            let text = format!(
                "📍 {}{},{}",
                if label.is_empty() { String::new() } else { format!("{label} ") },
                loc.latitude,
                loc.longitude
            );
            self.record_out(target, id.clone(), text, vec![], reply_to);
            ids.extend(id);
            return Ok(ids);
        }
        if let Some(contact) = &req.contact {
            let mut cmd = SendContact::default();
            cmd.chat = chat.clone();
            cmd.name = contact.name.clone();
            cmd.phone = contact.phone.clone();
            cmd.vcard = contact.vcard.clone();
            cmd.reply_to = reply_to.clone();
            let id = handle.call(Command::SendContact(cmd)).await?.message_id().map(String::from);
            self.record_out(
                target,
                id.clone(),
                format!("👤 {} {}", contact.name, contact.phone),
                vec![],
                reply_to,
            );
            ids.extend(id);
            return Ok(ids);
        }

        let text = match &req.buttons {
            Some(spec) => questions_text(spec, req.text.as_deref().unwrap_or("")),
            None => req.text.clone().unwrap_or_default(),
        };
        let chunks = chunk_text(&text, caps.max_chunk());
        let count = chunks.len();
        for (i, chunk) in chunks.into_iter().enumerate() {
            let last = i + 1 == count;
            let mut cmd = SendText::default();
            cmd.chat = chat.clone();
            cmd.text = chunk.clone();
            cmd.reply_to = reply_to.clone();
            if last {
                if let Some(spec) = &req.buttons {
                    cmd.buttons = Some(keyboard(spec, &initial_answers(spec)));
                }
                if let Some(placeholder) = &req.force_reply {
                    let mut fr = ForceReply::default();
                    fr.placeholder = placeholder.clone();
                    cmd.force_reply = Some(fr);
                }
            }
            let id = handle.call(Command::SendText(cmd)).await?.message_id().map(String::from);
            if let (true, Some(spec), Some(id)) = (last, &req.buttons, &id) {
                let _ = self.store.save_question(&StoredQuestion {
                    channel: target.channel.clone(),
                    chat_id: chat.clone(),
                    message_id: id.clone(),
                    text: chunk.clone(),
                    spec: spec.clone(),
                    answers: initial_answers(spec),
                });
            }
            self.record_out(target, id.clone(), chunk, vec![], reply_to.take());
            ids.extend(id);
        }
        for path in &req.files {
            let mime = mime_for(path);
            let mut cmd = SendFile::default();
            cmd.chat = chat.clone();
            cmd.path = path.clone();
            cmd.mime = mime.into();
            cmd.name = base_name(path).into();
            cmd.reply_to = reply_to.clone();
            cmd.as_photo = is_photo(mime) && files.as_ref().is_some_and(|f| f.photo);
            let id = handle.call(Command::SendFile(cmd)).await?.message_id().map(String::from);
            delivered.push(path.clone());
            self.record_out(target, id.clone(), String::new(), vec![path.clone()], reply_to.take());
            ids.extend(id);
        }
        Ok(ids)
    }

    pub async fn react(self: &Arc<Self>, mut req: ReactRequest) -> Result<()> {
        let handle = self.handle_for(&mut req.target)?;
        self.require(&handle, Capability::Reactions)?;
        let mut cmd = React::default();
        cmd.chat = req.target.chat_id;
        cmd.message_id = req.message_id;
        cmd.emoji = req.emoji;
        handle.call(Command::React(cmd)).await?;
        Ok(())
    }

    /// Shows "typing…" while the bot works (connectors with `refresh` typing repeat it until
    /// it is turned off, something is sent, or two minutes pass).
    pub async fn typing(self: &Arc<Self>, mut req: TypingRequest) -> Result<()> {
        let handle = self.handle_for(&mut req.target)?;
        self.require(&handle, Capability::Typing)?;
        let mut cmd = Typing::default();
        cmd.chat = req.target.chat_id;
        cmd.on = req.on;
        handle.call(Command::Typing(cmd)).await?;
        Ok(())
    }

    pub async fn edit(self: &Arc<Self>, mut req: EditRequest) -> Result<()> {
        let handle = self.handle_for(&mut req.target)?;
        self.require(&handle, Capability::EditOut)?;
        let mut cmd = Edit::default();
        cmd.chat = req.target.chat_id.clone();
        cmd.message_id = req.message_id.clone();
        cmd.text = req.text.clone();
        handle.call(Command::Edit(cmd)).await?;
        let _ = self.store.update_text(&req.target.channel, &req.target.chat_id, &req.message_id, &req.text);
        Ok(())
    }

    pub async fn delete(self: &Arc<Self>, mut req: DeleteRequest) -> Result<()> {
        let handle = self.handle_for(&mut req.target)?;
        self.require(&handle, Capability::DeleteOut)?;
        let mut cmd = Delete::default();
        cmd.chat = req.target.chat_id;
        cmd.message_id = req.message_id;
        handle.call(Command::Delete(cmd)).await?;
        Ok(())
    }
}
