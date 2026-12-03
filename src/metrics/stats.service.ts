import { Inject, Injectable } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import appConfig from '../config/app.config';

type StatsSection = () => unknown;

@Injectable()
export class StatsService {
  private readonly startedAt = new Date(Date.now() - process.uptime() * 1000);
  private readonly sections = new Map<string, StatsSection>();

  constructor(
    @Inject(appConfig.KEY)
    private readonly app: ConfigType<typeof appConfig>,
  ) {}

  // A module adds its own part of /stats under a name of its own.
  register(name: string, section: StatsSection): void {
    this.sections.set(name, section);
  }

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
      ...Object.fromEntries(
        [...this.sections].map(([name, section]) => [name, section()]),
      ),
    };
  }
}
