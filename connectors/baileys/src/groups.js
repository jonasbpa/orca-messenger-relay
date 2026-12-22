// Group chats: which messages are worth downloading media for, and who wrote what.

/** The owner's group settings. The relay applies them too; here they only avoid useless work. */
export class GroupSettings {
  constructor(settings = {}) {
    this.on = settings.groups === 'mentions' || settings.groups === 'all';
    this.everyMessage = settings.groups === 'all';
    this.anyone = settings.groupSenders === 'anyone';
    this.allowed = new Set(listOf(settings.allowedGroups));
  }

  /** Whether the relay can forward this message, so its media is worth fetching. */
  wants(msg, allowedSenders) {
    if (!msg.group) return true;
    if (!this.on || !this.allowed.has(msg.chat)) return false;
    return (this.anyone || allowedSenders.has(msg.sender)) && (this.everyMessage || msg.mentioned);
  }
}

/** A setting the owner may write as a list or as text with commas. */
export function listOf(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return list.map((v) => String(v).trim()).filter(Boolean);
}

/**
 * Who wrote the recent group messages. To reply or react in a group, WhatsApp wants the author of
 * the message, and the relay only passes its ID.
 */
export class Authors {
  constructor(max = 2000) {
    this.max = max;
    this.known = new Map();
  }

  remember(chat, id, author) {
    if (!id || !author.jid) return;
    const key = `${chat} ${id}`;
    this.known.delete(key);
    this.known.set(key, author);
    // A Map keeps insertion order: the first key is the oldest.
    if (this.known.size > this.max) this.known.delete(this.known.keys().next().value);
  }

  of(chat, id) {
    return this.known.get(`${chat} ${id}`);
  }
}
