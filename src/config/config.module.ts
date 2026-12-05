import { ConfigModule } from '@nestjs/config';
import appConfig from './app.config';
import databaseConfig from './database.config';
import liveConfig from './live.config';
import redisConfig from './redis.config';
import rpcConfig from './rpc.config';
import writerConfig from './writer.config';

export const configModule = ConfigModule.forRoot({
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
});
