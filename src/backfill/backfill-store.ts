import { WatchError } from 'redis';
import { CHECKPOINTS_KEY, LIVE_START, WINDOW } from '../live/live-store';
import { chainKey } from '../redis/redis.keys';
import { type RedisService } from '../redis/redis.service';
import { type SeenFilter } from '../redis/seen-filter';
import { RECORDS_FIELD, WRITES_STREAM } from '../writer/writer.service';
import { type BlockRange, type ScannedRange } from './scan';

export const RANGES_STREAM = 'backfill:ranges';
// The enricher reads this stream only while live's touched stream is empty,
// so the snapshots of the backfill never hold up the balances of the head.
export const BACKFILL_TOUCHED_STREAM = 's:touched:backfill';
// Blocks in one range: the addresses of a range are deduplicated before they
// are written.
export const RANGE_BLOCKS = 1000;
const GROUP = 'backfill';
// Address records in one writes entry, about as many as a busy block has.
export const RECORDS_PER_ENTRY = 1000;
// New addresses in one touched entry. Each costs the enricher a code read, a
// native read and a read per listed token, so an entry asks about as much as
// a live block does, and a live entry waits behind one enricher step at most.
export const NEW_PER_ENTRY = 100;
// A range pending this long is taken over: its worker died, or failed it.
export const CLAIM_IDLE_MS = 10 * 60_000;
// Addresses in one seen-filter command: one range has up to hundreds of
// thousands (an estimate), and Redis runs a command without a break. The
// inserts of a commit still run as one block, in its MULTI.
const FILTER_CHUNK = 10_000;

export interface TakenRange {
  id: string;
  range: BlockRange | null;
}

export interface RangeOutput {
  writes: unknown[][];
  touched: unknown[][];
  newAddresses: Buffer[];
}

// The ranges from `end - 1` down to block 0, the newest first: the addresses
// active lately are found first.
export function rangesBelow(end: number): BlockRange[] {
  const ranges: BlockRange[] = [];
  for (let to = end - 1; to >= 0; to -= RANGE_BLOCKS) {
    ranges.push({ from: Math.max(0, to - RANGE_BLOCKS + 1), to });
  }
  return ranges;
}

export function chunks<T>(items: T[], size: number): T[][] {
  const parts: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    parts.push(items.slice(i, i + size));
  }
  return parts;
}

// An address record at the first and one at the last block of the range: the
// writer takes the least as first_block and the greatest as last_block. A
// new address asks the enricher for its kind and snapshot; the enricher
// reads it near the head, as old state is gone from the nodes.
export function rangeOutput(
  scanned: ScannedRange,
  known: (address: string) => boolean,
): RangeOutput {
  const writes: unknown[] = [];
  const touched: unknown[] = [];
  const newAddresses: Buffer[] = [];
  for (const [address, { first, last }] of scanned.addresses) {
    writes.push({ type: 'address', address, block: first });
    if (last !== first) {
      writes.push({ type: 'address', address, block: last });
    }
    if (!known(address)) {
      touched.push({ type: 'new', address, block: last });
      newAddresses.push(Buffer.from(address.slice(2), 'hex'));
    }
  }
  return {
    writes: chunks(writes, RECORDS_PER_ENTRY),
    touched: chunks(touched, NEW_PER_ENTRY),
    newAddresses,
  };
}

function parseRange(message: Record<string, string> | null): BlockRange | null {
  const from = Number(message?.from);
  const to = Number(message?.to);
  return Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    from >= 0 &&
    from <= to &&
    to - from < RANGE_BLOCKS
    ? { from, to }
    : null;
}

// The backfill's state in Redis: the ranges stream with its consumer group,
// and the block the ranges end below, set once when they are published.
export class BackfillStore {
  readonly rangesKey: string;
  readonly writesKey: string;
  readonly touchedKey: string;
  private readonly endKey: string;
  private readonly checkpointsKey: string;
  // Where the next XAUTOCLAIM goes on in the pending list.
  private claimCursor = '0-0';
  // The id after which this consumer's own pending ranges are read, or null
  // once they are all read.
  private ownCursor: string | null = '0';

  constructor(
    private readonly redis: RedisService,
    private readonly seen: SeenFilter,
    chainId: number,
    private readonly consumer: string,
  ) {
    this.rangesKey = chainKey(chainId, RANGES_STREAM);
    this.writesKey = chainKey(chainId, WRITES_STREAM);
    this.touchedKey = chainKey(chainId, BACKFILL_TOUCHED_STREAM);
    this.endKey = chainKey(chainId, 'backfill:end');
    this.checkpointsKey = chainKey(chainId, CHECKPOINTS_KEY);
  }

  async createGroup() {
    try {
      await this.redis.client.xGroupCreate(this.rangesKey, GROUP, '0', {
        MKSTREAM: true,
      });
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('BUSYGROUP'))) {
        throw error;
      }
    }
  }

  // The block the backfill ends below, or null while live has not started.
  async end(): Promise<number | null> {
    const value = await this.redis.client.get(this.endKey);
    return value === null ? null : Number(value);
  }

  // Publishes every range below live's first block once, with the end in the
  // same MULTI. Returns the end, or null until live has started and the head
  // is WINDOW blocks past its first block: live never checks the parent of
  // that block, so the backfill reads only blocks no reorganisation reaches.
  async publish(head: number | null): Promise<number | null> {
    try {
      return await this.redis.client.executeIsolated(async (client) => {
        await client.watch(this.endKey);
        try {
          const published = await client.get(this.endKey);
          if (published !== null) {
            await client.unwatch();
            return Number(published);
          }
          const start = await client.hGet(this.checkpointsKey, LIVE_START);
          const end = Number(start ?? Number.NaN);
          if (Number.isNaN(end) || head === null || head < end + WINDOW) {
            await client.unwatch();
            return null;
          }
          const tx = client.multi();
          for (const { from, to } of rangesBelow(end)) {
            tx.xAdd(this.rangesKey, '*', {
              from: String(from),
              to: String(to),
            });
          }
          tx.set(this.endKey, String(end));
          await tx.exec();
          return end;
        } catch (error) {
          await client.unwatch().catch(() => undefined);
          throw error;
        }
      });
    } catch (error) {
      // Another backfill process published first.
      if (error instanceof WatchError) {
        return this.end();
      }
      throw error;
    }
  }

  // A range this consumer left pending before a restart, then one any worker
  // left pending past CLAIM_IDLE_MS, then a new one. A range that fails stays
  // pending and waits for CLAIM_IDLE_MS, so a range no provider serves is
  // tried again every CLAIM_IDLE_MS, not every step.
  async take(): Promise<TakenRange | null> {
    const client = this.redis.client;
    if (this.ownCursor !== null) {
      const reply = await client.xReadGroup(
        GROUP,
        this.consumer,
        { key: this.rangesKey, id: this.ownCursor },
        { COUNT: 1 },
      );
      const own = reply?.[0]?.messages[0];
      if (own) {
        this.ownCursor = own.id;
        return { id: own.id, range: parseRange(own.message) };
      }
      this.ownCursor = null;
    }
    const claimed = await client.xAutoClaim(
      this.rangesKey,
      GROUP,
      this.consumer,
      CLAIM_IDLE_MS,
      this.claimCursor,
      { COUNT: 1 },
    );
    this.claimCursor = String(claimed.nextId);
    const stale = claimed.messages.find((message) => message !== null);
    if (stale) {
      return { id: stale.id, range: parseRange(stale.message) };
    }
    const reply = await client.xReadGroup(
      GROUP,
      this.consumer,
      { key: this.rangesKey, id: '>' },
      { COUNT: 1 },
    );
    const fresh = reply?.[0]?.messages[0];
    return fresh ? { id: fresh.id, range: parseRange(fresh.message) } : null;
  }

  // The records of a range, its new addresses in the seen filter and the
  // deletion of the range, in one MULTI: a crash before it leaves the range
  // pending, and it is scanned again.
  async commit(id: string, output: RangeOutput): Promise<void> {
    const tx = this.redis.client.multi();
    for (const records of output.writes) {
      tx.xAdd(this.writesKey, '*', {
        [RECORDS_FIELD]: JSON.stringify(records),
      });
    }
    for (const records of output.touched) {
      tx.xAdd(this.touchedKey, '*', {
        [RECORDS_FIELD]: JSON.stringify(records),
      });
    }
    for (const addresses of chunks(output.newAddresses, FILTER_CHUNK)) {
      tx.addCommand(this.seen.insertCommand(addresses));
    }
    tx.addCommand(['XACKDEL', this.rangesKey, GROUP, 'IDS', '1', id]);
    await tx.exec();
  }

  // Tells, for each address, whether the seen filter holds it.
  async known(addresses: Buffer[]): Promise<boolean[]> {
    const answers = await Promise.all(
      chunks(addresses, FILTER_CHUNK).map((part) => this.seen.has(part)),
    );
    return answers.flat();
  }

  // Deletes a range entry that cannot be read.
  async drop(id: string): Promise<void> {
    await this.redis.client.sendCommand([
      'XACKDEL',
      this.rangesKey,
      GROUP,
      'IDS',
      '1',
      id,
    ]);
  }

  // Ranges not yet done: those in flight and those that failed included.
  async rangesLeft(): Promise<number> {
    return this.redis.client.xLen(this.rangesKey);
  }

  // The writes stream and the backfill's touched stream, in entries.
  async queueDepth(): Promise<{ writes: number; touched: number }> {
    const [writes, touched] = await Promise.all([
      this.redis.client.xLen(this.writesKey),
      this.redis.client.xLen(this.touchedKey),
    ]);
    return { writes, touched };
  }
}
