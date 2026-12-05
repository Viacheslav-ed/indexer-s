import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { Counter, Gauge, Registry } from 'prom-client';
import { setTimeout as sleep } from 'node:timers/promises';
import liveConfig from '../config/live.config';
import rpcConfig from '../config/rpc.config';
import { StatsService } from '../metrics/stats.service';
import { RedisService } from '../redis/redis.service';
import { SeenFilter } from '../redis/seen-filter';
import { RpcService } from '../rpc/rpc.service';
import { extractActivity } from './extract';
import { fetchByHash, fetchByNumber, type FetchedBlock } from './fetch-block';
import { ChainDataError } from './chain-data';
import { HeadWatcher } from './head-watcher';
import { LiveStore } from './live-store';

// Blocks fetched at once while live catches up with the head.
export const FETCH_AHEAD = 8;
const RETRY_MS = 1000;
// After this, shutdown goes on; a block not committed is processed again on
// start.
const SHUTDOWN_WAIT_MS = 5000;

type Stage = 'head' | 'queue' | 'fetch' | 'reorg' | 'publish';

// Follows the head of the chain block by block, in order. Each block's
// address records go to the writes stream and its balance reads to the
// touched stream, in one MULTI with its hash and the checkpoint. One live
// process runs per chain: the commit of a second one fails on the moved
// checkpoint.
@Injectable()
export class LiveService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LiveService.name);
  private readonly stop = new AbortController();
  private readonly store: LiveStore;
  private readonly heads: HeadWatcher;
  private loop: Promise<void> | null = null;
  private stage: Stage = 'head';
  // The block of the step, for the failure log.
  private block: number | null = null;
  private waitingForQueue = false;
  private queueDepth = 0;
  private last: { number: number; hash: string; timestamp: number } | null =
    null;
  private readonly totals = {
    blocks: 0,
    transactions: 0,
    logs: 0,
    newAddresses: 0,
    reorgs: 0,
    droppedBlocks: 0,
    failures: 0,
  };

  private readonly blocksTotal: Counter;
  private readonly transactionsTotal: Counter;
  private readonly logsTotal: Counter;
  private readonly newAddressesTotal: Counter;
  private readonly reorgsTotal: Counter;
  private readonly droppedTotal: Counter;
  private readonly failuresTotal: Counter<'stage'>;

  constructor(
    @Inject(liveConfig.KEY)
    private readonly config: ConfigType<typeof liveConfig>,
    @Inject(rpcConfig.KEY) rpcSettings: ConfigType<typeof rpcConfig>,
    private readonly rpc: RpcService,
    redis: RedisService,
    private readonly seen: SeenFilter,
    registry: Registry,
    stats: StatsService,
  ) {
    this.store = new LiveStore(redis, seen, rpcSettings.chainId);
    this.heads = new HeadWatcher(rpc, rpcSettings.wsUrl, config.pollMs);

    const counter = (name: string, help: string) =>
      new Counter({ name, help, registers: [registry] });
    this.blocksTotal = counter('indexer_live_blocks_total', 'Blocks processed');
    this.transactionsTotal = counter(
      'indexer_live_transactions_total',
      'Transactions in processed blocks',
    );
    this.logsTotal = counter(
      'indexer_live_logs_total',
      'Logs in processed blocks',
    );
    this.newAddressesTotal = counter(
      'indexer_live_new_addresses_total',
      'Addresses the seen filter met for the first time',
    );
    this.reorgsTotal = counter(
      'indexer_live_reorgs_total',
      'Reorganisations handled',
    );
    this.droppedTotal = counter(
      'indexer_live_dropped_blocks_total',
      'Processed blocks a reorganisation dropped',
    );
    this.failuresTotal = new Counter({
      name: 'indexer_live_failures_total',
      help: 'Failed steps, retried',
      labelNames: ['stage'],
      registers: [registry],
    });
    const gauge = (name: string, help: string, read: () => number | null) =>
      new Gauge({
        name,
        help,
        registers: [registry],
        collect() {
          const value = read();
          if (value !== null) {
            this.set(value);
          }
        },
      });
    gauge(
      'indexer_live_head_block',
      'Newest block the chain has',
      () => this.heads.latest,
    );
    gauge('indexer_live_lag_blocks', 'Blocks between the head and live', () =>
      this.lagBlocks(),
    );
    gauge('indexer_live_lag_seconds', 'Age of the last processed block', () =>
      this.lagSeconds(),
    );
    gauge(
      'indexer_live_queue_depth',
      'Entries on the longer of the writes and touched streams',
      () => this.queueDepth,
    );
    stats.register('live', () => this.snapshot());
  }

  onApplicationBootstrap() {
    this.heads.start();
    this.loop = this.run();
  }

  async onModuleDestroy() {
    this.stop.abort();
    this.heads.stop();
    const finished = await Promise.race([
      this.loop?.then(() => true),
      sleep(SHUTDOWN_WAIT_MS, false, { ref: false }),
    ]);
    if (finished === false) {
      this.logger.warn(`Stopped without finishing the ${this.stage} step`);
    }
  }

  snapshot() {
    return {
      head: this.heads.latest,
      block: this.last,
      lagBlocks: this.lagBlocks(),
      lagSeconds: this.lagSeconds(),
      queueDepth: this.queueDepth,
      waitingForQueue: this.waitingForQueue,
      ...this.totals,
    };
  }

  private get stopped(): boolean {
    return this.stop.signal.aborted;
  }

  private lagBlocks(): number | null {
    const head = this.heads.latest;
    return head === null || this.last === null
      ? null
      : Math.max(0, head - this.last.number);
  }

  private lagSeconds(): number | null {
    return this.last === null
      ? null
      : Math.max(0, Math.round(Date.now() / 1000) - this.last.timestamp);
  }

  private async run() {
    while (!this.stopped) {
      try {
        await this.step();
      } catch (error) {
        if (this.stopped) {
          return;
        }
        this.fail(error);
        await sleep(RETRY_MS, undefined, { signal: this.stop.signal }).catch(
          () => undefined,
        );
      }
    }
  }

  private async step() {
    this.stage = 'head';
    this.block = null;
    const checkpoint = await this.store.checkpoint();
    const head = await this.heads.above(checkpoint, this.stop.signal);

    this.stage = 'queue';
    await this.waitForRoom();

    this.stage = 'fetch';
    const first = checkpoint === null ? head : checkpoint + 1;
    this.block = first;
    const count = Math.min(FETCH_AHEAD, head - first + 1);
    const fetched = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        fetchByNumber(this.rpc, first + i),
      ),
    );

    let below = checkpoint;
    for (const item of fetched) {
      if (this.stopped) {
        return;
      }
      this.stage = 'publish';
      this.block = item.block.number;
      const parent = await this.store.hashOf(item.block.number - 1);
      if (parent !== null && parent !== item.block.parentHash) {
        // The rest of the fetched blocks may sit on the dropped branch.
        await this.reorganise(item);
        return;
      }
      await this.publish(item, below);
      below = item.block.number;
    }
  }

  // The checkpoint is the block below `item`, and `item` does not follow it.
  // Walks back from `item` by parent hash to the stored block it descends
  // from, drops the stored blocks above that one, and publishes the new
  // branch.
  private async reorganise(item: FetchedBlock) {
    this.stage = 'reorg';
    const checkpoint = item.block.number - 1;
    const branch = [item];
    let hash = item.block.parentHash;
    let number = checkpoint;
    let deep = false;
    for (;;) {
      const stored = await this.store.hashOf(number);
      if (stored === hash) {
        break;
      }
      if (stored === null) {
        // No stored block left to compare: the undo stops here.
        deep = true;
        break;
      }
      const parent = await fetchByHash(this.rpc, hash);
      if (parent.block.number !== number) {
        throw new ChainDataError(
          `block ${hash} has number ${parent.block.number}, not ${number}`,
        );
      }
      branch.unshift(parent);
      hash = parent.block.parentHash;
      number -= 1;
    }
    if (this.stopped) {
      return;
    }

    const dropped = await this.store.rollback(
      number,
      checkpoint,
      item.block.number,
    );
    this.totals.reorgs += 1;
    this.totals.droppedBlocks += dropped;
    this.reorgsTotal.inc();
    this.droppedTotal.inc(dropped);
    this.logger.warn(
      deep
        ? `Reorganisation deeper than the stored blocks at block ${item.block.number}: dropped ${dropped} blocks; blocks up to ${number} are not undone`
        : `Reorganisation at block ${item.block.number}: dropped ${dropped} blocks above ${number}`,
    );

    // The branch was fetched by parent hash, so each block follows the one
    // before it.
    let below = number;
    for (const block of branch) {
      if (this.stopped) {
        return;
      }
      this.stage = 'publish';
      this.block = block.block.number;
      await this.publish(block, below);
      below = block.block.number;
    }
  }

  // `below` is the checkpoint the block goes on top of.
  private async publish(
    { block, receipts }: FetchedBlock,
    below: number | null,
  ) {
    const activity = extractActivity(block, receipts);
    const addresses = [...activity.addresses.keys()];
    // Only read here: the commit marks them, so a failed commit leaves them
    // new for the retry.
    const known = await this.seen.has(
      addresses.map((address) => Buffer.from(address.slice(2), 'hex')),
    );
    const newAddresses = addresses.filter((_, i) => !known[i]);
    await this.store.commit(activity, newAddresses, below);

    this.last = {
      number: block.number,
      hash: block.hash,
      timestamp: block.timestamp,
    };
    this.totals.blocks += 1;
    this.totals.transactions += activity.transactions;
    this.totals.logs += activity.logs;
    this.totals.newAddresses += newAddresses.length;
    this.blocksTotal.inc();
    this.transactionsTotal.inc(activity.transactions);
    this.logsTotal.inc(activity.logs);
    this.newAddressesTotal.inc(newAddresses.length);
  }

  private async waitForRoom() {
    for (;;) {
      this.queueDepth = await this.store.queueDepth();
      if (this.queueDepth < this.config.maxQueueEntries) {
        if (this.waitingForQueue) {
          this.logger.log('The output streams have room again');
        }
        this.waitingForQueue = false;
        return;
      }
      if (!this.waitingForQueue) {
        this.logger.warn(
          `Waiting: an output stream holds ${this.queueDepth} entries, the limit is ${this.config.maxQueueEntries}`,
        );
      }
      this.waitingForQueue = true;
      await sleep(this.config.pollMs, undefined, { signal: this.stop.signal });
    }
  }

  private fail(error: unknown) {
    this.totals.failures += 1;
    this.failuresTotal.inc({ stage: this.stage });
    const message = error instanceof Error ? error.message : String(error);
    const at = this.block === null ? '' : ` at block ${this.block}`;
    this.logger.error(`Live ${this.stage} failed${at}: ${message}`);
  }
}
