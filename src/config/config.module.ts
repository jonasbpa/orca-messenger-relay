import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { loadConfig, RELAY_CONFIG } from './env.js';

@Global()
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
  providers: [{ provide: RELAY_CONFIG, useFactory: () => loadConfig(process.env) }],
  exports: [RELAY_CONFIG],
})
export class RelayConfigModule {}
