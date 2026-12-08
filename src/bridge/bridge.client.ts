import { Inject, Injectable, Logger } from '@nestjs/common';
import { type Channel, TELEGRAM_PREFIX } from '../channels/channel.js';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';
import { MAX_CHUNK } from './outgoing.js';

/** WhatsApp channel: talks to wa-bridge's loopback HTTP API. */
@Injectable()
export class BridgeClient implements Channel {
  readonly name = 'whatsapp' as const;
  readonly maxChunk = MAX_CHUNK;
  readonly disabledReason = 'whatsapp is disabled on this relay (RELAY_WHATSAPP_ENABLED=false)';
  private readonly logger = new Logger(BridgeClient.name);

  constructor(@Inject(RELAY_CONFIG) private readonly config: RelayConfig) {}

  get enabled(): boolean {
    return this.config.whatsappEnabled;
  }

  owns(chat: string): boolean {
    return !chat.startsWith(TELEGRAM_PREFIX);
  }

  async sendMessage(chat: string, text: string, replyTo?: string): Promise<string | undefined> {
    const res = (await this.post('/send', { chat, text, ...(replyTo ? { replyTo } : {}) })) as {
      id?: unknown;
    };
    return typeof res.id === 'string' && res.id ? res.id : undefined;
  }

  async sendFile(
    chat: string,
    path: string,
    caption: string,
    replyTo?: string,
  ): Promise<string | undefined> {
    const res = (await this.post('/send-file', {
      chat,
      path,
      caption,
      ...(replyTo ? { replyTo } : {}),
    })) as { id?: unknown };
    return typeof res.id === 'string' && res.id ? res.id : undefined;
  }

  async react(chat: string, messageId: string, emoji: string): Promise<void> {
    await this.post('/react', { chat, id: messageId, emoji });
  }

  async typing(chat: string, on: boolean): Promise<void> {
    await this.post('/typing', { chat, on });
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    // wa-bridge is not running when WhatsApp is off: never call it.
    if (!this.enabled) throw new Error(this.disabledReason);
    const res = await fetch(`${this.config.bridgeUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.config.bridgeToken ?? ''}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      this.logger.warn(`bridge ${path} answered ${res.status}`);
      throw new Error(`bridge ${path} failed with ${res.status}`);
    }
    return res.json().catch(() => ({}));
  }
}
