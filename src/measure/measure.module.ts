import { Module } from '@nestjs/common';
import { configModule } from '../config/config.module';
import { DatabaseModule } from '../database/database.module';
import { MetricsModule } from '../metrics/metrics.module';
import { RpcModule } from '../rpc/rpc.module';

@Module({
  imports: [configModule, MetricsModule, RpcModule, DatabaseModule],
})
export class MeasureModule {}
