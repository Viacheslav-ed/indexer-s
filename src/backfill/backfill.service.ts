import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Counter, Gauge, Registry } from 'prom-client';
import liveConfig from '../config/live.config';
import rpcConfig from '../config/rpc.config';
import { StatsService } from '../metrics/stats.service';
import { RedisService } from '../redis/redis.service';
import { SeenFilter } from '../redis/seen-filter';
import { RpcService } from '../rpc/rpc.service';
import { WINDOW } from '../live/live-store';
import {
  BackfillStore,
  RANGE_BLOCKS,
  rangeOutput,
  type TakenRange,
} from './backfill-store';
import { scanRange } from './scan';

const RETRY_MS = 1000;
const SHUTDOWN_WAIT_MS = 5000;

type Stage = 'publish' | 'queue' | 'take' | 'scan' | 'commit';

// Finds the addresses of the blocks below live's first one, a range of
// RANGE_BLOCKS at a time, the newest range first. Any number of backfill
// processes share the ranges through a consumer group; a range left pending
// by a worker that died or failed it is taken over after CLAIM_IDLE_MS.
@Injectable()
export class BackfillService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(BackfillService.name);
  private readonly stop = new AbortController();
  private readonly store: BackfillStore;
  private loop: Promise<void> | null = null;
  private stage: Stage = 'publish';
  // The range of the step, for the failure log.
  private range: TakenRange | null = null;
  private waiting: 'live' | 'queue' | null = null;
  private finished = false;
  private end: number | null = null;
  private remaining: number | null = null;
  // The first reading of the remaining blocks, for the rate across every
  // backfill process.
  private start: { at: number; remaining: number } | null = null;
  private readonly totals = {
    ranges: 0,
    blocks: 0,
    transactions: 0,
    logs: 0,
    addresses: 0,
    newAddresses: 0,
    droppedRanges: 0,
    failures: 0,
  };

  private readonly rangesTotal: Counter;
  private readonly blocksTotal: Counter;
  private readonly addressesTotal: Counter;
  private readonly newAddressesTotal: Counter;
  private readonly failuresTotal: Counter<'stage'>;

  constructor(
    @Inject(liveConfig.KEY)
    private readonly live: ConfigType<typeof liveConfig>,
    @Inject(rpcConfig.KEY) rpcSettings: ConfigType<typeof rpcConfig>,
    private readonly rpc: RpcService,
    redis: RedisService,
    seen: SeenFilter,
    registry: Registry,
    stats: StatsService,
  ) {
    this.store = new BackfillStore(
      redis,
      seen,
      rpcSettings.chainId,
      // One name across restarts: a restarted worker takes its own pending
      // range back at once. Two workers on one host share the name, and on
      // start both take its pending ranges, which only repeats work.
      hostname(),
    );

    const counter = (name: string, help: string) =>
      new Counter({ name, help, registers: [registry] });
    this.rangesTotal = counter(
      'indexer_backfill_ranges_total',
      'Ranges of blocks done by this process',
    );
    this.blocksTotal = counter(
      'indexer_backfill_blocks_total',
      'Blocks scanned by this process',
    );
    this.addressesTotal = counter(
      'indexer_backfill_addresses_total',
      'Addresses found, once per range they are active in',
    );
    this.newAddressesTotal = counter(
      'indexer_backfill_new_addresses_total',
      'Addresses the seen filter met for the first time',
    );
    this.failuresTotal = new Counter({
      name: 'indexer_backfill_failures_total',
      help: 'Failed steps; a failed range is taken over after it idles',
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
      'indexer_backfill_remaining_blocks',
      'Blocks of ranges not yet done, by every backfill process',
      () => this.remaining,
    );
    gauge(
      'indexer_backfill_progress_ratio',
      'Share of the blocks below live that the backfill has done',
      () => this.progress(),
    );
    gauge(
      'indexer_backfill_blocks_per_second',
      'Blocks done by every backfill process, per second since this one started',
      () => this.rate(),
    );
    gauge('indexer_backfill_eta_seconds', 'Seconds left at that rate', () =>
      this.eta(),
    );
    stats.register('backfill', () => this.snapshot());
  }

  async onApplicationBootstrap() {
    await this.store.createGroup();
    this.loop = this.run();
  }

  async onModuleDestroy() {
    this.stop.abort();
    const finished = await Promise.race([
      this.loop?.then(() => true),
      sleep(SHUTDOWN_WAIT_MS, false, { ref: false }),
    ]);
    if (finished === false) {
      this.logger.warn(
        `Stopped without finishing the ${this.stage} step; its range stays pending`,
      );
    }
  }

  snapshot() {
    const rate = this.rate();
    const progress = this.progress();
    return {
      end: this.end,
      remainingBlocks: this.remaining,
      percent: progress === null ? null : Math.floor(progress * 10_000) / 100,
      blocksPerSecond: rate,
      etaSeconds: this.eta(),
      waiting: this.waiting,
      finished: this.finished,
      ...this.totals,
    };
  }

  private get stopped(): boolean {
    return this.stop.signal.aborted;
  }

  // A range counts as left until its commit, so the share is short by the
  // ranges in flight and the failed ranges waiting to be taken over.
  private progress(): number | null {
    if (this.end === null || this.remaining === null) {
      return null;
    }
    return this.end === 0 ? 1 : 1 - this.remaining / this.end;
  }

  private eta(): number | null {
    const rate = this.rate();
    return rate === null || this.remaining === null
      ? null
      : Math.round(this.remaining / rate);
  }

  private rate(): number | null {
    if (this.start === null || this.remaining === null) {
      return null;
    }
    const seconds = (Date.now() - this.start.at) / 1000;
    const done = this.start.remaining - this.remaining;
    return seconds > 0 && done > 0 ? done / seconds : null;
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
        // A Redis restarted without its data loses the group.
        if (error instanceof Error && error.message.includes('NOGROUP')) {
          await this.store.createGroup().catch((cause: unknown) => {
            this.logger.warn(
              `Could not create the group again: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
          });
        }
        await this.pause(RETRY_MS);
      }
    }
  }

  private async pause(ms: number) {
    await sleep(ms, undefined, { signal: this.stop.signal }).catch(
      () => undefined,
    );
  }

  private async step() {
    this.stage = 'publish';
    this.range = null;
    this.end = await this.store.publish(this.rpc.knownHead());
    if (this.end === null) {
      this.wait(
        'live',
        `Waiting for live's first block to be ${WINDOW} blocks below the head`,
      );
      await this.pause(this.live.pollMs);
      return;
    }
    await this.readRemaining();

    this.stage = 'queue';
    if (!(await this.hasRoom({ writes: 1, touched: 1 }))) {
      await this.pause(this.live.pollMs);
      return;
    }

    this.stage = 'take';
    const taken = await this.store.take();
    if (taken === null) {
      if (this.remaining === 0 && !this.finished) {
        this.logger.log(`Backfill finished: every block below ${this.end}`);
      }
      this.finished = this.remaining === 0;
      await this.pause(this.live.pollMs);
      return;
    }
    this.range = taken;
    if (taken.range === null) {
      this.totals.droppedRanges += 1;
      this.logger.warn(`Dropped the malformed range entry ${taken.id}`);
      await this.store.drop(taken.id);
      return;
    }

    this.stage = 'scan';
    const scanned = await scanRange(this.rpc, taken.range, this.stop.signal);
    const addresses = [...scanned.addresses.keys()];
    // Only read here: the commit marks them, so a failed commit leaves them
    // new for the retry.
    const known = await this.store.known(
      addresses.map((address) => Buffer.from(address.slice(2), 'hex')),
    );
    const knownSet = new Set(addresses.filter((_, i) => known[i]));
    const output = rangeOutput(scanned, (address) => knownSet.has(address));

    this.stage = 'queue';
    const adding = {
      writes: output.writes.length,
      touched: output.touched.length,
    };
    while (!(await this.hasRoom(adding))) {
      await this.pause(this.live.pollMs);
      if (this.stopped) {
        return;
      }
    }

    this.stage = 'commit';
    await this.store.commit(taken.id, output);

    this.totals.ranges += 1;
    this.totals.blocks += scanned.blocks;
    this.totals.transactions += scanned.transactions;
    this.totals.logs += scanned.logs;
    this.totals.addresses += addresses.length;
    this.totals.newAddresses += output.newAddresses.length;
    this.rangesTotal.inc();
    this.blocksTotal.inc(scanned.blocks);
    this.addressesTotal.inc(addresses.length);
    this.newAddressesTotal.inc(output.newAddresses.length);
  }

  private async readRemaining() {
    if (this.end === null) {
      return;
    }
    const left = await this.store.rangesLeft();
    this.remaining = Math.min(this.end, left * RANGE_BLOCKS);
    this.start ??= { at: Date.now(), remaining: this.remaining };
  }

  // Live waits once a stream holds LIVE_MAX_QUEUE_ENTRIES entries. The
  // backfill fills the writes stream they share up to half that, so live
  // keeps the other half, and its own touched stream up to the full count.
  // A range larger than its share goes onto an empty stream, so it never
  // waits for ever.
  private async hasRoom(adding: {
    writes: number;
    touched: number;
  }): Promise<boolean> {
    const limit = this.live.maxQueueEntries;
    const depth = await this.store.queueDepth();
    const fits = (held: number, added: number, max: number) =>
      held === 0 || held + added <= max;
    if (
      fits(depth.writes, adding.writes, Math.floor(limit / 2)) &&
      fits(depth.touched, adding.touched, limit)
    ) {
      this.wait(null, 'The streams have room again');
      return true;
    }
    this.wait(
      'queue',
      `Waiting: the writes stream holds ${depth.writes} entries and the backfill touched stream ${depth.touched}`,
    );
    return false;
  }

  // Logs only when the reason to wait changes.
  private wait(reason: 'live' | 'queue' | null, message: string) {
    if (this.waiting === reason) {
      return;
    }
    if (reason === null) {
      if (this.waiting === 'queue') {
        this.logger.log(message);
      }
    } else {
      this.logger.warn(message);
    }
    this.waiting = reason;
  }

  private fail(error: unknown) {
    this.totals.failures += 1;
    this.failuresTotal.inc({ stage: this.stage });
    const message = error instanceof Error ? error.message : String(error);
    const range = this.range?.range;
    const at = range ? ` at blocks ${range.from}..${range.to}` : '';
    this.logger.error(`Backfill ${this.stage} failed${at}: ${message}`);
  }
}
