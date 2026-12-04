import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module';
import { RpcModule } from '../rpc/rpc.module';
import { EnricherService } from './enricher.service';

@Module({
  imports: [RedisModule, RpcModule],
  providers: [EnricherService],
})
export class EnricherModule {}
