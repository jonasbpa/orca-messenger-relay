import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { type Channel, TELEGRAM_PREFIX } from '../channels/channel.js';
import { toTelegramHtml } from './format.js';
import { TelegramApi, TelegramError } from './telegram.api.js';
import { externalMessageId, isPhoto, mimeFor } from '../relay/relay.js';
import { chatIdOf } from './updates.js';

/** Telegram's typing indicator lasts about 5 s, so it is re-sent while a turn runs. */
export const TYPING_REFRESH_MS = 4_500;
/** Typing stops by itself after this long, even if the caller never turns it off. */
export const TYPING_MAX_MS = 120_000;

@Injectable()
export class TelegramChannel implements Channel, OnModuleDestroy {
  readonly name = 'telegram' as const;
  /** Telegram's limit is 4096 characters; leave room for HTML tags. */
  readonly maxChunk = 3500;
  readonly disabledReason = 'telegram is not configured (RELAY_TELEGRAM_BOT_TOKEN is unset)';
  private readonly typingTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly api: TelegramApi) {}

  get enabled(): boolean {
    return this.api.enabled;
  }

  owns(chat: string): boolean {
    return chat.startsWith(TELEGRAM_PREFIX);
  }

  async sendMessage(
    chat: string,
    text: string,
    replyTo?: string,
    markup?: Record<string, unknown>,
  ): Promise<string | undefined> {
    this.stopTyping(chat);
    const chatId = chatIdOf(chat);
    const reply = { ...replyParameters(replyTo), ...(markup ? { reply_markup: markup } : {}) };
    let sent: { message_id: number };
    try {
      sent = await this.api.call('sendMessage', {
        chat_id: chatId,
        text: toTelegramHtml(text),
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...reply,
      });
    } catch (err) {
      // Markup Telegram cannot parse: send the text as-is rather than lose the message.
      if (!(err instanceof TelegramError) || err.code !== 400) throw err;
      sent = await this.api.call('sendMessage', { chat_id: chatId, text, ...reply });
    }
    return `${TELEGRAM_PREFIX}${sent.message_id}`;
  }

  /** Sends a native poll (not anonymous, so the owner's vote reaches the bot). */
  async sendPoll(
    chat: string,
    poll: { question: string; options: string[]; multi?: boolean },
    replyTo?: string,
  ): Promise<{ messageId: string; pollId: string }> {
    this.stopTyping(chat);
    const sent = await this.api.call<{ message_id: number; poll?: { id: string } }>('sendPoll', {
      chat_id: chatIdOf(chat),
      question: poll.question,
      options: poll.options.map((text) => ({ text })),
      is_anonymous: false,
      allows_multiple_answers: Boolean(poll.multi),
      ...replyParameters(replyTo),
    });
    if (!sent.poll?.id) throw new TelegramError('sendPoll', undefined, 'no poll id');
    return { messageId: `${TELEGRAM_PREFIX}${sent.message_id}`, pollId: sent.poll.id };
  }

  /** Replaces a message's text and inline keyboard (an empty keyboard removes it). */
  async editMessage(
    chat: string,
    messageId: number,
    text: string,
    keyboard: unknown[][],
  ): Promise<void> {
    const params = {
      chat_id: chatIdOf(chat),
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard },
      link_preview_options: { is_disabled: true },
    };
    try {
      await this.api.call('editMessageText', {
        ...params,
        text: toTelegramHtml(text),
        parse_mode: 'HTML',
      });
    } catch (err) {
      if (!(err instanceof TelegramError) || err.code !== 400) throw err;
      if (err.message.includes('not modified')) return;
      // Markup Telegram cannot parse: show the text as-is.
      await this.api.call('editMessageText', { ...params, text });
    }
  }

  async sendFile(
    chat: string,
    path: string,
    caption: string,
    replyTo?: string,
  ): Promise<string | undefined> {
    this.stopTyping(chat);
    const photo = isPhoto(mimeFor(path));
    const sent = await this.api.upload(
      photo ? 'sendPhoto' : 'sendDocument',
      photo ? 'photo' : 'document',
      chatIdOf(chat),
      path,
      caption,
      replyTo ? Number(externalMessageId(replyTo)) : undefined,
    );
    return `${TELEGRAM_PREFIX}${sent.message_id}`;
  }

  async react(chat: string, messageId: string, emoji: string): Promise<void> {
    this.stopTyping(chat);
    await this.api.call('setMessageReaction', {
      chat_id: chatIdOf(chat),
      message_id: Number(externalMessageId(messageId)),
      reaction: emoji ? [{ type: 'emoji', emoji }] : [],
    });
  }

  /**
   * Shows "typing…" until turned off, until something is sent to the chat, or for at most
   * TYPING_MAX_MS, so a caller that never turns it off cannot leave it on forever.
   */
  typing(chat: string, on: boolean): Promise<void> {
    this.stopTyping(chat);
    if (!on) return Promise.resolve();
    const until = Date.now() + TYPING_MAX_MS;
    const send = () => {
      if (Date.now() >= until) {
        this.stopTyping(chat);
        return;
      }
      void this.api
        .call('sendChatAction', { chat_id: chatIdOf(chat), action: 'typing' })
        .catch(() => undefined);
    };
    send();
    const timer = setInterval(send, TYPING_REFRESH_MS);
    timer.unref();
    this.typingTimers.set(chat, timer);
    return Promise.resolve();
  }

  private stopTyping(chat: string): void {
    const timer = this.typingTimers.get(chat);
    if (!timer) return;
    clearInterval(timer);
    this.typingTimers.delete(chat);
  }

  onModuleDestroy(): void {
    for (const timer of this.typingTimers.values()) clearInterval(timer);
  }
}

function replyParameters(replyTo: string | undefined): Record<string, unknown> {
  const id = replyTo ? Number(externalMessageId(replyTo)) : NaN;
  return Number.isInteger(id)
    ? { reply_parameters: { message_id: id, allow_sending_without_reply: true } }
    : {};
}
