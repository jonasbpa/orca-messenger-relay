import 'reflect-metadata';
import type { Server } from 'node:http';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { RELAY_CONFIG, type RelayConfig } from './config/env.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bodyParser: true });
  app.enableShutdownHooks();
  const config = app.get<RelayConfig>(RELAY_CONFIG);

  await app.listen(config.port, config.host);
  // Uploading a large file to WhatsApp or Telegram can outlast the default request timeout.
  (app.getHttpServer() as Server).requestTimeout = 0;

  new Logger('Relay').log(
    `relay listening on http://${config.host}:${config.port} (webhook: ${config.relay.webhookUrl ? 'set' : 'NOT SET'}, whatsapp: ${config.whatsappEnabled ? 'on' : 'off'})`,
  );
}

void bootstrap();
