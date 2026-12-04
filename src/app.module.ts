import { Module } from '@nestjs/common';
import { ConditionalModule, ConfigModule } from '@nestjs/config';
import { ApiModule } from './api/api.module';
import { BackfillModule } from './backfill/backfill.module';
import { EnricherModule } from './enricher/enricher.module';
import appConfig from './config/app.config';
import databaseConfig from './config/database.config';
import redisConfig from './config/redis.config';
import liveConfig from './config/live.config';
import { hasRole } from './config/roles';
import rpcConfig from './config/rpc.config';
import writerConfig from './config/writer.config';
import { LiveModule } from './live/live.module';
import { MetricsModule } from './metrics/metrics.module';
import { WriterModule } from './writer/writer.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [`.env.${process.env.NODE_ENV ?? 'development'}`, '.env'],
      load: [
        appConfig,
        databaseConfig,
        liveConfig,
        redisConfig,
        rpcConfig,
        writerConfig,
      ],
    }),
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
