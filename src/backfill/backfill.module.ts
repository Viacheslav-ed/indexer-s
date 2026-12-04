import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module';
import { RpcModule } from '../rpc/rpc.module';
import { BackfillService } from './backfill.service';

@Module({
  imports: [RedisModule, RpcModule],
  providers: [BackfillService],
})
export class BackfillModule {}
