import { Global, Module } from '@nestjs/common';
import { collectDefaultMetrics, Registry } from 'prom-client';
import { MetricsController } from './metrics.controller';
import { StatsController } from './stats.controller';
import { StatsService } from './stats.service';

@Global()
@Module({
  controllers: [MetricsController, StatsController],
  providers: [
    {
      provide: Registry,
      useFactory: () => {
        const registry = new Registry();
        collectDefaultMetrics({ register: registry, prefix: 'indexer_' });
        return registry;
      },
    },
    StatsService,
  ],
  exports: [Registry, StatsService],
})
export class MetricsModule {}
