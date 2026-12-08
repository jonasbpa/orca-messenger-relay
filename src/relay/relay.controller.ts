import {
  BadGatewayException,
  Inject,
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuditLog } from '../audit/audit.log.js';
import { RelayTokenGuard } from '../common/token.guard.js';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';
import { historyQuerySchema, parseBefore, toEntry, type HistoryEntry } from '../history/history.js';
import { HistoryStore } from '../history/history.store.js';
import { reactRequestSchema, sendRequestSchemaFor, typingRequestSchema } from './relay.js';
import { RelayRequestError, RelaySender } from './sender.service.js';

/** Outbound API for the Orca bot (send, react, typing, history): loopback only, bearer `RELAY_API_TOKEN`. */
@Controller('internal')
@UseGuards(RelayTokenGuard)
export class RelayController {
  private readonly logger = new Logger(RelayController.name);
  private readonly sendRequestSchema: ReturnType<typeof sendRequestSchemaFor>;

  constructor(
    @Inject(RELAY_CONFIG) config: RelayConfig,
    private readonly sender: RelaySender,
    private readonly audit: AuditLog,
    private readonly history: HistoryStore,
  ) {
    this.sendRequestSchema = sendRequestSchemaFor(config.telegram.allLabel);
  }

  @Post('send')
  @HttpCode(200)
  async send(
    @Body() body: unknown,
  ): Promise<{ ok: true; messageId?: string; messageIds: string[] }> {
    const parsed = this.sendRequestSchema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException({ ok: false, error: parsed.error.issues[0]?.message });
    const ids = await this.run(() => this.sender.send(parsed.data));
    this.audit.write({
      event: 'relay-send',
      channel: parsed.data.channel,
      files: parsed.data.files?.length ?? 0,
    });
    return { ok: true, ...(ids[0] ? { messageId: ids[0] } : {}), messageIds: ids };
  }

  @Post('react')
  @HttpCode(200)
  async react(@Body() body: unknown): Promise<{ ok: true }> {
    const parsed = reactRequestSchema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException({ ok: false, error: parsed.error.issues[0]?.message });
    await this.run(() => this.sender.react(parsed.data));
    return { ok: true };
  }

  @Post('typing')
  @HttpCode(200)
  async typing(@Body() body: unknown): Promise<{ ok: true }> {
    const parsed = typingRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ ok: false, error: parsed.error.issues[0]?.message });
    }
    await this.run(() => this.sender.typing(parsed.data));
    return { ok: true };
  }

  /** The latest messages of a chat (oldest first), inbound and sent, from the relay's store. */
  @Get('history')
  list(@Query() query: unknown): { ok: true; messages: HistoryEntry[] } {
    const parsed = historyQuerySchema.safeParse(query);
    if (!parsed.success)
      throw new BadRequestException({ ok: false, error: parsed.error.issues[0]?.message });
    const { channel, chatId, limit, before } = parsed.data;
    const records = this.history.list(
      channel,
      chatId,
      limit,
      before ? parseBefore(before) : undefined,
    );
    return { ok: true, messages: records.map(toEntry) };
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof RelayRequestError)
        throw new BadRequestException({ ok: false, error: err.message });
      this.logger.warn(`send failed: ${(err as Error).message}`);
      throw new BadGatewayException({ ok: false, error: 'send failed' });
    }
  }
}
