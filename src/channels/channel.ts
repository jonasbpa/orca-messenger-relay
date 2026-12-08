/** A messaging channel the relay talks to the owner through (WhatsApp, Telegram). */
export interface Channel {
  readonly name: 'whatsapp' | 'telegram';
  /** Whether the channel is configured (Telegram needs a bot token). */
  readonly enabled: boolean;
  /** Why the channel is off, for the error a send to it gets. */
  readonly disabledReason: string;
  /** Whether a chat id belongs to this channel. */
  owns(chat: string): boolean;
  /** Longest text sent in one message. */
  readonly maxChunk: number;
  /**
   * Sends one message (already within maxChunk) and returns its id, if known. `markup` is a
   * Telegram `reply_markup` (inline keyboard, force reply); other channels ignore it.
   */
  sendMessage(
    chat: string,
    text: string,
    replyTo?: string,
    markup?: Record<string, unknown>,
  ): Promise<string | undefined>;
  /** Sends a local file (images as photos, the rest as documents) and returns its id. */
  sendFile(
    chat: string,
    path: string,
    caption: string,
    replyTo?: string,
  ): Promise<string | undefined>;
  /** Reacts to a message with an emoji; an empty emoji removes the reaction. */
  react(chat: string, messageId: string, emoji: string): Promise<void>;
  typing(chat: string, on: boolean): Promise<void>;
}

/** Injection token for the list of channels. */
export const CHANNELS = Symbol('CHANNELS');

export const TELEGRAM_PREFIX = 'tg:';
