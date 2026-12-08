import { Module } from '@nestjs/common';
import { AuditLog } from './audit/audit.log.js';
import { BridgeClient } from './bridge/bridge.client.js';
import { InboundController } from './bridge/inbound.controller.js';
import { type Channel, CHANNELS } from './channels/channel.js';
import { InternalTokenGuard, RelayTokenGuard } from './common/token.guard.js';
import { RelayConfigModule } from './config/config.module.js';
import { Database } from './db/database.js';
import { HistoryStore } from './history/history.store.js';
import { Transcriber } from './media/transcriber.service.js';
import { RelayController } from './relay/relay.controller.js';
import { RelayBuffer } from './relay/buffer.store.js';
import { RelayForwarder } from './relay/forwarder.service.js';
import { RelaySender } from './relay/sender.service.js';
import { TelegramApi } from './telegram/telegram.api.js';
import { TelegramChannel } from './telegram/telegram.channel.js';
import { TelegramAnswers } from './telegram/answers.service.js';
import { PendingUpdates } from './telegram/pending.store.js';
import { QuestionStore } from './telegram/questions.store.js';
import { TelegramPoller } from './telegram/telegram.poller.js';

@Module({
  imports: [RelayConfigModule],
  controllers: [InboundController, RelayController],
  providers: [
    InternalTokenGuard,
    RelayTokenGuard,
    AuditLog,
    BridgeClient,
    TelegramApi,
    TelegramChannel,
    TelegramPoller,
    PendingUpdates,
    QuestionStore,
    TelegramAnswers,
    {
      provide: CHANNELS,
      // Telegram owns `tg:` chats; WhatsApp takes the rest.
      useFactory: (telegram: TelegramChannel, whatsapp: BridgeClient): Channel[] => [
        telegram,
        whatsapp,
      ],
      inject: [TelegramChannel, BridgeClient],
    },
    Database,
    HistoryStore,
    Transcriber,
    RelayBuffer,
    RelayForwarder,
    RelaySender,
  ],
})
export class AppModule {}
