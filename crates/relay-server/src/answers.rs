//! Answers to the bot's questions: button taps and poll votes. The relay owns the question
//! state; the connector shows what this returns (toast, edited question, closed poll).

use std::sync::Arc;

use relay_connector::{Answer, AnswerResult, EditView};
use relay_core::questions::{answered_text, answers_text, apply_tap, keyboard, poll_answer};
use relay_core::time::now_ms;
use relay_core::webhook::answer_message;
use serde_json::json;
use tracing::warn;

use crate::core::{Core, Handle};

impl Core {
    /// Handles a tap or vote. The answer is stored before anything is sent, so a second tap or
    /// vote on the same question is ignored; it is forwarded through the short answer batch.
    pub(crate) fn answer(self: &Arc<Self>, handle: &Arc<Handle>, answer: Answer) -> AnswerResult {
        let channel = handle.config.channel.clone();
        let mut result = AnswerResult::default();
        if !handle.allowed.iter().any(|a| a == &answer.sender) {
            self.bot.audit.write("callback-ignored", json!({"channel": channel}));
            return result;
        }
        if let Some(poll_id) = &answer.poll_id {
            let Ok(Some(poll)) = self.bot.store.find_poll(&channel, poll_id) else { return result };
            if poll.answered {
                return result;
            }
            let ids = answer.option_ids.clone().unwrap_or_default();
            // A retracted vote: wait for the next one.
            let Some(item) = poll_answer(&poll.question, &poll.options, &ids) else { return result };
            if !self.bot.store.mark_poll_answered(&channel, poll_id).unwrap_or(false) {
                return result;
            }
            // Closed so the vote is final and the owner sees the result.
            result.close_poll = true;
            let text = answers_text(None, std::slice::from_ref(&item));
            let payload = answer_message(
                &channel,
                &poll.chat_id,
                &answer.sender,
                answer.sender_name.as_deref(),
                &poll.message_id,
                &poll.question,
                text,
                vec![item],
                now_ms(),
            );
            self.bot.forward_answer(&channel, payload);
            return result;
        }

        let (Some(chat), Some(message_id)) = (&answer.chat, &answer.message_id) else { return result };
        let question = match self.bot.store.find_question(&channel, chat, message_id) {
            Ok(Some(q)) => q,
            Ok(None) => {
                result.toast = Some("This question is no longer open.".into());
                result.edit = Some(EditView::new(None, Vec::new()));
                return result;
            }
            Err(e) => {
                warn!("could not read the question: {e}");
                return result;
            }
        };
        let data = answer.data.as_deref().unwrap_or("");
        let Some(tap) = apply_tap(&question.spec, &question.answers, data, &question.text) else {
            result.toast = Some("Already answered.".into());
            return result;
        };
        // Synchronous since the lookup: no other tap can have answered in between.
        if let Err(e) = self.bot.store.set_answers(&channel, chat, message_id, &tap.answers) {
            warn!("could not store the answer: {e}");
            return result;
        }
        result.toast = Some(if tap.answered.len() == 1 {
            format!("✅ {}", tap.answered[0].options.first().map_or("", String::as_str))
        } else {
            "✅".into()
        });
        result.edit = Some(EditView::new(
            Some(answered_text(&question.text, &question.spec, &tap.answers)),
            keyboard(&question.spec, &tap.answers),
        ));
        let text = answers_text(Some(question.spec.questions.len()), &tap.answered);
        let payload = answer_message(
            &channel,
            chat,
            &answer.sender,
            answer.sender_name.as_deref(),
            message_id,
            &question.text,
            text,
            tap.answered,
            now_ms(),
        );
        self.bot.forward_answer(&channel, payload);
        result
    }
}
