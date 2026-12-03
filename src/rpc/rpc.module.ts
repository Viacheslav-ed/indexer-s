import { Module } from '@nestjs/common';
import { RpcService } from './rpc.service';
import { fetchTransport, RPC_TRANSPORT } from './rpc.transport';

@Module({
  providers: [{ provide: RPC_TRANSPORT, useValue: fetchTransport }, RpcService],
  exports: [RpcService],
})
export class RpcModule {}
