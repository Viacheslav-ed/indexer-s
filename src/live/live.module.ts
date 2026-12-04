import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module';
import { RpcModule } from '../rpc/rpc.module';
import { LiveService } from './live.service';

@Module({
  imports: [RedisModule, RpcModule],
  providers: [LiveService],
})
export class LiveModule {}
