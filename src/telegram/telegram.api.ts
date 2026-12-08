import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';

export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    description: string,
  ) {
    super(`telegram ${method} failed${code ? ` (${code})` : ''}: ${description}`);
  }
}

/** Thin Telegram Bot API client (native fetch, no SDK). The token never appears in errors. */
@Injectable()
export class TelegramApi {
  constructor(@Inject(RELAY_CONFIG) private readonly config: RelayConfig) {}

  get enabled(): boolean {
    return Boolean(this.config.telegram.botToken);
  }

  async call<T>(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    return this.request<T>(method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /** Uploads a local file with `sendPhoto` / `sendDocument` (multipart). */
  async upload(
    method: 'sendPhoto' | 'sendDocument',
    field: 'photo' | 'document',
    chatId: string,
    path: string,
    caption: string,
    replyTo?: number,
  ): Promise<{ message_id: number }> {
    const form = new FormData();
    form.set('chat_id', chatId);
    if (caption) form.set('caption', caption);
    if (replyTo !== undefined) {
      form.set(
        'reply_parameters',
        JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }),
      );
    }
    form.set(field, new Blob([await readFile(path)]), basename(path));
    return this.request(method, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
  }

  /** Downloads a file by id (Bot API limit: 20 MB). */
  async download(fileId: string): Promise<{ data: Buffer; filePath: string }> {
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!file.file_path) throw new TelegramError('getFile', undefined, 'no file path');
    const res = await fetch(`${this.base()}/file/bot${this.token()}/${file.file_path}`, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new TelegramError('download', res.status, res.statusText);
    return { data: Buffer.from(await res.arrayBuffer()), filePath: file.file_path };
  }

  private async request<T>(method: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base()}/bot${this.token()}/${method}`, init);
    } catch (err) {
      // Network errors can carry the URL (and so the token): report the type only.
      throw new TelegramError(method, undefined, (err as Error).name);
    }
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: T;
      error_code?: number;
      description?: string;
    };
    if (!body.ok) {
      throw new TelegramError(method, body.error_code ?? res.status, body.description ?? 'error');
    }
    return body.result as T;
  }

  private base(): string {
    return this.config.telegram.apiUrl;
  }

  private token(): string {
    const token = this.config.telegram.botToken;
    if (!token) throw new Error('telegram is not configured');
    return token;
  }
}
