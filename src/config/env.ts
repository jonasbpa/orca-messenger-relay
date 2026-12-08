import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

const csvDigits = z
  .string()
  .default('')
  .transform((raw) =>
    raw
      .split(',')
      .map((n) => n.replace(/\D/g, ''))
      .filter(Boolean),
  );

const optional = z
  .string()
  .optional()
  .transform((v) => (v?.trim() ? v.trim() : undefined));

/** true/false, 1/0, yes/no, on/off; empty means the default. */
const flag = (fallback: boolean) =>
  z.preprocess(
    (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
    z.stringbool().default(fallback),
  );

/** Milliseconds; empty means the default. */
const ms = (fallback: number) =>
  z.preprocess(
    (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
    z.coerce.number().int().nonnegative().default(fallback),
  );

const envSchema = z.object({
  RELAY_HOST: z.string().default('127.0.0.1'),
  RELAY_PORT: z.coerce.number().int().positive().default(7780),
  RELAY_BRIDGE_URL: z.url().default('http://127.0.0.1:7781'),
  // WhatsApp only (required unless RELAY_WHATSAPP_ENABLED=false): the relay <-> wa-bridge
  // secret and the phone numbers allowed to talk to the bot.
  RELAY_BRIDGE_TOKEN: optional.refine(
    (v) => !v || v.length >= 32,
    'must be at least 32 characters',
  ),
  RELAY_ALLOWED_NUMBERS: csvDigits,
  RELAY_STATE_DIR: z.string().default('data'),
  // Name of the bot behind the relay, used in the few notices the relay sends itself.
  RELAY_BOT_NAME: z.string().trim().min(1).max(64).default('The bot'),
  // false: no wa-bridge. The relay never calls it and refuses WhatsApp sends and inbound.
  RELAY_WHATSAPP_ENABLED: flag(true),
  // Echo each voice note's transcript (or a failure notice) back to the owner.
  RELAY_TRANSCRIPT_ECHO: flag(true),
  // Consecutive messages of a chat go to the webhook as one POST once the chat stayed quiet
  // this long (0: no waiting), and at most this long after the first one.
  RELAY_DEBOUNCE_MS: ms(8_000),
  RELAY_DEBOUNCE_MAX_WAIT_MS: ms(30_000),
  // The same for answers to questions (button taps, poll votes): shorter, so quick taps still
  // reach the bot together in one POST (with any typed messages waiting) without much delay.
  RELAY_ANSWER_DEBOUNCE_MS: ms(3_000),
  RELAY_ANSWER_DEBOUNCE_MAX_WAIT_MS: ms(10_000),
  // The Orca bot: every allowed inbound message is POSTed to this webhook.
  RELAY_WEBHOOK_URL: z
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  // Sent as `Authorization: Bearer <token>` to the webhook, when the webhook wants one.
  RELAY_WEBHOOK_TOKEN: optional,
  // Bearer token the Orca bot uses for /internal/send and /internal/react. Unset: both refuse.
  RELAY_API_TOKEN: optional.refine((v) => !v || v.length >= 32, 'must be at least 32 characters'),
  RELAY_INBOX_DIR: z.string().default('data/inbox'),
  RELAY_FFMPEG_BIN: z.string().default('ffmpeg'),
  RELAY_WHISPER_BIN: optional,
  RELAY_WHISPER_MODEL: optional,
  RELAY_WHISPER_LANG: z.string().default('auto'),
  // Telegram bot (from @BotFather). Only these Telegram user ids may talk to it.
  RELAY_TELEGRAM_BOT_TOKEN: optional,
  // Label of the answer-all button when a send asks for one without its own label.
  RELAY_TELEGRAM_ALL_LABEL: z.string().trim().min(1).max(60).default('All recommended'),
  // Override only for a self-hosted Bot API server (or tests).
  RELAY_TELEGRAM_API_URL: z.url().default('https://api.telegram.org'),
  RELAY_TELEGRAM_ALLOWED_USERS: z
    .string()
    .default('')
    .transform((raw) =>
      raw
        .split(',')
        .map((v) => v.trim())
        .filter((v) => /^\d+$/.test(v)),
    ),
});

export interface RelayConfig {
  botName: string;
  host: string;
  port: number;
  bridgeUrl: string;
  /** Unset only when WhatsApp is disabled. */
  bridgeToken: string | undefined;
  allowedNumbers: string[];
  whatsappEnabled: boolean;
  transcriptEcho: boolean;
  debounce: { quietMs: number; maxWaitMs: number };
  answerDebounce: { quietMs: number; maxWaitMs: number };
  stateDir: string;
  inboxDir: string;
  relay: {
    webhookUrl: string | undefined;
    webhookToken: string | undefined;
    token: string | undefined;
  };
  telegram: {
    botToken: string | undefined;
    allowedUsers: string[];
    apiUrl: string;
    allLabel: string;
  };
  transcription: {
    ffmpegBin: string;
    whisperBin: string | undefined;
    whisperModel: string | undefined;
    language: string;
  };
}

export function loadConfig(env: Record<string, string | undefined>): RelayConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment:\n  ${issues.join('\n  ')}`);
  }
  const e = parsed.data;
  const stateDir = isAbsolute(e.RELAY_STATE_DIR) ? e.RELAY_STATE_DIR : resolve(e.RELAY_STATE_DIR);

  if (e.RELAY_HOST !== '127.0.0.1' && e.RELAY_HOST !== '::1' && e.RELAY_HOST !== 'localhost') {
    throw new Error('Invalid environment:\n  RELAY_HOST: must be a loopback address');
  }
  if (e.RELAY_WHATSAPP_ENABLED) {
    const missing = [
      ...(e.RELAY_BRIDGE_TOKEN ? [] : ['RELAY_BRIDGE_TOKEN: required while WhatsApp is enabled']),
      ...(e.RELAY_ALLOWED_NUMBERS.length
        ? []
        : ['RELAY_ALLOWED_NUMBERS: must list at least one phone number while WhatsApp is enabled']),
    ];
    if (missing.length) throw new Error(`Invalid environment:\n  ${missing.join('\n  ')}`);
  }

  return {
    botName: e.RELAY_BOT_NAME,
    host: e.RELAY_HOST,
    port: e.RELAY_PORT,
    bridgeUrl: e.RELAY_BRIDGE_URL.replace(/\/+$/, ''),
    bridgeToken: e.RELAY_BRIDGE_TOKEN,
    allowedNumbers: e.RELAY_ALLOWED_NUMBERS,
    whatsappEnabled: e.RELAY_WHATSAPP_ENABLED,
    transcriptEcho: e.RELAY_TRANSCRIPT_ECHO,
    debounce: {
      quietMs: e.RELAY_DEBOUNCE_MS,
      maxWaitMs: Math.max(e.RELAY_DEBOUNCE_MAX_WAIT_MS, e.RELAY_DEBOUNCE_MS),
    },
    answerDebounce: {
      quietMs: e.RELAY_ANSWER_DEBOUNCE_MS,
      maxWaitMs: Math.max(e.RELAY_ANSWER_DEBOUNCE_MAX_WAIT_MS, e.RELAY_ANSWER_DEBOUNCE_MS),
    },
    stateDir,
    inboxDir: isAbsolute(e.RELAY_INBOX_DIR) ? e.RELAY_INBOX_DIR : resolve(e.RELAY_INBOX_DIR),
    relay: {
      webhookUrl: e.RELAY_WEBHOOK_URL,
      webhookToken: e.RELAY_WEBHOOK_TOKEN,
      token: e.RELAY_API_TOKEN,
    },
    telegram: {
      botToken: e.RELAY_TELEGRAM_BOT_TOKEN,
      allowedUsers: e.RELAY_TELEGRAM_ALLOWED_USERS,
      apiUrl: e.RELAY_TELEGRAM_API_URL.replace(/\/+$/, ''),
      allLabel: e.RELAY_TELEGRAM_ALL_LABEL,
    },
    transcription: {
      ffmpegBin: e.RELAY_FFMPEG_BIN,
      whisperBin: e.RELAY_WHISPER_BIN,
      whisperModel: e.RELAY_WHISPER_MODEL,
      language: e.RELAY_WHISPER_LANG,
    },
  };
}

/** Injection token for the parsed configuration. */
export const RELAY_CONFIG = Symbol('RELAY_CONFIG');
