import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { AuditLog } from '../audit/audit.log.js';
import type { InboundMessage } from '../bridge/bridge.schemas.js';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';
import { Database } from '../db/database.js';
import { RelayForwarder } from '../relay/forwarder.service.js';
import { type TgCallbackQuery, type TgPollAnswer } from './answers.js';
import { TelegramAnswers } from './answers.service.js';
import { MAX_ATTEMPTS, PendingUpdates } from './pending.store.js';
import { TelegramApi } from './telegram.api.js';
import { classifyMessage, extensionFor, type MediaPlan, type TgMessage } from './updates.js';

const POLL_TIMEOUT_S = 50;
const MAX_DOWNLOAD_BYTES = 20 << 20;
/** Wait before retrying a message whose handling threw. */
const RETRY_DELAY_MS = 5_000;

/**
 * Receives Telegram messages by long polling (no public URL or webhook needed) and hands
 * allowed ones to the relay, like WhatsApp messages.
 */
@Injectable()
export class TelegramPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramPoller.name);
  private stopped = false;
  /** Unknown users told their id, so a stranger cannot make the bot spam replies. */
  private readonly toldIds = new Set<number>();

  constructor(
    @Inject(RELAY_CONFIG) private readonly config: RelayConfig,
    private readonly api: TelegramApi,
    private readonly relay: RelayForwarder,
    private readonly store: Database,
    private readonly pending: PendingUpdates,
    private readonly audit: AuditLog,
    private readonly answers: TelegramAnswers,
  ) {}

  onModuleInit(): void {
    if (!this.api.enabled) return;
    if (this.config.telegram.allowedUsers.length === 0) {
      this.logger.warn(
        'RELAY_TELEGRAM_ALLOWED_USERS is empty: message the bot once, it replies with your user id.',
      );
    }
    // Messages a previous run received but did not finish forwarding (crash, kill, restart).
    for (const left of this.pending.all()) void this.run(left.updateId, left.message);
    void this.loop();
  }

  onModuleDestroy(): void {
    this.stopped = true;
  }

  private async loop(): Promise<void> {
    let backoff = 1_000;
    while (!this.stopped) {
      try {
        const offset = Number(this.store.getKv('telegram_offset') ?? 0);
        const updates = await this.api.call<
          {
            update_id: number;
            message?: TgMessage;
            callback_query?: TgCallbackQuery;
            poll_answer?: TgPollAnswer;
          }[]
        >(
          'getUpdates',
          {
            offset,
            timeout: POLL_TIMEOUT_S,
            allowed_updates: ['message', 'callback_query', 'poll_answer'],
          },
          (POLL_TIMEOUT_S + 15) * 1000,
        );
        for (const update of updates) {
          // Store the message before advancing, so a crash while it is downloaded or
          // transcribed replays it on the next start (attempts stop a poison message).
          if (update.message) this.pending.add(update.update_id, update.message);
          this.store.setKv('telegram_offset', String(update.update_id + 1));
          if (update.message) void this.run(update.update_id, update.message);
          // Answers to the bot's questions skip the debounce and are not replayed (see TelegramAnswers).
          if (update.callback_query) this.track(this.answers.callback(update.callback_query));
          if (update.poll_answer) this.track(this.answers.pollAnswer(update.poll_answer));
        }
        backoff = 1_000;
      } catch (err) {
        if (this.stopped) return;
        this.logger.warn((err as Error).message);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  private track(done: Promise<void>): void {
    void done.catch((err: unknown) =>
      this.logger.warn(`telegram answer failed: ${(err as Error).message}`),
    );
  }

  /** Handles a stored message until it is forwarded, or gives up after MAX_ATTEMPTS. */
  private async run(updateId: number, msg: TgMessage): Promise<void> {
    while (!this.stopped) {
      const attempt = this.pending.attempt(updateId);
      if (attempt > MAX_ATTEMPTS) {
        await this.giveUp(updateId, msg);
        return;
      }
      try {
        await this.handle(msg);
        this.pending.done(updateId);
        return;
      } catch (err) {
        this.logger.warn(
          `telegram message ${msg.message_id} failed (attempt ${attempt}): ${(err as Error).message}`,
        );
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }

  private async giveUp(updateId: number, msg: TgMessage): Promise<void> {
    this.pending.done(updateId);
    this.logger.error(
      `gave up on telegram message ${msg.message_id} after ${MAX_ATTEMPTS} attempts`,
    );
    this.audit.write({ event: 'telegram-gave-up', attempts: MAX_ATTEMPTS });
    await this.api
      .call('sendMessage', {
        chat_id: msg.chat.id,
        text: `⚠️ ${this.config.botName} could not process this message after ${MAX_ATTEMPTS} attempts, so it was dropped. Please send it again.`,
        reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
      })
      .catch(() => undefined);
  }

  private async handle(msg: TgMessage): Promise<void> {
    const c = classifyMessage(msg, this.config.telegram.allowedUsers);
    if (!c.accept) {
      if (c.reason === 'unknown-user' && c.userId !== undefined && !this.toldIds.has(c.userId)) {
        this.toldIds.add(c.userId);
        this.audit.write({ event: 'telegram-unknown-user' });
        await this.api
          .call('sendMessage', {
            chat_id: msg.chat.id,
            text: `This bot is private. Your Telegram user id is ${c.userId}.`,
          })
          .catch(() => undefined);
      }
      return;
    }

    const inbound: InboundMessage = {
      id: `tg-${msg.message_id}`,
      chat: c.chat,
      sender: c.sender,
      ...(c.senderName ? { senderName: c.senderName } : {}),
      text: c.text,
      kind: c.kind,
      timestamp: msg.date,
      ...(c.quotedId ? { quotedId: c.quotedId } : {}),
      ...(c.quotedText ? { quotedText: c.quotedText } : {}),
      ...(c.quotedFrom ? { quotedFrom: c.quotedFrom } : {}),
    };
    if (c.unsupported) inbound.media = { mime: 'video/*', error: c.unsupported };
    // The download runs inside the relay's debounce window: the message holds its chat's batch
    // open until the file (and its transcript) lands.
    await this.relay.process(inbound, c.media ? this.download(msg.message_id, c.media) : undefined);
  }

  private async download(
    messageId: number,
    media: MediaPlan,
  ): Promise<NonNullable<InboundMessage['media']>> {
    const info = {
      mime: media.mime,
      ...(media.fileName ? { fileName: media.fileName } : {}),
      ...(media.seconds !== undefined ? { seconds: media.seconds } : {}),
      ...(media.voice ? { voice: true } : {}),
    };
    if (media.size !== undefined && media.size > MAX_DOWNLOAD_BYTES) {
      return { ...info, error: 'file is too large (Telegram bots get up to 20 MB)' };
    }
    try {
      const { data, filePath } = await this.api.download(media.fileId);
      await mkdir(this.config.inboxDir, { recursive: true });
      const path = join(
        this.config.inboxDir,
        `tg-${messageId}${extensionFor(media.mime, media.fileName, filePath)}`,
      );
      await writeFile(path, data, { mode: 0o600 });
      return { ...info, path };
    } catch (err) {
      this.logger.warn(`download failed: ${(err as Error).message}`);
      return { ...info, error: 'download failed' };
    }
  }
}
