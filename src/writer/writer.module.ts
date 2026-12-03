import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { RedisModule } from '../redis/redis.module';
import { WriterService } from './writer.service';

@Module({
  imports: [DatabaseModule, RedisModule],
  providers: [WriterService],
})
export class WriterModule {}
