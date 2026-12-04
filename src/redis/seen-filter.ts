import { Inject, Injectable } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import rpcConfig from '../config/rpc.config';
import { chainKey } from './redis.keys';
import { RedisService } from './redis.service';

// Sized for the local stand; Redis adds a larger layer when it fills up.
const INITIAL_CAPACITY = 10_000_000;
const ERROR_RATE = 0.01;

// The addresses the indexer has met, as a Bloom filter: about 1.2 bytes an
// address instead of a key each. A new address is sometimes reported as seen,
// never the other way round, so "seen" may only skip extra work such as a
// first balance snapshot, never the address record itself.
@Injectable()
export class SeenFilter {
  private readonly key: string;

  constructor(
    private readonly redis: RedisService,
    @Inject(rpcConfig.KEY) rpc: ConfigType<typeof rpcConfig>,
  ) {
    this.key = chainKey(rpc.chainId, 'seen');
  }

  // Adds the 20-byte addresses and tells, for each, whether it was new.
  async add(addresses: Buffer[]): Promise<boolean[]> {
    if (addresses.length === 0) {
      return [];
    }
    const reply = await this.redis.client.sendCommand<number[]>(
      this.insertCommand(addresses),
    );
    return reply.map((added) => added === 1);
  }

  // Tells, for each 20-byte address, whether the filter holds it.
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
      String(INITIAL_CAPACITY),
      'ERROR',
      String(ERROR_RATE),
      'ITEMS',
      ...addresses,
    ];
  }
}
