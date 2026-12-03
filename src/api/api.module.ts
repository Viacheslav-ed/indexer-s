import { Module } from '@nestjs/common';
import { AppController } from '../app.controller';
import { AppService } from '../app.service';
import { RedisController } from '../redis/redis.controller';
import { RedisModule } from '../redis/redis.module';
import { RpcController } from '../rpc/rpc.controller';
import { RpcModule } from '../rpc/rpc.module';

@Module({
  imports: [RpcModule, RedisModule],
  controllers: [AppController, RpcController, RedisController],
  providers: [AppService],
})
export class ApiModule {}
