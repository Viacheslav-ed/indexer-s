import { Inject, Injectable } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import appConfig from '../config/app.config';

@Injectable()
export class StatsService {
  private readonly startedAt = new Date(Date.now() - process.uptime() * 1000);

  constructor(
    @Inject(appConfig.KEY)
    private readonly app: ConfigType<typeof appConfig>,
  ) {}

  snapshot() {
    const memory = process.memoryUsage();

    return {
      roles: this.app.roles,
      startedAt: this.startedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      memory: {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
      },
    };
  }
}
