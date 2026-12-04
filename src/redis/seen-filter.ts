import { Inject, Injectable } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import rpcConfig from '../config/rpc.config';
import { chainKey } from './redis.keys';
import { RedisService } from './redis.service';

// A Redis Bloom filter of 20-byte addresses: about 1.2 bytes an address at
// 1 % errors instead of a key each. A new address is sometimes reported as
// held, never the other way round, so "held" may only skip extra work.
export class BloomFilter {
  constructor(
    private readonly redis: RedisService,
    private readonly key: string,
    // Sized for the local stand; Redis adds a larger layer when it fills up.
    private readonly capacity: number,
    private readonly errorRate: number,
  ) {}

  // Adds the addresses and tells, for each, whether it was new.
  async add(addresses: Buffer[]): Promise<boolean[]> {
    if (addresses.length === 0) {
      return [];
    }
    const reply = await this.redis.client.sendCommand<number[]>(
      this.insertCommand(addresses),
    );
    return reply.map((added) => added === 1);
  }

  // Tells, for each address, whether the filter holds it.
  async has(addresses: Buffer[]): Promise<boolean[]> {
    if (addresses.length === 0) {
      return [];
    }
    const reply = await this.redis.client.sendCommand<number[]>([
      'BF.MEXISTS',
      this.key,
      ...addresses,
    ]);
    return reply.map((found) => found === 1);
  }

  // The insert as a command, for a caller's MULTI. BF.INSERT creates the
  // filter on first use, so no process has to reserve it before the others.
  insertCommand(addresses: Buffer[]): Array<string | Buffer> {
    return [
      'BF.INSERT',
      this.key,
      'CAPACITY',
      String(this.capacity),
      'ERROR',
      String(this.errorRate),
      'ITEMS',
      ...addresses,
    ];
  }
}

// The addresses the indexer has met. "Seen" may skip a first balance
// snapshot, never the address record itself.
@Injectable()
export class SeenFilter extends BloomFilter {
  constructor(
    redis: RedisService,
    @Inject(rpcConfig.KEY) rpc: ConfigType<typeof rpcConfig>,
  ) {
    super(redis, chainKey(rpc.chainId, 'seen'), 10_000_000, 0.01);
  }
}
