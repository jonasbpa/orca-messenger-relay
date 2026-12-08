import { basename, extname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { InboundMessage } from '../bridge/bridge.schemas.js';
import { TELEGRAM_PREFIX } from '../channels/channel.js';
import type { HistoryRecord } from '../history/history.js';
import {
  type Answer,
  type ButtonSpec,
  buttonsInputSchema,
  MAX_OPTIONS,
  MAX_POLL_QUESTION,
  parseButtons,
} from '../telegram/questions.js';

export const RELAY_CHANNELS = ['whatsapp', 'telegram'] as const;
export type RelayChannel = (typeof RELAY_CHANNELS)[number];

export interface RelayAttachment {
  /** Absolute path on this PC. */
  path: string;
  mime: string;
  name: string;
}

/** One inbound message as the webhook describes it. */
export interface WebhookMessage {
  channel: RelayChannel;
  /** WhatsApp JID, or the Telegram chat id. Pass it back unchanged to /internal/send. */
  chatId: string;
  /** Sender's phone number (WhatsApp) or Telegram user id. */
  from: string;
  fromName?: string;
  messageId: string;
  text: string;
  /** Voice note transcription (whisper.cpp), when the message was audio. */
  transcript?: string;
  /** Id of the message this one replies to (quotes). */
  replyTo?: string;
  /** What the quoted message said, from the platform or the relay's history. */
  quoted?: QuotedMessage;
  attachments: RelayAttachment[];
  /** Why media in the message could not be stored, if it could not. */
  mediaError?: string;
  /**
   * Telegram: the owner answered one of the bot's questions by tapping a button or voting in a
   * poll (short debounce). `replyTo` / `quoted` are the question message. In a merged payload,
   * every message's answers in order.
   */
  answers?: Answer[];
  /** ISO 8601 time the message was sent. */
  ts: string;
}

/**
 * What the Orca bot receives: consecutive messages of a chat, debounced into one POST.
 * The top level reads like a single message (the last one's id, sender and time, texts and
 * transcripts joined by newlines, attachments merged in order); `messages` keeps each one.
 */
export interface WebhookPayload extends WebhookMessage {
  /** Every message of the batch, oldest first (one entry when the owner sent one message). */
  messages: WebhookMessage[];
}

export interface QuotedMessage {
  messageId: string;
  /** "owner", "bot", a display name, or "unknown". */
  from: string;
  /** Text or caption ("" when neither the platform nor the history knows it). */
  text: string;
  /** Files of the quoted message, when the history has them. */
  attachments?: RelayAttachment[];
}

/** Internal chat key (`tg:<id>` for Telegram, the JID for WhatsApp). */
export function internalChat(channel: RelayChannel, chatId: string): string {
  return channel === 'telegram' ? `${TELEGRAM_PREFIX}${chatId}` : chatId;
}

export function externalChat(chat: string): { channel: RelayChannel; chatId: string } {
  return chat.startsWith(TELEGRAM_PREFIX)
    ? { channel: 'telegram', chatId: chat.slice(TELEGRAM_PREFIX.length) }
    : { channel: 'whatsapp', chatId: chat };
}

/** Message ids without the internal Telegram prefixes (`tg:` / `tg-`). */
export function externalMessageId(id: string): string {
  return /^tg[:-]/.test(id) ? id.slice(3) : id;
}

/** Waits between delivery attempts to the webhook (the first attempt is immediate). */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000];

/** Whether a webhook status is worth retrying; other 4xx answers will not change. */
export function retryable(status: number): boolean {
  return status >= 500 || status === 408 || status === 425 || status === 429;
}

/** Whether `path` lies inside `dir` (media paths come from the bridge; trust only the inbox). */
export function inside(dir: string, path: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
};

export function mimeFor(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/** Images Telegram and WhatsApp show inline; everything else goes as a document. */
export function isPhoto(mime: string): boolean {
  return ['image/jpeg', 'image/png', 'image/webp'].includes(mime);
}

export function attachmentFor(path: string, mime: string, name?: string): RelayAttachment {
  return { path, mime, name: name || basename(path) };
}

/**
 * Webhook body for an inbound message (before transcription). Media outside the inbox is
 * dropped. `stored` is the history's copy of the quoted message, if any.
 */
export function toPayload(
  message: InboundMessage,
  inboxDir: string,
  stored?: HistoryRecord,
): WebhookMessage {
  const { channel, chatId } = externalChat(message.chat);
  const media = message.media;
  const path = media?.path && inside(inboxDir, media.path) ? resolve(media.path) : undefined;
  return {
    channel,
    chatId,
    from: message.sender,
    ...(message.senderName ? { fromName: message.senderName } : {}),
    messageId: externalMessageId(message.id),
    text: message.text,
    ...(message.quotedId ? { replyTo: externalMessageId(message.quotedId) } : {}),
    ...quotedContext(message, stored),
    attachments: path && media ? [attachmentFor(path, media.mime, media.fileName)] : [],
    ...(media?.error ? { mediaError: media.error } : {}),
    ts: new Date(message.timestamp * 1000).toISOString(),
  };
}

/**
 * One webhook body for a batch of messages from the same chat, oldest first. A single message
 * keeps its exact shape (plus `messages` with itself). For several: `messageId`, `from`,
 * `fromName` and `ts` are the last message's; `text` and `transcript` join the non-empty ones
 * with a newline; `attachments` are concatenated in order; `mediaError` joins the distinct ones with
 * "; "; `replyTo` / `quoted` are the first message's that quotes something.
 */
export function mergeMessages(batch: WebhookMessage[]): WebhookPayload {
  const first = batch[0];
  const last = batch.at(-1);
  if (!first || !last) throw new Error('mergeMessages: empty batch');
  if (batch.length === 1) return { ...first, messages: [first] };
  const join = (parts: (string | undefined)[]) =>
    parts.filter((p): p is string => Boolean(p?.trim())).join('\n');
  const transcript = join(batch.map((m) => m.transcript));
  const mediaError = [...new Set(batch.map((m) => m.mediaError).filter(Boolean))].join('; ');
  const quoting = batch.find((m) => m.replyTo);
  const answers = batch.flatMap((m) => m.answers ?? []);
  return {
    channel: last.channel,
    chatId: last.chatId,
    from: last.from,
    ...(last.fromName ? { fromName: last.fromName } : {}),
    messageId: last.messageId,
    text: join(batch.map((m) => m.text)),
    ...(transcript ? { transcript } : {}),
    ...(quoting?.replyTo ? { replyTo: quoting.replyTo } : {}),
    ...(quoting?.quoted ? { quoted: quoting.quoted } : {}),
    attachments: batch.flatMap((m) => m.attachments),
    ...(mediaError ? { mediaError } : {}),
    ...(answers.length ? { answers } : {}),
    ts: last.ts,
    messages: batch,
  };
}

/**
 * The quoted message: the platform's text and sender first, the history for what it lacks
 * (text of a bare file, transcripts, attachments). Omitted when nothing is known.
 */
export function quotedContext(
  message: InboundMessage,
  stored?: HistoryRecord,
): { quoted?: QuotedMessage } {
  if (!message.quotedId) return {};
  const text = [message.quotedText, stored?.text, stored?.transcript].find((t) => t?.trim()) ?? '';
  const from = message.quotedFrom ?? stored?.from;
  const attachments = (stored?.attachments ?? []).map((path) => attachmentFor(path, mimeFor(path)));
  if (!text && !from && !attachments.length) return {};
  return {
    quoted: {
      messageId: externalMessageId(message.quotedId),
      from: from ?? 'unknown',
      text,
      ...(attachments.length ? { attachments } : {}),
    },
  };
}

/** What the owner is told after a voice note: its transcript, or why there is none. */
export function transcriptEcho(result: { transcript?: string; error?: string }): string {
  if (result.transcript) return `🎙️ ${result.transcript}`;
  if (result.error) return `⚠️ Voice note not transcribed: ${result.error}`;
  return '🎙️ (no speech detected)';
}

const absolutePath = z
  .string()
  .min(1)
  .max(1000)
  .refine((p) => isAbsolute(p), 'must be an absolute path');

const buttonsSchema = (defaultAllLabel?: string) =>
  buttonsInputSchema.transform((input, ctx): ButtonSpec => {
    try {
      return parseButtons(input, defaultAllLabel);
    } catch (err) {
      const issue = err instanceof z.ZodError ? err.issues[0] : undefined;
      ctx.addIssue({
        code: 'custom',
        message: `buttons: ${
          issue ? `${issue.path.join('.') || 'value'}: ${issue.message}` : (err as Error).message
        }`,
      });
      return z.NEVER;
    }
  });

export const pollSchema = z.object({
  question: z.string().trim().min(1).max(MAX_POLL_QUESTION),
  options: z.array(z.string().trim().min(1).max(100)).min(2).max(MAX_OPTIONS),
  /** Several options may be chosen. */
  multi: z.boolean().optional(),
});

export type PollRequest = z.infer<typeof pollSchema>;

/** `/internal/send` body; `defaultAllLabel` labels an answer-all button given without a label. */
export const sendRequestSchemaFor = (defaultAllLabel?: string) =>
  z
    .object({
      channel: z.enum(RELAY_CHANNELS),
      chatId: z.string().min(1).max(200),
      text: z.string().max(60_000).optional(),
      files: z.array(absolutePath).max(10).optional(),
      replyTo: z.string().min(1).max(200).optional(),
      /** Telegram: inline buttons under the (last chunk of the) text, one block per question. */
      buttons: buttonsSchema(defaultAllLabel).optional(),
      /** Telegram: a native poll instead of text. */
      poll: pollSchema.optional(),
      /** Telegram: ask for a reply (the owner's answer quotes this message). */
      forceReply: z
        .union([
          z.boolean(),
          z.object({ placeholder: z.string().trim().min(1).max(64).optional() }),
        ])
        .optional(),
    })
    .superRefine((r, ctx) => {
      const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
      const hasText = Boolean(r.text?.trim());
      const interactive = [r.buttons, r.poll, r.forceReply].filter(Boolean).length;
      if (!hasText && !r.files?.length && !r.buttons && !r.poll) {
        issue('text or files is required');
      }
      if (interactive && r.channel !== 'telegram') {
        issue('buttons, poll and forceReply are Telegram only');
      }
      if (interactive > 1) issue('give only one of buttons, poll and forceReply');
      if (r.poll && (hasText || r.files?.length)) issue('poll is sent alone (no text or files)');
      if (r.forceReply && !hasText) issue('forceReply needs text');
    });

export const sendRequestSchema = sendRequestSchemaFor();

export type SendRequest = z.infer<ReturnType<typeof sendRequestSchemaFor>>;

export const reactRequestSchema = z.object({
  channel: z.enum(RELAY_CHANNELS),
  chatId: z.string().min(1).max(200),
  messageId: z.string().min(1).max(200),
  /** Empty string removes the reaction. */
  emoji: z.string().max(20),
});

export type ReactRequest = z.infer<typeof reactRequestSchema>;

export const typingRequestSchema = z.object({
  channel: z.enum(RELAY_CHANNELS),
  chatId: z.string().min(1).max(200),
  on: z.boolean(),
});

export type TypingRequest = z.infer<typeof typingRequestSchema>;
