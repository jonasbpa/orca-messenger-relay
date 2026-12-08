import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditLog } from '../audit/audit.log.js';
import { TELEGRAM_PREFIX } from '../channels/channel.js';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';
import { RelayForwarder } from '../relay/forwarder.service.js';
import { answerMessage, type TgCallbackQuery, type TgPollAnswer } from './answers.js';
import { answeredText, answersText, applyTap, keyboard, pollAnswer } from './questions.js';
import { QuestionStore } from './questions.store.js';
import { TelegramApi } from './telegram.api.js';
import { TelegramChannel } from './telegram.channel.js';

/**
 * Turns the owner's button taps and poll votes into webhook messages. The ack and the message
 * edit happen at once; the POST goes through the relay's short answer batch, so taps close
 * together reach the bot in one webhook call (RelayForwarder.answer). The answer is stored before anything is sent, so a second tap or vote on the same
 * question is ignored; a relay stop between the two loses that one answer (the owner sees the
 * question as answered and gets the "not received" notice only if the webhook refused it).
 */
@Injectable()
export class TelegramAnswers {
  private readonly logger = new Logger(TelegramAnswers.name);

  constructor(
    @Inject(RELAY_CONFIG) private readonly config: RelayConfig,
    private readonly api: TelegramApi,
    private readonly channel: TelegramChannel,
    private readonly store: QuestionStore,
    private readonly relay: RelayForwarder,
    private readonly audit: AuditLog,
  ) {}

  async callback(cb: TgCallbackQuery): Promise<void> {
    const ack = (text?: string) =>
      this.api
        .call('answerCallbackQuery', { callback_query_id: cb.id, ...(text ? { text } : {}) })
        .catch((err: unknown) =>
          this.logger.warn(`answerCallbackQuery: ${(err as Error).message}`),
        );
    const msg = cb.message;
    if (!msg || msg.chat.type !== 'private' || !this.allowed(cb.from.id)) {
      this.audit.write({ event: 'telegram-callback-ignored' });
      await ack();
      return;
    }
    const chatId = String(msg.chat.id);
    const question = this.store.findQuestion(chatId, msg.message_id);
    if (!question) {
      await ack('This question is no longer open.');
      await this.api
        .call('editMessageReplyMarkup', {
          chat_id: chatId,
          message_id: msg.message_id,
          reply_markup: { inline_keyboard: [] },
        })
        .catch(() => undefined);
      return;
    }
    const tap = applyTap(question.spec, question.answers, cb.data ?? '', question.text);
    if (!tap) {
      await ack('Already answered.');
      return;
    }
    // Synchronous since the lookup: no other tap can have answered in between.
    this.store.setAnswers(chatId, msg.message_id, tap.answers);
    await ack(tap.answered.length === 1 ? `✅ ${tap.answered[0]!.options[0]}` : '✅');
    await this.channel
      .editMessage(
        `${TELEGRAM_PREFIX}${chatId}`,
        msg.message_id,
        answeredText(question.text, question.spec, tap.answers),
        keyboard(question.spec, tap.answers),
      )
      .catch((err: unknown) =>
        this.logger.warn(`could not edit the question: ${(err as Error).message}`),
      );
    await this.relay.answer(
      answerMessage({
        chatId,
        user: cb.from,
        questionMessageId: msg.message_id,
        questionText: question.text,
        text: answersText(question.spec, tap.answered),
        answers: tap.answered,
        now: Date.now(),
      }),
    );
  }

  async pollAnswer(vote: TgPollAnswer): Promise<void> {
    if (!vote.user || !this.allowed(vote.user.id)) return;
    const poll = this.store.findPoll(vote.poll_id);
    if (!poll || poll.answered) return;
    const answer = pollAnswer(poll.question, poll.options, vote.option_ids);
    // A retracted vote: wait for the next one.
    if (!answer || !this.store.markPollAnswered(poll.pollId)) return;
    // Closed so the vote is final and the owner sees the result.
    await this.api
      .call('stopPoll', { chat_id: poll.chatId, message_id: poll.messageId })
      .catch((err: unknown) => this.logger.warn(`stopPoll: ${(err as Error).message}`));
    await this.relay.answer(
      answerMessage({
        chatId: poll.chatId,
        user: vote.user,
        questionMessageId: poll.messageId,
        questionText: poll.question,
        text: answersText(undefined, [answer]),
        answers: [answer],
        now: Date.now(),
      }),
    );
  }

  private allowed(userId: number): boolean {
    return this.config.telegram.allowedUsers.includes(String(userId));
  }
}
