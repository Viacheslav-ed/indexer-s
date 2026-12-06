import { Module } from '@nestjs/common';
import { ConditionalModule } from '@nestjs/config';
import { ApiModule } from './api/api.module';
import { BackfillModule } from './backfill/backfill.module';
import { EnricherModule } from './enricher/enricher.module';
import { configModule } from './config/config.module';
import { hasRole } from './config/roles';
import { LiveModule } from './live/live.module';
import { MetricsModule } from './metrics/metrics.module';
import { WriterModule } from './writer/writer.module';

@Module({
  imports: [
    configModule,
    MetricsModule,
    ConditionalModule.registerWhen(ApiModule, (env) =>
      hasRole(env.ROLE, 'api'),
    ),
    ConditionalModule.registerWhen(LiveModule, (env) =>
      hasRole(env.ROLE, 'live'),
    ),
    ConditionalModule.registerWhen(BackfillModule, (env) =>
      hasRole(env.ROLE, 'backfill'),
    ),
    ConditionalModule.registerWhen(EnricherModule, (env) =>
      hasRole(env.ROLE, 'enricher'),
    ),
    ConditionalModule.registerWhen(WriterModule, (env) =>
      hasRole(env.ROLE, 'writer'),
    ),
  ],
})
export class AppModule {}
