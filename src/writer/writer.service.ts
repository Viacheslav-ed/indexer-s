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
import rpcConfig from '../config/rpc.config';
import writerConfig from '../config/writer.config';
import { DatabaseService } from '../database/database.service';
import { StatsService } from '../metrics/stats.service';
import { chainKey } from '../redis/redis.keys';
import { type RedisClient, RedisService } from '../redis/redis.service';
import { writeBatch, type WrittenRows } from './write-batch';
import { mergeRecords, parseRecord, type WriteRecord } from './write-records';

export const WRITES_STREAM = 's:writes';
// The field of a stream entry that holds its records as a JSON array.
export const RECORDS_FIELD = 'records';
const GROUP = 'writer';
// One name across restarts: a restarted writer finds the entries it read but
// never acknowledged in its own pending list.
const CONSUMER = 'writer';
// An entry of the backfill holds up to 1000 records, so a read of this many
// carries a batch at most 10 000 records past batchRecords.
const READ_COUNT = 10;
// A read blocks no longer than this, so the loop sees the batch deadline
// and the stop at least this often.
const READ_BLOCK_MAX_MS = 1000;
const RETRY_MS = 1000;
// After this, shutdown goes on and closes Redis under a call that still hangs
// on a dead socket; the entries stay pending and are written again on start.
const SHUTDOWN_WAIT_MS = 5000;

type Stage = 'read' | 'write' | 'ack';

interface Batch {
  ids: string[];
  records: WriteRecord[];
}

@Injectable()
export class WriterService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WriterService.name);
  private readonly key: string;
  private readonly chainId: number;
  private readonly stop = new AbortController();
  private loop: Promise<void> | null = null;
  // Blocking reads hold a connection, so they get one of their own. Closing
  // it on shutdown ends a read blocked on a dead socket at once.
  private reader: RedisClient | null = null;
  // The id after which this consumer's pending entries are read, or '>' once
  // they are all read and only new entries are.
  private cursor = '0';
  private batch: Batch = { ids: [], records: [] };
  private queueDepth = 0;
  private readonly totals = {
    batches: 0,
    records: 0,
    invalidRecords: 0,
    failures: 0,
  };
  private lastBatch: {
    records: number;
    rows: WrittenRows;
    commitMs: number;
    at: string;
  } | null = null;

  private readonly recordsTotal: Counter;
  private readonly rowsTotal: Counter<'table'>;
  private readonly invalidTotal: Counter;
  private readonly failuresTotal: Counter<'stage'>;
  private readonly commitDuration: Histogram;
  private readonly batchSize: Histogram;
  private readonly depthGauge: Gauge;

  constructor(
    @Inject(writerConfig.KEY)
    private readonly config: ConfigType<typeof writerConfig>,
    @Inject(rpcConfig.KEY) rpc: ConfigType<typeof rpcConfig>,
    private readonly redis: RedisService,
    private readonly database: DatabaseService,
    registry: Registry,
    stats: StatsService,
  ) {
    this.chainId = rpc.chainId;
    this.key = chainKey(rpc.chainId, WRITES_STREAM);

    this.recordsTotal = new Counter({
      name: 'indexer_writer_records_total',
      help: 'Well-formed records committed to PostgreSQL',
      registers: [registry],
    });
    this.rowsTotal = new Counter({
      name: 'indexer_writer_rows_total',
      help: 'Rows inserted or changed, by table',
      labelNames: ['table'],
      registers: [registry],
    });
    this.invalidTotal = new Counter({
      name: 'indexer_writer_invalid_records_total',
      help: 'Malformed records dropped from the stream',
      registers: [registry],
    });
    this.failuresTotal = new Counter({
      name: 'indexer_writer_failures_total',
      help: 'Failed reads, writes and acknowledgements, retried',
      labelNames: ['stage'],
      registers: [registry],
    });
    this.commitDuration = new Histogram({
      name: 'indexer_writer_commit_duration_seconds',
      help: 'Time of one batch transaction',
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [registry],
    });
    this.batchSize = new Histogram({
      name: 'indexer_writer_batch_records',
      help: 'Records in one committed batch',
      buckets: [1, 10, 100, 1000, 5000, 10_000, 50_000, 100_000],
      registers: [registry],
    });
    this.depthGauge = new Gauge({
      name: 'indexer_writer_queue_depth',
      help: 'Entries on the writes stream not yet acknowledged',
      registers: [registry],
    });
    stats.register('writer', () => this.snapshot());
  }

  async onApplicationBootstrap() {
    await this.createGroup();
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
      const pending =
        this.batch.ids.length > 0
          ? `; ${this.describe(this.batch.ids)} stay pending`
          : '';
      this.logger.warn(`Stopped without finishing a call${pending}`);
    }
  }

  snapshot() {
    return {
      stream: this.key,
      queueDepth: this.queueDepth,
      ...this.totals,
      lastBatch: this.lastBatch,
    };
  }

  private get stopped(): boolean {
    return this.stop.signal.aborted;
  }

  // A Redis restarted without its data, or a deleted stream, loses the
  // group; reads then fail with NOGROUP until it is created again.
  private async createGroup() {
    try {
      await this.redis.client.xGroupCreate(this.key, GROUP, '0', {
        MKSTREAM: true,
      });
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('BUSYGROUP'))) {
        throw error;
      }
    }
  }

  private async run() {
    while (!this.stopped) {
      try {
        await this.fill();
      } catch (error) {
        this.fail('read', error, `${this.key} after ${this.cursor}`);
        if (error instanceof Error && error.message.includes('NOGROUP')) {
          await this.createGroup().catch(() => undefined);
        }
        if (this.batch.ids.length === 0) {
          await this.pause();
          continue;
        }
      }
      if (this.batch.ids.length > 0) {
        await this.commit();
      }
    }
  }

  // Reads until the batch holds batchRecords records or entries, or batchMs
  // has passed since its first entry. A batch takes whole reads, so the last
  // read may carry it past batchRecords.
  private async fill() {
    let deadline = Number.POSITIVE_INFINITY;
    while (
      !this.stopped &&
      this.batch.records.length < this.config.batchRecords &&
      this.batch.ids.length < this.config.batchRecords
    ) {
      const wait = Math.min(this.config.batchMs, deadline - Date.now());
      if (wait <= 0) {
        return;
      }

      const entries = await this.read(wait);
      await this.refreshDepth();
      if (entries.length === 0) {
        if (this.cursor !== '>') {
          this.cursor = '>';
        }
        continue;
      }

      if (this.batch.ids.length === 0) {
        deadline = Date.now() + this.config.batchMs;
      }
      for (const entry of entries) {
        this.batch.ids.push(entry.id);
        this.take(entry.id, entry.message);
      }
      if (this.cursor !== '>') {
        this.cursor = entries[entries.length - 1].id;
      }
    }
  }

  private async read(blockMs: number) {
    if (!this.reader) {
      throw new Error('The Redis reader is closed');
    }
    const reply = await this.reader.xReadGroup(
      GROUP,
      CONSUMER,
      { key: this.key, id: this.cursor },
      {
        COUNT: Math.min(READ_COUNT, this.config.batchRecords),
        ...(this.cursor === '>'
          ? {
              BLOCK: Math.min(
                READ_BLOCK_MAX_MS,
                Math.max(1, Math.ceil(blockMs)),
              ),
            }
          : {}),
      },
    );
    return reply?.[0]?.messages ?? [];
  }

  // An entry deleted while pending comes back with no message.
  private take(id: string, message: Record<string, string> | null) {
    let values: unknown;
    try {
      values = JSON.parse(message?.[RECORDS_FIELD] ?? '');
    } catch {
      values = null;
    }

    if (!Array.isArray(values)) {
      this.dropInvalid(id, 1);
      return;
    }

    let invalid = 0;
    for (const value of values) {
      const record = parseRecord(value);
      if (record) {
        this.batch.records.push(record);
      } else {
        invalid += 1;
      }
    }
    if (invalid > 0) {
      this.dropInvalid(id, invalid);
    }
  }

  private dropInvalid(id: string, count: number) {
    this.totals.invalidRecords += count;
    this.invalidTotal.inc(count);
    this.logger.warn(`Dropped ${count} malformed records of entry ${id}`);
  }

  // Retries until the batch is written and acknowledged. On shutdown it gives
  // up: the entries stay pending and the next start writes them again, which
  // changes nothing already written.
  private async commit() {
    const { ids, records } = this.batch;
    if (records.length > 0 && !(await this.write(ids, records))) {
      return;
    }
    while (!(await this.acknowledge(ids))) {
      if (!(await this.pause())) {
        return;
      }
    }
    this.batch = { ids: [], records: [] };
  }

  private async write(ids: string[], records: WriteRecord[]): Promise<boolean> {
    const merged = mergeRecords(records);
    for (;;) {
      const startedAt = performance.now();
      try {
        const rows = await this.database.transaction((client) =>
          writeBatch(client, this.chainId, merged),
        );
        this.count(records.length, rows, performance.now() - startedAt);
        return true;
      } catch (error) {
        this.fail('write', error, this.describe(ids));
        if (!(await this.pause())) {
          return false;
        }
      }
    }
  }

  private count(records: number, rows: WrittenRows, commitMs: number) {
    this.commitDuration.observe(commitMs / 1000);
    this.batchSize.observe(records);
    this.recordsTotal.inc(records);
    this.rowsTotal.inc(
      { table: 'addresses' },
      rows.addresses + rows.natives + rows.snapshots,
    );
    this.rowsTotal.inc({ table: 'token_balances' }, rows.tokenBalances);
    this.rowsTotal.inc({ table: 'tokens' }, rows.tokens);
    this.totals.batches += 1;
    this.totals.records += records;
    this.lastBatch = {
      records,
      rows,
      commitMs: Math.round(commitMs),
      at: new Date().toISOString(),
    };
  }

  // XACKDEL (Redis 8.2+) acknowledges and deletes in one step, so the stream
  // holds only entries not yet written. On a lost group it answers -1 per id,
  // not an error; the next read finds NOGROUP and creates the group.
  private async acknowledge(ids: string[]): Promise<boolean> {
    try {
      await this.redis.client.sendCommand([
        'XACKDEL',
        this.key,
        GROUP,
        'IDS',
        String(ids.length),
        ...ids,
      ]);
    } catch (error) {
      this.fail('ack', error, this.describe(ids));
      return false;
    }
    return true;
  }

  // Read on every turn of the loop, so it keeps up while writes fail.
  private async refreshDepth() {
    try {
      this.queueDepth = await this.redis.client.xLen(this.key);
      this.depthGauge.set(this.queueDepth);
    } catch {
      // Only shown: a failed read keeps the last value.
    }
  }

  private describe(ids: string[]): string {
    return ids.length === 0
      ? 'no entries'
      : `${ids.length} entries ${ids[0]}..${ids[ids.length - 1]}`;
  }

  private fail(stage: Stage, error: unknown, batch?: string) {
    if (this.stopped) {
      return;
    }
    this.totals.failures += 1;
    this.failuresTotal.inc({ stage });
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error(
      `Writer ${stage} failed${batch ? ` (${batch})` : ''}: ${message}`,
    );
  }

  // False when the pause ended by shutdown.
  private async pause(): Promise<boolean> {
    try {
      await sleep(RETRY_MS, undefined, { signal: this.stop.signal });
    } catch {
      return false;
    }
    await this.refreshDepth();
    return true;
  }
}
