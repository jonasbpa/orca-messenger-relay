import { stat } from 'node:fs/promises';
import { Inject, Injectable } from '@nestjs/common';
import { chunkText } from '../bridge/outgoing.js';
import { type Channel, CHANNELS } from '../channels/channel.js';
import { HistoryStore } from '../history/history.store.js';
import { initialAnswers, keyboard, questionsText } from '../telegram/questions.js';
import { QuestionStore } from '../telegram/questions.store.js';
import { TelegramChannel } from '../telegram/telegram.channel.js';
import {
  externalMessageId,
  internalChat,
  type ReactRequest,
  type RelayChannel,
  type SendRequest,
  type TypingRequest,
} from './relay.js';

/** A request the relay cannot carry out as asked (bad path, channel not configured). */
export class RelayRequestError extends Error {}

/** Sends what the Orca bot asks for on WhatsApp or Telegram. */
@Injectable()
export class RelaySender {
  constructor(
    @Inject(CHANNELS) private readonly channels: Channel[],
    private readonly history: HistoryStore,
    private readonly telegram: TelegramChannel,
    private readonly questions: QuestionStore,
  ) {}

  /**
   * Text first (chunked, the first chunk quoting `replyTo`, the last one carrying the buttons or
   * the force reply), then each file. A poll is sent on its own.
   */
  async send(req: SendRequest): Promise<string[]> {
    const chat = internalChat(req.channel, req.chatId);
    const channel = this.channel(req.channel, chat);
    for (const path of req.files ?? []) {
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile()) throw new RelayRequestError(`not a file: ${path}`);
    }

    const ids: string[] = [];
    let replyTo = req.replyTo;
    // Each message sent goes to the history, so a later quote of it can be resolved.
    const sent = (id: string | undefined, text: string, attachments: string[]) => {
      const messageId = id ? externalMessageId(id) : undefined;
      if (messageId) ids.push(messageId);
      this.history.record({
        channel: req.channel,
        chatId: req.chatId,
        ...(messageId ? { messageId } : {}),
        direction: 'out',
        from: 'bot',
        text,
        attachments,
        ...(replyTo ? { replyTo } : {}),
        ts: Date.now(),
      });
      replyTo = undefined;
    };
    if (req.poll) {
      const poll = await this.telegram.sendPoll(chat, req.poll, replyTo);
      this.questions.savePoll({
        pollId: poll.pollId,
        chatId: req.chatId,
        messageId: Number(externalMessageId(poll.messageId)),
        question: req.poll.question,
        options: req.poll.options,
        multi: Boolean(req.poll.multi),
      });
      sent(
        poll.messageId,
        [`📊 ${req.poll.question}`, ...req.poll.options.map((o) => `- ${o}`)].join('\n'),
        [],
      );
      return ids;
    }

    const text = req.buttons ? questionsText(req.buttons, req.text) : (req.text ?? '');
    const chunks = chunkText(text, channel.maxChunk);
    for (const [i, chunk] of chunks.entries()) {
      const last = i === chunks.length - 1;
      const id = await channel.sendMessage(chat, chunk, replyTo, last ? markup(req) : undefined);
      if (last && req.buttons && id) {
        this.questions.saveQuestion({
          chatId: req.chatId,
          messageId: Number(externalMessageId(id)),
          text: chunk,
          spec: req.buttons,
          answers: initialAnswers(req.buttons),
        });
      }
      sent(id, chunk, []);
    }
    for (const path of req.files ?? []) {
      sent(await channel.sendFile(chat, path, '', replyTo), '', [path]);
    }
    return ids;
  }

  async react(req: ReactRequest): Promise<void> {
    const chat = internalChat(req.channel, req.chatId);
    await this.channel(req.channel, chat).react(chat, req.messageId, req.emoji);
  }

  /** Shows "typing…" while the bot works (Telegram refreshes it until turned off). */
  async typing(req: TypingRequest): Promise<void> {
    const chat = internalChat(req.channel, req.chatId);
    await this.channel(req.channel, chat).typing(chat, req.on);
  }

  private channel(name: RelayChannel, chat: string): Channel {
    const channel = this.channels.find((c) => c.name === name && c.owns(chat));
    if (!channel) throw new RelayRequestError(`unknown chat for ${name}`);
    if (!channel.enabled) throw new RelayRequestError(channel.disabledReason);
    return channel;
  }
}

/** Telegram `reply_markup` for the last text chunk: the buttons, or a force reply. */
function markup(req: SendRequest): Record<string, unknown> | undefined {
  if (req.buttons) return { inline_keyboard: keyboard(req.buttons, initialAnswers(req.buttons)) };
  if (req.forceReply) {
    const placeholder = typeof req.forceReply === 'object' ? req.forceReply.placeholder : undefined;
    return { force_reply: true, ...(placeholder ? { input_field_placeholder: placeholder } : {}) };
  }
  return undefined;
}
