import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { createClient } from 'redis';
import redisConfig from '../config/redis.config';

export type RedisClient = ReturnType<typeof createClient>;

const RECONNECT_MAX_MS = 500;

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private connection: RedisClient | null = null;

  constructor(
    @Inject(redisConfig.KEY)
    private readonly config: ConfigType<typeof redisConfig>,
  ) {}

  get client(): RedisClient {
    if (!this.connection) {
      throw new Error('The Redis client is closed');
    }
    return this.connection;
  }

  async onModuleInit() {
    this.connection = await this.openConnection();
  }

  // A connection of the caller's own, for commands that block it; the caller
  // closes it.
  async openConnection(): Promise<RedisClient> {
    let started = false;
    const client = createClient({
      url: this.config.url,
      // While the connection is down a command fails at once instead of
      // waiting in a queue, so a caller's retry and shutdown stay bounded.
      disableOfflineQueue: true,
      socket: {
        // A server that is down at the first connect fails it; a connection
        // lost later is retried.
        reconnectStrategy: (retries, cause) =>
          started ? Math.min(retries * 50, RECONNECT_MAX_MS) : cause,
      },
    });
    client.on('error', (error: unknown) => {
      this.logger.error(
        `Redis: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    });

    await client.connect();
    started = true;
    return client;
  }

  async onModuleDestroy() {
    const client = this.connection;
    this.connection = null;

    // Not QUIT: it waits with no time limit for a reply that a silent or
    // reconnecting server never sends, and after it the socket cannot be
    // dropped any more, so shutdown would hang.
    if (client?.isOpen) {
      await client.disconnect();
    }
  }
}
