import { Module } from '@nestjs/common';
import { ConditionalModule, ConfigModule } from '@nestjs/config';
import { ApiModule } from './api/api.module';
import appConfig from './config/app.config';
import redisConfig from './config/redis.config';
import { parseRoles } from './config/roles';
import rpcConfig from './config/rpc.config';
import { MetricsModule } from './metrics/metrics.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [`.env.${process.env.NODE_ENV ?? 'development'}`, '.env'],
      load: [appConfig, redisConfig, rpcConfig],
    }),
    MetricsModule,
    ConditionalModule.registerWhen(ApiModule, (env) =>
      parseRoles(env.ROLE).includes('api'),
    ),
  ],
})
export class AppModule {}
