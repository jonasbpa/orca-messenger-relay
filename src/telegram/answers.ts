import { type WebhookMessage } from '../relay/relay.js';
import { type Answer } from './questions.js';
import { displayName } from './updates.js';

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

/** Subset of the Bot API `CallbackQuery` (an inline button tap). */
export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  /** The message with the button; `date` 0 when it is too old to be read. */
  message?: { message_id: number; date: number; chat: { id: number; type: string } };
  data?: string;
}

/** Subset of the Bot API `PollAnswer` (a vote in a non-anonymous poll). */
export interface TgPollAnswer {
  poll_id: string;
  user?: TgUser;
  /** Empty when the vote was retracted. */
  option_ids: number[];
}

/**
 * Webhook message for an answer the owner gave by tapping a button or voting. A tap has no
 * message of its own: `messageId`, `replyTo` and `quoted` are the question message.
 */
export function answerMessage(args: {
  chatId: string;
  user: TgUser;
  questionMessageId: number;
  questionText: string;
  text: string;
  answers: Answer[];
  now: number;
}): WebhookMessage {
  const id = String(args.questionMessageId);
  const name = displayName(args.user);
  return {
    channel: 'telegram',
    chatId: args.chatId,
    from: String(args.user.id),
    ...(name ? { fromName: name } : {}),
    messageId: id,
    text: args.text,
    replyTo: id,
    quoted: { messageId: id, from: 'bot', text: args.questionText },
    attachments: [],
    answers: args.answers,
    ts: new Date(args.now).toISOString(),
  };
}
