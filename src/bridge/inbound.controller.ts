import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Inject,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { InternalTokenGuard } from '../common/token.guard.js';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';
import { RelayForwarder } from '../relay/forwarder.service.js';
import { inboundMessageSchema } from './bridge.schemas.js';

@Controller('internal/wa')
@UseGuards(InternalTokenGuard)
export class InboundController {
  constructor(
    @Inject(RELAY_CONFIG) private readonly config: RelayConfig,
    private readonly relay: RelayForwarder,
  ) {}

  @Post('inbound')
  @HttpCode(202)
  inbound(@Body() body: unknown): { accepted: true } {
    if (!this.config.whatsappEnabled) {
      throw new ServiceUnavailableException('whatsapp is disabled on this relay');
    }
    const parsed = inboundMessageSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('invalid message');
    // The bridge already filters senders; check again so a bridge bug cannot open the relay up.
    if (!this.config.allowedNumbers.includes(parsed.data.sender)) {
      throw new ForbiddenException();
    }
    this.relay.accept(parsed.data);
    return { accepted: true };
  }
}
