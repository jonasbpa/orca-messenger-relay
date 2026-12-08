import { TELEGRAM_PREFIX } from '../channels/channel.js';

/** Subset of the Telegram Bot API `Message` the relay reads. */
export interface TgMessage {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
  from?: {
    id: number;
    is_bot?: boolean;
    first_name?: string;
    last_name?: string;
    username?: string;
  };
  text?: string;
  caption?: string;
  voice?: TgFile & { duration?: number; mime_type?: string };
  audio?: TgFile & { duration?: number; mime_type?: string; file_name?: string };
  photo?: (TgFile & { width: number; height: number })[];
  document?: TgFile & { mime_type?: string; file_name?: string };
  video?: TgFile;
  reply_to_message?: {
    message_id: number;
    from?: {
      id: number;
      is_bot?: boolean;
      first_name?: string;
      last_name?: string;
      username?: string;
    };
    text?: string;
    caption?: string;
    /** A poll the bot sent: its question stands in for the text. */
    poll?: { question: string };
  };
}

export interface TgFile {
  file_id: string;
  file_size?: number;
}

/** What to download for a message, if anything. */
export interface MediaPlan {
  fileId: string;
  kind: 'audio' | 'image' | 'document';
  mime: string;
  fileName?: string;
  seconds?: number;
  voice?: boolean;
  size?: number;
}

export type Classified =
  | { accept: false; reason: 'not-private' | 'bot' | 'unknown-user'; userId?: number }
  | {
      accept: true;
      chat: string;
      sender: string;
      senderName?: string;
      text: string;
      kind: 'text' | 'audio' | 'image' | 'document' | 'unknown';
      quotedId?: string;
      quotedText?: string;
      quotedFrom?: string;
      media?: MediaPlan;
      unsupported?: string;
    };

export function chatIdOf(chat: string): string {
  return chat.slice(TELEGRAM_PREFIX.length);
}

/** Decides whether a Telegram message is for the bot and what it contains. */
export function classifyMessage(msg: TgMessage, allowedUsers: string[]): Classified {
  if (msg.chat.type !== 'private') return { accept: false, reason: 'not-private' };
  const user = msg.from;
  if (!user || user.is_bot) return { accept: false, reason: 'bot' };
  if (!allowedUsers.includes(String(user.id))) {
    return { accept: false, reason: 'unknown-user', userId: user.id };
  }

  const base = {
    accept: true as const,
    chat: `${TELEGRAM_PREFIX}${msg.chat.id}`,
    sender: String(user.id),
    ...(displayName(user) ? { senderName: displayName(user) } : {}),
    text: (msg.text ?? msg.caption ?? '').replace(/^(\/\w+)@\w+/, '$1'),
    ...(msg.reply_to_message ? quoted(msg.reply_to_message, user.id) : {}),
  };

  if (msg.voice) {
    return {
      ...base,
      kind: 'audio',
      media: {
        fileId: msg.voice.file_id,
        kind: 'audio',
        mime: msg.voice.mime_type ?? 'audio/ogg',
        voice: true,
        ...(msg.voice.duration !== undefined ? { seconds: msg.voice.duration } : {}),
        ...(msg.voice.file_size !== undefined ? { size: msg.voice.file_size } : {}),
      },
    };
  }
  if (msg.audio) {
    return {
      ...base,
      kind: 'audio',
      media: {
        fileId: msg.audio.file_id,
        kind: 'audio',
        mime: msg.audio.mime_type ?? 'audio/mpeg',
        ...(msg.audio.file_name ? { fileName: msg.audio.file_name } : {}),
        ...(msg.audio.duration !== undefined ? { seconds: msg.audio.duration } : {}),
        ...(msg.audio.file_size !== undefined ? { size: msg.audio.file_size } : {}),
      },
    };
  }
  if (msg.photo?.length) {
    const largest = msg.photo.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    return {
      ...base,
      kind: 'image',
      media: {
        fileId: largest.file_id,
        kind: 'image',
        mime: 'image/jpeg',
        ...(largest.file_size !== undefined ? { size: largest.file_size } : {}),
      },
    };
  }
  if (msg.document) {
    return {
      ...base,
      kind: 'document',
      media: {
        fileId: msg.document.file_id,
        kind: 'document',
        mime: msg.document.mime_type ?? 'application/octet-stream',
        ...(msg.document.file_name ? { fileName: msg.document.file_name } : {}),
        ...(msg.document.file_size !== undefined ? { size: msg.document.file_size } : {}),
      },
    };
  }
  if (msg.video) return { ...base, kind: 'unknown', unsupported: 'video is not supported' };
  return { ...base, kind: msg.text !== undefined ? 'text' : 'unknown' };
}

/** File extension for a downloaded file. */
export function extensionFor(mime: string, fileName?: string, filePath?: string): string {
  for (const name of [fileName, filePath]) {
    const m = name ? /\.([a-z0-9]{1,8})$/i.exec(name) : null;
    if (m) return `.${m[1]!.toLowerCase()}`;
  }
  const known: Record<string, string> = {
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'application/pdf': '.pdf',
  };
  return known[mime.split(';')[0]!.trim()] ?? '.bin';
}

/** The replied-to message: in a private chat it is the owner's or the bot's. */
function quoted(
  reply: NonNullable<TgMessage['reply_to_message']>,
  ownerId: number,
): { quotedId: string; quotedText?: string; quotedFrom: string } {
  const text = reply.text ?? reply.caption ?? reply.poll?.question;
  const from = reply.from;
  return {
    quotedId: `${TELEGRAM_PREFIX}${reply.message_id}`,
    ...(text ? { quotedText: text } : {}),
    quotedFrom: !from
      ? 'unknown'
      : from.is_bot
        ? 'bot'
        : from.id === ownerId
          ? 'owner'
          : displayName(from) || 'unknown',
  };
}

export function displayName(user: {
  first_name?: string;
  last_name?: string;
  username?: string;
}): string {
  return [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || '';
}
