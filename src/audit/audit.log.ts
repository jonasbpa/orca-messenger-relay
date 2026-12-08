import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';

export interface AuditEntry {
  event: string;
  [key: string]: string | number | boolean | undefined;
}

/**
 * Append-only JSONL record of relay events (sends, dropped or refused messages, unknown
 * senders) in `<state dir>/audit.jsonl`. It never stores message text.
 */
@Injectable()
export class AuditLog {
  private readonly logger = new Logger(AuditLog.name);
  private readonly file: string;

  constructor(@Inject(RELAY_CONFIG) config: RelayConfig) {
    mkdirSync(config.stateDir, { recursive: true });
    this.file = join(config.stateDir, 'audit.jsonl');
  }

  write(entry: AuditEntry): void {
    try {
      appendFileSync(this.file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
    } catch {
      this.logger.warn('could not write the audit log');
    }
  }
}
