import { Module } from '@nestjs/common';
import { AppController } from '../app.controller';
import { AppService } from '../app.service';
import { RpcController } from '../rpc/rpc.controller';
import { RpcModule } from '../rpc/rpc.module';

@Module({
  imports: [RpcModule],
  controllers: [AppController, RpcController],
  providers: [AppService],
})
export class ApiModule {}
