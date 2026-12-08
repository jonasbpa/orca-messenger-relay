import { timingSafeEqual } from 'node:crypto';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';

/** Constant-time check of an `Authorization: Bearer <token>` header. No token, no access. */
function bearerMatches(context: ExecutionContext, token: string | undefined): boolean {
  if (!token) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const req = context.switchToHttp().getRequest<{ headers: { authorization?: string } }>();
  const got = Buffer.from(req.headers.authorization ?? '');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Protects the endpoint the WhatsApp bridge delivers inbound messages to. */
@Injectable()
export class InternalTokenGuard implements CanActivate {
  constructor(@Inject(RELAY_CONFIG) private readonly config: RelayConfig) {}

  canActivate(context: ExecutionContext): boolean {
    return bearerMatches(context, this.config.bridgeToken);
  }
}

/** Protects the outbound API (`/internal/send`, `/internal/react`) used by the Orca bot. */
@Injectable()
export class RelayTokenGuard implements CanActivate {
  constructor(@Inject(RELAY_CONFIG) private readonly config: RelayConfig) {}

  canActivate(context: ExecutionContext): boolean {
    return bearerMatches(context, this.config.relay.token);
  }
}
