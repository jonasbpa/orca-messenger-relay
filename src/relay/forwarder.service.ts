import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleInit,
} from '@nestjs/common';
import { AuditLog } from '../audit/audit.log.js';
import type { InboundMessage } from '../bridge/bridge.schemas.js';
import { type Channel, CHANNELS } from '../channels/channel.js';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';
import { HistoryStore } from '../history/history.store.js';
import { Transcriber } from '../media/transcriber.service.js';
import { RelayBuffer } from './buffer.store.js';
import { Debouncer } from './debounce.js';
import {
  externalChat,
  externalMessageId,
  internalChat,
  mergeMessages,
  RETRY_DELAYS_MS,
  retryable,
  toPayload,
  transcriptEcho,
  type WebhookMessage,
  type WebhookPayload,
} from './relay.js';

/** Message ids already forwarded, so a redelivery from WhatsApp or Telegram is not sent twice. */
const SEEN_LIMIT = 1_000;
/** Longest a message may wait for its media (download, transcription) before it goes without. */
const PENDING_TIMEOUT_MS = 7 * 60_000;
/** The same bound while stopping: closing the console leaves only Windows' few seconds. */
const SHUTDOWN_PENDING_TIMEOUT_MS = 3_000;
/** One short webhook attempt per batch while stopping; what fails is replayed on the next start. */
const SHUTDOWN_POST_TIMEOUT_MS = 5_000;

type Media = NonNullable<InboundMessage['media']>;

interface Item {
  /** Internal chat key (`tg:` prefixed for Telegram). */
  chat: string;
  /** The inbound message; none for an answer to a question (button tap, poll vote). */
  message?: InboundMessage;
  payload: WebhookMessage;
  /** Kept in RelayBuffer until done with (WhatsApp). */
  persisted: boolean;
  /** Its media was still on its way when the relay stopped: replay it rather than send it bare. */
  cutShort?: boolean;
}

/**
 * Forwards every allowed inbound message to the Orca bot through its webhook.
 * Consecutive messages of a chat are debounced into one POST (see Debouncer); answers to
 * questions join the same batch with a shorter timing.
 */
@Injectable()
export class RelayForwarder
  implements OnModuleInit, OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(RelayForwarder.name);
  private readonly seen = new Set<string>();
  private readonly debouncer: Debouncer<Item>;
  private stopping = false;

  constructor(
    @Inject(RELAY_CONFIG) private readonly config: RelayConfig,
    @Inject(CHANNELS) private readonly channels: Channel[],
    private readonly transcriber: Transcriber,
    private readonly audit: AuditLog,
    private readonly history: HistoryStore,
    private readonly buffer: RelayBuffer,
  ) {
    this.debouncer = new Debouncer<Item>(
      {
        ...config.debounce,
        pendingTimeoutMs: PENDING_TIMEOUT_MS,
        shutdownPendingTimeoutMs: SHUTDOWN_PENDING_TIMEOUT_MS,
      },
      (_chat, items) => this.deliver(items),
    );
  }

  onModuleInit(): void {
    if (!this.config.relay.webhookUrl) {
      this.logger.warn('RELAY_WEBHOOK_URL is not set: inbound messages will be dropped.');
    }
    const { quietMs, maxWaitMs } = this.config.debounce;
    const answers = this.config.answerDebounce;
    this.logger.log(
      `debounce: ${quietMs} ms quiet, ${maxWaitMs} ms max per batch` +
        ` (answers: ${answers.quietMs} ms, ${answers.maxWaitMs} ms)`,
    );
  }

  /** WhatsApp messages a previous run buffered but did not deliver (crash, kill, failed stop). */
  onApplicationBootstrap(): void {
    const left = this.buffer.all();
    if (left.length) this.logger.warn(`replaying ${left.length} buffered WhatsApp message(s)`);
    for (const message of left) this.track(this.process(message, undefined, true));
  }

  /** Stop signal: send every open batch now, before the database closes. */
  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.stopping = true;
    const open = this.debouncer.openKeys.length;
    if (open) this.logger.log(`${signal ?? 'shutdown'}: flushing ${open} open batch(es)`);
    await this.debouncer.flushAll();
  }

  /** Entry point from the WhatsApp bridge. Stores the message, then returns immediately. */
  accept(message: InboundMessage): void {
    this.buffer.add(message);
    this.track(this.process(message, undefined, true));
  }

  /**
   * Buffers a message for its chat's next batch and resolves once that batch is done with:
   * delivered, or the owner told it was not. Rejects when the relay stopped before it could be
   * delivered (it is replayed on the next start). `media` is still on its way (a download): the
   * message holds the batch open until it lands. A message id already seen resolves at once.
   */
  async process(message: InboundMessage, media?: Promise<Media>, persisted = false): Promise<void> {
    const key = `${message.chat}|${message.id}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value!);
    const work = (async (): Promise<Item> => {
      const full = media ? { ...message, media: await media } : message;
      return { chat: message.chat, message: full, payload: await this.payload(full), persisted };
    })();
    await this.debouncer.add(message.chat, work, (reason) => ({
      chat: message.chat,
      message,
      payload: this.fallback(message, reason),
      persisted,
      ...(this.stopping ? { cutShort: true } : {}),
    }));
  }

  /**
   * The owner's answer to a question (button tap, poll vote). It joins the chat's batch with the
   * short answer timing (`RELAY_ANSWER_DEBOUNCE_*`): Orca folds webhook calls that arrive while
   * a run is starting into one run that only sees the first body, so taps close together must
   * reach it as one POST, together with any typed messages still waiting. Resolves once that
   * batch is done with; never rejects (an answer is not replayed).
   */
  async answer(message: WebhookMessage): Promise<void> {
    const item: Item = {
      chat: internalChat(message.channel, message.chatId),
      payload: message,
      persisted: false,
    };
    await this.debouncer
      .add(item.chat, item, () => item, this.config.answerDebounce)
      .catch((err: unknown) =>
        this.logger.error(`answer not forwarded: ${(err as Error).message}`),
      );
  }

  private track(done: Promise<void>): void {
    void done.catch((err: unknown) =>
      this.logger.error(`forwarding failed: ${(err as Error).message}`),
    );
  }

  /** One webhook POST for a closed batch of one chat. */
  private async deliver(items: Item[]): Promise<void> {
    const payload = mergeMessages(items.map((i) => i.payload));
    const url = this.config.relay.webhookUrl;
    const answers = items.filter((i) => !i.message).length;
    const count =
      `${items.length} ${payload.channel} message(s)` + (answers ? ` (${answers} answer(s))` : '');
    if (items.some((i) => i.cutShort)) {
      // Kept whole (Telegram in PendingUpdates, WhatsApp in RelayBuffer), so the next start
      // downloads and transcribes again and sends the batch once, complete.
      this.logger.warn(`stopping: ${count} still processing media; kept for the next start`);
      throw new Error('media still processing at shutdown');
    }
    let delivered = false;
    if (!url) {
      this.logger.warn(`RELAY_WEBHOOK_URL is not set: dropped ${count}.`);
    } else {
      delivered = await this.post(url, payload);
      this.audit.write({
        event: 'relay-forward',
        channel: payload.channel,
        delivered,
        messages: items.length,
        ...(answers ? { answers } : {}),
      });
      if (!delivered && this.stopping) {
        // Kept: Telegram in PendingUpdates, WhatsApp in RelayBuffer. Both replay on start.
        this.logger.error(`stopping: could not deliver ${count}; kept for the next start`);
        throw new Error('not delivered before shutdown');
      }
      if (delivered) this.logger.log(`forwarded ${count} as one webhook POST`);
    }
    for (const item of items) {
      this.remember(item.payload, Boolean(item.message));
      if (item.persisted && item.message) this.buffer.done(item.message);
    }
    if (url && !delivered) {
      await this.tell(
        items[0]!.chat,
        answers === items.length
          ? `⚠️ ${this.config.botName} did not receive your ${answers > 1 ? `last ${answers} answers` : 'answer'} (the Orca webhook is unreachable). Try again in a moment.`
          : items.length > 1
            ? `⚠️ ${this.config.botName} did not receive your last ${items.length} messages (the Orca webhook is unreachable). Try again in a moment.`
            : `⚠️ ${this.config.botName} did not receive this message (the Orca webhook is unreachable). Try again in a moment.`,
      );
    }
  }

  /** The message without its media work, when the download or transcription took too long. */
  private fallback(message: InboundMessage, reason: string): WebhookMessage {
    if (!this.stopping) this.logger.warn(`message ${message.id} went without its media: ${reason}`);
    const payload = toPayload(message, this.config.inboxDir, this.stored(message));
    const what = message.kind === 'audio' ? 'not transcribed' : 'media not processed';
    payload.mediaError = payload.mediaError ?? `${what}: ${reason}`;
    return payload;
  }

  private async payload(message: InboundMessage): Promise<WebhookMessage> {
    const payload = toPayload(message, this.config.inboxDir, this.stored(message));
    const path = payload.attachments[0]?.path;
    if (message.kind === 'audio' && path) {
      const result = await this.transcribe(path);
      if (result.transcript) payload.transcript = result.transcript;
      // The audio file still goes along as an attachment; say why there is no transcript.
      if (result.error && !payload.mediaError)
        payload.mediaError = `not transcribed: ${result.error}`;
      if (this.config.transcriptEcho) await this.echo(message, payload, transcriptEcho(result));
    }
    return payload;
  }

  /** The history's copy of the quoted message, to fill what the platform did not send. */
  private stored(message: InboundMessage) {
    if (!message.quotedId) return undefined;
    const { channel, chatId } = externalChat(message.chat);
    return this.history.find(channel, chatId, externalMessageId(message.quotedId));
  }

  /** An answer has no message id of its own (it is the question's): stored as a reply to it. */
  private remember(payload: WebhookMessage, hasId: boolean): void {
    this.history.record({
      channel: payload.channel,
      chatId: payload.chatId,
      ...(hasId ? { messageId: payload.messageId } : {}),
      direction: 'in',
      from: 'owner',
      ...(payload.fromName ? { fromName: payload.fromName } : {}),
      text: payload.text,
      ...(payload.transcript ? { transcript: payload.transcript } : {}),
      attachments: payload.attachments.map((a) => a.path),
      ...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
      ts: Date.parse(payload.ts),
    });
  }

  /** Replies to the voice note with its transcript (or a failure notice), kept in the history. */
  private async echo(
    message: InboundMessage,
    payload: WebhookMessage,
    text: string,
  ): Promise<void> {
    const channel = this.channels.find((c) => c.owns(message.chat));
    if (!channel?.enabled) return;
    try {
      const id = await channel.sendMessage(message.chat, text, message.id);
      this.history.record({
        channel: payload.channel,
        chatId: payload.chatId,
        ...(id ? { messageId: externalMessageId(id) } : {}),
        direction: 'out',
        from: 'relay',
        text,
        attachments: [],
        replyTo: payload.messageId,
        ts: Date.now(),
      });
    } catch (err) {
      this.logger.warn(`could not echo the transcript: ${(err as Error).message}`);
    }
  }

  private async transcribe(path: string): Promise<{ transcript?: string; error?: string }> {
    const unavailable = this.transcriber.unavailable;
    if (unavailable) return { error: unavailable };
    try {
      const transcript = await this.transcriber.transcribe(path);
      return transcript ? { transcript } : {};
    } catch (err) {
      return { error: (err as Error).message };
    }
  }

  /** POSTs with retries and backoff (one short try while stopping); true once accepted. */
  private async post(url: string, payload: WebhookPayload): Promise<boolean> {
    const body = JSON.stringify(payload);
    const token = this.config.relay.webhookToken;
    const attempts = this.stopping ? 1 : RETRY_DELAYS_MS.length + 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt - 1]));
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body,
          signal: AbortSignal.timeout(this.stopping ? SHUTDOWN_POST_TIMEOUT_MS : 30_000),
        });
        if (res.ok) return true;
        this.logger.warn(`webhook answered ${res.status} (attempt ${attempt + 1})`);
        if (!retryable(res.status)) return false;
      } catch (err) {
        this.logger.warn(`webhook unreachable (attempt ${attempt + 1}): ${(err as Error).name}`);
      }
      // A stop signal arrived while retrying: stop here, the batch is kept for the next start.
      if (this.stopping) break;
    }
    this.logger.error(
      `gave up forwarding ${payload.channel} message ${payload.messageId}${payload.messages.length > 1 ? ` (batch of ${payload.messages.length})` : ''}`,
    );
    return false;
  }

  private async tell(chat: string, text: string): Promise<void> {
    try {
      const channel = this.channels.find((c) => c.owns(chat));
      if (channel?.enabled) await channel.sendMessage(chat, text);
    } catch (err) {
      this.logger.warn(`could not tell the owner: ${(err as Error).message}`);
    }
  }
}
