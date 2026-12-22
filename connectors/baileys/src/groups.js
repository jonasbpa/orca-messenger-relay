// Group chats: which messages are worth downloading media for, and who wrote what.
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from './protocol.js';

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
 * the message, and the relay only passes its ID. They are kept in the connector's state folder too,
 * one line per message (IDs only, never what it says), so a restart does not forget them.
 */
export class Authors {
  constructor(max = 2000) {
    this.max = max;
    this.known = new Map();
    this.file = undefined;
    this.lines = 0;
  }

  /** Reads what an earlier run kept in `stateDir`, and keeps new ones there from now on. */
  open(stateDir) {
    this.file = join(stateDir, 'group-authors.jsonl');
    this.keep(() => {
      let text;
      try {
        text = readFileSync(this.file, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return;
        throw err;
      }
      for (const line of text.split('\n')) {
        try {
          const { chat, id, author, own } = JSON.parse(line);
          if (chat && id && author) this.add(chat, id, { jid: author, own: own === true });
        } catch {
          // The last line, empty or cut short by a crash.
        }
      }
      this.rewrite();
    });
  }

  remember(chat, id, author) {
    if (!id || id.length > 128 || !author.jid) return;
    const known = this.of(chat, id);
    if (known?.jid === author.jid && known.own === author.own) return;
    this.add(chat, id, author);
    if (!this.file) return;
    this.keep(() => {
      if (this.lines >= 2 * this.max) return this.rewrite();
      appendFileSync(this.file, lineOf(`${chat} ${id}`, author), { mode: 0o600 });
      this.lines += 1;
    });
  }

  /** Writes the file anew, without the lines that are out of date. */
  rewrite() {
    const text = [...this.known].map(([key, author]) => lineOf(key, author)).join('');
    writeFileSync(`${this.file}.tmp`, text, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.lines = this.known.size;
  }

  /** Drops everything: another account may be linked next. */
  forget() {
    this.known.clear();
    this.lines = 0;
    if (this.file) this.keep(() => rmSync(this.file, { force: true }));
  }

  /** The file is only a help for after a restart: when it fails, the memory still works. */
  keep(work) {
    try {
      work();
    } catch (err) {
      if (!this.warned) log('warn', `could not keep the authors of group messages for after a restart: ${err.message}`);
      this.warned = true;
    }
  }

  add(chat, id, author) {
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

function lineOf(key, { jid, own }) {
  const [chat, id] = key.split(' ');
  return `${JSON.stringify({ chat, id, author: jid, ...(own && { own }) })}\n`;
}
