import { Module } from '@nestjs/common';
import { RedisService } from './redis.service';
import { SeenFilter } from './seen-filter';

@Module({
  providers: [RedisService, SeenFilter],
  exports: [RedisService, SeenFilter],
})
export class RedisModule {}
