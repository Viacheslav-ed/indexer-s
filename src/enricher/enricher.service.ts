import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { Counter, Gauge, Histogram, Registry } from 'prom-client';
import { setTimeout as sleep } from 'node:timers/promises';
import { BACKFILL_TOUCHED_STREAM } from '../backfill/backfill-store';
import rpcConfig from '../config/rpc.config';
import { LISTED_TOKENS } from '../config/tokens';
import { type TouchedRecord, TOUCHED_STREAM } from '../live/live-store';
import { StatsService } from '../metrics/stats.service';
import { chainKey } from '../redis/redis.keys';
import { type RedisClient, RedisService } from '../redis/redis.service';
import { BloomFilter } from '../redis/seen-filter';
import { RpcService } from '../rpc/rpc.service';
import { RECORDS_FIELD, WRITES_STREAM } from '../writer/writer.service';
import { enrich, type Enriched, parseTouched, type ReadKind } from './enrich';

const GROUP = 'enricher';
// One name across restarts: a restarted enricher finds the entries it read
// but never acknowledged in its own pending list.
const CONSUMER = 'enricher';
// Entries are blocks: one read takes this many, and their reads of one block
// go in the same Multicall.
const READ_COUNT = 16;
const READ_BLOCK_MS = 1000;
const RETRY_MS = 1000;
const SHUTDOWN_WAIT_MS = 5000;
// Tokens are far fewer than addresses, and a false "known" leaves a token
// without metadata, so this filter is kept to 0.1 % errors.
const TOKEN_FILTER_CAPACITY = 1_000_000;
const TOKEN_FILTER_ERROR = 0.001;

type Stage = 'read' | 'enrich' | 'commit';

interface Source {
  name: 'live' | 'backfill';
  key: string;
  // The id after which this consumer's pending entries are read, or '>' once
  // they are all read and only new entries are.
  cursor: string;
  depth: number;
}

// Reads the balances and kinds that live and the backfill ask for on their
// touched streams and puts them on the writes stream. The backfill's entries
// are read only while live has none, so they never hold up the head. The records of a read, the tokens it met
// and the acknowledgement of its entries go in one MULTI, so a crash leaves
// the entries pending and they are read again: every read is a state at a
// block, so reading it twice changes nothing.
@Injectable()
export class EnricherService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(EnricherService.name);
  private readonly stop = new AbortController();
  // Live's stream first: it is read before the backfill's every step.
  private readonly sources: [Source, Source];
  private readonly writesKey: string;
  private readonly tokens: BloomFilter;
  private readonly listed: readonly string[];
  private loop: Promise<void> | null = null;
  private reader: RedisClient | null = null;
  private stage: Stage = 'read';
  // The entries of the step, for the failure log.
  private entries: string | null = null;
  private lastBlock: number | null = null;
  private readonly totals = {
    entries: 0,
    records: 0,
    addresses: 0,
    snapshots: 0,
    tokens: 0,
    failedReads: 0,
    invalidRecords: 0,
    failures: 0,
  };

  private readonly recordsTotal: Counter;
  private readonly addressesTotal: Counter;
  private readonly snapshotsTotal: Counter;
  private readonly tokensTotal: Counter;
  private readonly failedReadsTotal: Counter<'call'>;
  private readonly invalidTotal: Counter;
  private readonly failuresTotal: Counter<'stage'>;
  private readonly multicallCalls: Histogram;

  constructor(
    @Inject(rpcConfig.KEY) rpcSettings: ConfigType<typeof rpcConfig>,
    private readonly rpc: RpcService,
    private readonly redis: RedisService,
    registry: Registry,
    stats: StatsService,
  ) {
    const chainId = rpcSettings.chainId;
    const source = (name: Source['name'], stream: string): Source => ({
      name,
      key: chainKey(chainId, stream),
      cursor: '0',
      depth: 0,
    });
    this.sources = [
      source('live', TOUCHED_STREAM),
      source('backfill', BACKFILL_TOUCHED_STREAM),
    ];
    this.writesKey = chainKey(chainId, WRITES_STREAM);
    this.tokens = new BloomFilter(
      redis,
      chainKey(chainId, 'seen:tokens'),
      TOKEN_FILTER_CAPACITY,
      TOKEN_FILTER_ERROR,
    );
    this.listed = LISTED_TOKENS[chainId] ?? [];

    const counter = (name: string, help: string) =>
      new Counter({ name, help, registers: [registry] });
    this.recordsTotal = counter(
      'indexer_enricher_records_total',
      'Touched records handled',
    );
    this.addressesTotal = counter(
      'indexer_enricher_addresses_total',
      'Addresses whose balances were read; an address read at two blocks counts twice',
    );
    this.snapshotsTotal = counter(
      'indexer_enricher_snapshots_total',
      'New addresses given a kind and a first balance snapshot',
    );
    this.tokensTotal = counter(
      'indexer_enricher_tokens_total',
      'Tokens whose decimals and symbol were read',
    );
    this.invalidTotal = counter(
      'indexer_enricher_invalid_records_total',
      'Malformed touched records dropped',
    );
    this.failedReadsTotal = new Counter({
      name: 'indexer_enricher_failed_reads_total',
      help: 'Reads a token or the node refused or answered with garbage, by call',
      labelNames: ['call'],
      registers: [registry],
    });
    this.failuresTotal = new Counter({
      name: 'indexer_enricher_failures_total',
      help: 'Failed steps, retried',
      labelNames: ['stage'],
      registers: [registry],
    });
    this.multicallCalls = new Histogram({
      name: 'indexer_enricher_multicall_calls',
      help: 'Sub-calls in one Multicall3 eth_call',
      buckets: [1, 10, 50, 100, 200, 300],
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
    const sources = this.sources;
    new Gauge({
      name: 'indexer_enricher_queue_depth',
      help: 'Entries on a touched stream not yet handled',
      labelNames: ['stream'],
      registers: [registry],
      collect() {
        for (const { name, depth } of sources) {
          this.set({ stream: name }, depth);
        }
      },
    });
    gauge(
      'indexer_enricher_lag_blocks',
      'Blocks between the head and the newest block read',
      () => this.lagBlocks(),
    );
    stats.register('enricher', () => this.snapshot());
  }

  async onApplicationBootstrap() {
    await this.createGroups();
    this.reader = await this.redis.openConnection();
    this.loop = this.run();
  }

  async onModuleDestroy() {
    this.stop.abort();
    const reader = this.reader;
    this.reader = null;
    await reader?.disconnect().catch(() => undefined);
    const finished = await Promise.race([
      this.loop?.then(() => true),
      sleep(SHUTDOWN_WAIT_MS, false, { ref: false }),
    ]);
    if (finished === false) {
      this.logger.warn(
        `Stopped without finishing the ${this.stage} step; its entries stay pending`,
      );
    }
  }

  snapshot() {
    return {
      queueDepth: Object.fromEntries(
        this.sources.map(({ name, depth }) => [name, depth]),
      ),
      lastBlock: this.lastBlock,
      lagBlocks: this.lagBlocks(),
      listedTokens: this.listed.length,
      ...this.totals,
    };
  }

  private get stopped(): boolean {
    return this.stop.signal.aborted;
  }

  private lagBlocks(): number | null {
    const head = this.rpc.knownHead();
    return head === null || this.lastBlock === null
      ? null
      : Math.max(0, head - this.lastBlock);
  }

  // A Redis restarted without its data, or a deleted stream, loses the
  // group; reads then fail with NOGROUP until it is created again.
  private async createGroups() {
    for (const { key } of this.sources) {
      try {
        await this.redis.client.xGroupCreate(key, GROUP, '0', {
          MKSTREAM: true,
        });
      } catch (error) {
        if (!(error instanceof Error && error.message.includes('BUSYGROUP'))) {
          throw error;
        }
      }
    }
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
        // The entries of the failed step are pending: read them again.
        for (const source of this.sources) {
          source.cursor = '0';
        }
        if (error instanceof Error && error.message.includes('NOGROUP')) {
          await this.createGroups().catch(() => undefined);
        }
        await sleep(RETRY_MS, undefined, { signal: this.stop.signal }).catch(
          () => undefined,
        );
      }
    }
  }

  private async step() {
    this.stage = 'read';
    this.entries = null;
    const { source, entries } = await this.read();
    for (const item of this.sources) {
      item.depth = await this.redis.client.xLen(item.key);
    }
    if (entries.length === 0) {
      return;
    }

    const touched: TouchedRecord[] = [];
    for (const entry of entries) {
      touched.push(...this.take(entry.id, entry.message));
    }
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    for (const { block } of touched) {
      first = Math.min(first, block);
      last = Math.max(last, block);
    }
    this.entries =
      `${source.name} entries ${entries[0].id}..${entries[entries.length - 1].id}` +
      (touched.length > 0 ? `, blocks ${first}..${last}` : '');

    this.stage = 'enrich';
    const result = await enrich(this.rpc, touched, {
      listed: this.listed,
      // Before the first healthcheck the pool knows no head, and a backfill
      // record's old block would then be read as it is.
      head: this.rpc.knownHead() ?? (await this.rpc.freshHead()),
      knownTokens: (tokens) =>
        this.tokens.has(tokens.map((token) => toBytes(token))),
      observe: (calls) => this.multicallCalls.observe(calls),
      signal: this.stop.signal,
    });

    this.stage = 'commit';
    const ids = entries.map((entry) => entry.id);
    const tx = this.redis.client.multi();
    if (result.records.length > 0) {
      tx.xAdd(this.writesKey, '*', {
        [RECORDS_FIELD]: JSON.stringify(result.records),
      });
    }
    if (result.newTokens.length > 0) {
      tx.addCommand(this.tokens.insertCommand(result.newTokens.map(toBytes)));
    }
    // XACKDEL (Redis 8.2+) acknowledges and deletes: live's back-pressure
    // counts the stream's length.
    tx.addCommand([
      'XACKDEL',
      source.key,
      GROUP,
      'IDS',
      String(ids.length),
      ...ids,
    ]);
    await tx.exec();

    if (source.cursor !== '>') {
      source.cursor = ids[ids.length - 1];
    }
    this.count(entries.length, touched, result);
  }

  // Live's entries if it has any, else the backfill's. With neither, it waits
  // on live's stream alone, so a backfill entry that comes meanwhile waits
  // READ_BLOCK_MS at most.
  private async read() {
    for (const source of this.sources) {
      const entries = await this.readFrom(source, false);
      if (entries.length > 0) {
        return { source, entries };
      }
    }
    const live = this.sources[0];
    return { source: live, entries: await this.readFrom(live, true) };
  }

  // The source's pending entries first; once they are all read, new ones.
  private async readFrom(source: Source, block: boolean) {
    const reader = this.reader;
    if (!reader) {
      throw new Error('The Redis reader is closed');
    }
    const once = async () => {
      const reply = await reader.xReadGroup(
        GROUP,
        CONSUMER,
        { key: source.key, id: source.cursor },
        {
          COUNT: READ_COUNT,
          ...(block && source.cursor === '>' ? { BLOCK: READ_BLOCK_MS } : {}),
        },
      );
      return reply?.[0]?.messages ?? [];
    };
    const entries = await once();
    if (entries.length > 0 || source.cursor === '>') {
      return entries;
    }
    source.cursor = '>';
    return once();
  }

  // An entry deleted while pending comes back with no message.
  private take(
    id: string,
    message: Record<string, string> | null,
  ): TouchedRecord[] {
    let values: unknown;
    try {
      values = JSON.parse(message?.[RECORDS_FIELD] ?? '');
    } catch {
      values = null;
    }
    if (!Array.isArray(values)) {
      this.dropInvalid(id, 1);
      return [];
    }
    const records: TouchedRecord[] = [];
    for (const value of values) {
      const record = parseTouched(value);
      if (record) {
        records.push(record);
      }
    }
    if (records.length < values.length) {
      this.dropInvalid(id, values.length - records.length);
    }
    return records;
  }

  private dropInvalid(id: string, count: number) {
    this.totals.invalidRecords += count;
    this.invalidTotal.inc(count);
    this.logger.warn(`Dropped ${count} malformed records of entry ${id}`);
  }

  private count(entries: number, touched: TouchedRecord[], result: Enriched) {
    this.totals.entries += entries;
    this.totals.records += touched.length;
    this.totals.addresses += result.addresses;
    this.totals.snapshots += result.snapshots;
    this.totals.tokens += result.newTokens.length;
    this.recordsTotal.inc(touched.length);
    this.addressesTotal.inc(result.addresses);
    this.snapshotsTotal.inc(result.snapshots);
    this.tokensTotal.inc(result.newTokens.length);
    for (const [call, count] of Object.entries(result.failed) as Array<
      [ReadKind, number]
    >) {
      this.totals.failedReads += count;
      this.failedReadsTotal.inc({ call }, count);
    }
    for (const record of touched) {
      if (this.lastBlock === null || record.block > this.lastBlock) {
        this.lastBlock = record.block;
      }
    }
  }

  private fail(error: unknown) {
    this.totals.failures += 1;
    this.failuresTotal.inc({ stage: this.stage });
    const message = error instanceof Error ? error.message : String(error);
    const at = this.entries === null ? '' : ` (${this.entries})`;
    this.logger.error(`Enricher ${this.stage} failed${at}: ${message}`);
  }
}

const toBytes = (address: string) => Buffer.from(address.slice(2), 'hex');
