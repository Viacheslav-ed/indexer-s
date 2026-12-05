import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { RANGE_BLOCKS, rangeOutput } from '../backfill/backfill-store';
import { FETCH_BLOCKS, scanRange, type BlockRange } from '../backfill/scan';
import { extractActivity } from '../live/extract';
import { fetchByNumber } from '../live/fetch-block';
import { addressRecords, WINDOW } from '../live/live-store';
import { FETCH_AHEAD } from '../live/live.service';
import { type RpcService } from '../rpc/rpc.service';
import { type WrittenRows } from '../writer/write-batch';
import {
  mergeRecords,
  parseRecord,
  type MergedBatch,
} from '../writer/write-records';

export type Mode = 'live' | 'backfill';

export interface MeasureOptions extends BlockRange {
  mode: Mode;
}

export interface MeasureDeps {
  rpc: RpcService;
  write: (batch: MergedBatch) => Promise<WrittenRows>;
  batchRecords: number;
  log: (message: string) => void;
}

export class UsageError extends Error {}

const USAGE =
  'usage: node dist/measure --mode live|backfill --from <block> --to <block>';

function blockNumber(value: string | undefined): number | null {
  return value !== undefined &&
    /^\d+$/.test(value) &&
    Number.isSafeInteger(Number(value))
    ? Number(value)
    : null;
}

export function parseOptions(args: string[]): MeasureOptions {
  let values: { mode?: string; from?: string; to?: string };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        mode: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
      },
    }));
  } catch (error) {
    throw new UsageError(
      `${error instanceof Error ? error.message : String(error)}\n${USAGE}`,
    );
  }
  const { mode } = values;
  const from = blockNumber(values.from);
  const to = blockNumber(values.to);
  if (
    (mode !== 'live' && mode !== 'backfill') ||
    from === null ||
    to === null ||
    from > to
  ) {
    throw new UsageError(USAGE);
  }
  return { mode, from, to };
}

// The wall time of a run in three parts. While blocks are read, the event
// loop is idle when it waits for the providers and busy with HTTP, JSON,
// parsing and extraction; writes are timed whole.
class Split {
  rpcWaitMs = 0;
  cpuMs = 0;
  writeMs = 0;

  async read<T>(work: () => Promise<T>): Promise<T> {
    const before = performance.eventLoopUtilization();
    try {
      return await work();
    } finally {
      const spent = performance.eventLoopUtilization(before);
      this.rpcWaitMs += spent.idle;
      this.cpuMs += spent.active;
    }
  }

  async write<T>(work: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      return await work();
    } finally {
      this.writeMs += performance.now() - startedAt;
    }
  }
}

// Writes in batches of batchRecords, as the writer does, with its parse and
// merge counted as write time.
class BatchWriter {
  private pending: unknown[] = [];
  records = 0;
  rows = 0;
  batches = 0;

  constructor(
    private readonly deps: MeasureDeps,
    private readonly split: Split,
  ) {}

  // A range gives hundreds of thousands of records, too many to spread into
  // one push.
  async add(values: unknown[]) {
    for (const value of values) {
      this.pending.push(value);
      if (this.pending.length === this.deps.batchRecords) {
        await this.finish();
      }
    }
  }

  async finish() {
    if (this.pending.length > 0) {
      const values = this.pending;
      this.pending = [];
      await this.flush(values);
    }
  }

  private async flush(values: unknown[]) {
    const rows = await this.split.write(() => {
      const records = values.map((value) => {
        const record = parseRecord(value);
        if (!record) {
          throw new Error(`malformed record ${JSON.stringify(value)}`);
        }
        return record;
      });
      return this.deps.write(mergeRecords(records));
    });
    this.records += values.length;
    this.rows += rows.addresses;
    this.batches += 1;
  }
}

interface Totals {
  blocks: number;
  transactions: number;
  logs: number;
}

type Done = (records: unknown[], last: number) => Promise<void>;

// Live's path without Redis: FETCH_AHEAD blocks at once, then each block's
// address records.
async function readLive(
  { rpc }: MeasureDeps,
  { from, to }: BlockRange,
  split: Split,
  totals: Totals,
  done: Done,
) {
  for (let first = from; first <= to; first += FETCH_AHEAD) {
    const count = Math.min(FETCH_AHEAD, to - first + 1);
    const records = await split.read(async () => {
      const fetched = await Promise.all(
        Array.from({ length: count }, (_, i) => fetchByNumber(rpc, first + i)),
      );
      return fetched.flatMap(({ block, receipts }) => {
        const activity = extractActivity(block, receipts);
        totals.blocks += 1;
        totals.transactions += activity.transactions;
        totals.logs += activity.logs;
        return addressRecords(activity);
      });
    });
    await done(records, first + count - 1);
  }
}

// The backfill's path without Redis: a range of RANGE_BLOCKS at a time, each
// address at the first and last block it is active in within the range.
async function readBackfill(
  { rpc }: MeasureDeps,
  { from, to }: BlockRange,
  split: Split,
  totals: Totals,
  done: Done,
) {
  const signal = new AbortController().signal;
  for (let first = from; first <= to; first += RANGE_BLOCKS) {
    const range = { from: first, to: Math.min(to, first + RANGE_BLOCKS - 1) };
    const records = await split.read(async () => {
      const scanned = await scanRange(rpc, range, signal);
      totals.blocks += scanned.blocks;
      totals.transactions += scanned.transactions;
      totals.logs += scanned.logs;
      return rangeOutput(scanned, () => true).writes.flat();
    });
    await done(records, range.to);
  }
}

const seconds = (ms: number) => Math.round(ms) / 1000;
const percent = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;

export async function measure(deps: MeasureDeps, options: MeasureOptions) {
  // The records go to the real tables, and nothing undoes a block that a
  // reorganisation drops.
  const head = await deps.rpc.freshHead();
  if (head === null) {
    throw new Error('No RPC provider reported the head of the chain');
  }
  if (options.to > head - WINDOW) {
    throw new UsageError(
      `--to must be at least ${WINDOW} blocks below the head (${head})`,
    );
  }

  const split = new Split();
  const writer = new BatchWriter(deps, split);
  const totals: Totals = { blocks: 0, transactions: 0, logs: 0 };
  const startedAt = performance.now();
  let logged = 0;
  const done: Done = async (records, last) => {
    await writer.add(records);
    if (totals.blocks - logged >= RANGE_BLOCKS || last === options.to) {
      logged = totals.blocks;
      deps.log(
        `Block ${last}: ${totals.blocks} blocks in ${seconds(performance.now() - startedAt)} s`,
      );
    }
  };
  const read = options.mode === 'live' ? readLive : readBackfill;
  await read(deps, options, split, totals, done);
  await writer.finish();
  const wallMs = performance.now() - startedAt;

  return {
    mode: options.mode,
    from: options.from,
    to: options.to,
    ...totals,
    seconds: seconds(wallMs),
    blocksPerSecond:
      wallMs > 0 ? Math.round((totals.blocks / wallMs) * 1e6) / 1000 : null,
    records: writer.records,
    rowsChanged: writer.rows,
    writeBatches: writer.batches,
    split: {
      rpcWaitSeconds: seconds(split.rpcWaitMs),
      cpuSeconds: seconds(split.cpuMs),
      writeSeconds: seconds(split.writeMs),
      rpcWaitPercent: percent(split.rpcWaitMs, wallMs),
      cpuPercent: percent(split.cpuMs, wallMs),
      writePercent: percent(split.writeMs, wallMs),
    },
    settings: {
      blocksAtOnce: options.mode === 'live' ? FETCH_AHEAD : FETCH_BLOCKS,
      writerBatchRecords: deps.batchRecords,
    },
  };
}
