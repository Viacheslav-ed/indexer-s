import { WatchError } from 'redis';
import { chainKey } from '../redis/redis.keys';
import { type RedisClient, type RedisService } from '../redis/redis.service';
import { type SeenFilter } from '../redis/seen-filter';
import { RECORDS_FIELD, WRITES_STREAM } from '../writer/writer.service';
import { type BlockActivity, type TokenHolder } from './extract';

export const TOUCHED_STREAM = 's:touched';
// Blocks kept for finding the common ancestor in a reorganisation.
export const WINDOW = 128;
const CHECKPOINT = 'live';
// The first block live processed: the backfill of stage 5 ends below it.
const START = 'live:start';

// What the enricher reads on the touched stream, as JSON arrays:
// - native: the native balance of the address at the block;
// - token: the token balance of the address at the block;
// - new: an address the seen filter has not met, for its first snapshot.
export type TouchedRecord =
  | { type: 'native'; address: string; block: number }
  | { type: 'token'; address: string; token: string; block: number }
  | { type: 'new'; address: string; block: number };

interface AddressRecord {
  type: 'address';
  address: string;
  block: number;
  nonce?: number;
}

const ADDRESS_BYTES = 20;

type Multi = ReturnType<RedisClient['multi']>;

const toBytes = (address: string) => Buffer.from(address.slice(2), 'hex');

// The balances a block touched, packed for its slot in the window: a count
// of natives, the natives, then (address, token) pairs.
export function packBalances(
  natives: Iterable<string>,
  tokenBalances: TokenHolder[],
): string {
  const list = [...natives];
  const buffer = Buffer.alloc(
    4 + (list.length + tokenBalances.length * 2) * ADDRESS_BYTES,
  );
  buffer.writeUInt32BE(list.length, 0);
  let offset = 4;
  const put = (address: string) => {
    buffer.write(address.slice(2), offset, 'hex');
    offset += ADDRESS_BYTES;
  };
  list.forEach(put);
  for (const { address, token } of tokenBalances) {
    put(address);
    put(token);
  }
  return buffer.toString('base64');
}

export function unpackBalances(packed: string): {
  natives: string[];
  tokenBalances: TokenHolder[];
} {
  const buffer = Buffer.from(packed, 'base64');
  const read = (offset: number) =>
    `0x${buffer.toString('hex', offset, offset + ADDRESS_BYTES)}`;
  const count = buffer.length >= 4 ? buffer.readUInt32BE(0) : 0;
  const natives: string[] = [];
  let offset = 4;
  for (let i = 0; i < count && offset + ADDRESS_BYTES <= buffer.length; i++) {
    natives.push(read(offset));
    offset += ADDRESS_BYTES;
  }
  const tokenBalances: TokenHolder[] = [];
  for (; offset + 2 * ADDRESS_BYTES <= buffer.length; ) {
    tokenBalances.push({
      address: read(offset),
      token: read(offset + ADDRESS_BYTES),
    });
    offset += 2 * ADDRESS_BYTES;
  }
  return { natives, tokenBalances };
}

function touchedRecords(
  natives: Iterable<string>,
  tokenBalances: TokenHolder[],
  block: number,
): TouchedRecord[] {
  return [
    ...[...natives].map(
      (address): TouchedRecord => ({ type: 'native', address, block }),
    ),
    ...tokenBalances.map(
      ({ address, token }): TouchedRecord => ({
        type: 'token',
        address,
        token,
        block,
      }),
    ),
  ];
}

export class CheckpointMovedError extends Error {
  constructor() {
    super('The checkpoint moved: another live process runs on this chain');
    this.name = 'CheckpointMovedError';
  }
}

// The live state of one chain in Redis: the checkpoint, the hash and the
// touched balances of the last WINDOW blocks, and the two output streams.
// A busy block packs to a few hundred KB, so the window holds tens of MB at
// most. Every change goes in one MULTI under WATCH of the checkpoint, so a
// crash leaves the state of a block boundary and a second live process on
// the chain fails instead of writing over the first.
export class LiveStore {
  readonly writesKey: string;
  readonly touchedKey: string;
  private readonly hashesKey: string;
  private readonly balancesKey: string;
  private readonly checkpointKey: string;

  constructor(
    private readonly redis: RedisService,
    private readonly seen: SeenFilter,
    chainId: number,
  ) {
    this.writesKey = chainKey(chainId, WRITES_STREAM);
    this.touchedKey = chainKey(chainId, TOUCHED_STREAM);
    this.hashesKey = chainKey(chainId, 'head:hashes');
    this.balancesKey = chainKey(chainId, 'head:touched');
    this.checkpointKey = chainKey(chainId, 'ckpt');
  }

  // The last block processed, or null before the first.
  async checkpoint(): Promise<number | null> {
    return this.readCheckpoint(this.redis.client);
  }

  async hashOf(block: number): Promise<string | null> {
    return (
      (await this.redis.client.hGet(this.hashesKey, String(block))) ?? null
    );
  }

  // The longer of the two output streams, in entries.
  async queueDepth(): Promise<number> {
    const [writes, touched] = await Promise.all([
      this.redis.client.xLen(this.writesKey),
      this.redis.client.xLen(this.touchedKey),
    ]);
    return Math.max(writes, touched);
  }

  // Commits the block on top of the checkpoint `expected`, and marks its
  // addresses in the seen filter in the same MULTI, so a failed commit
  // leaves them new for the retry.
  async commit(
    block: BlockActivity,
    newAddresses: string[],
    expected: number | null,
  ): Promise<void> {
    const writes: AddressRecord[] = [...block.addresses].map(
      ([address, nonce]) => ({
        type: 'address',
        address,
        block: block.number,
        ...(nonce === null ? {} : { nonce }),
      }),
    );
    const touched: TouchedRecord[] = [
      ...touchedRecords(block.natives, block.tokenBalances, block.number),
      ...newAddresses.map(
        (address): TouchedRecord => ({
          type: 'new',
          address,
          block: block.number,
        }),
      ),
    ];
    const field = String(block.number);
    const expired = String(block.number - WINDOW);

    await this.change(expected, (tx) => {
      if (writes.length > 0) {
        tx.xAdd(this.writesKey, '*', {
          [RECORDS_FIELD]: JSON.stringify(writes),
        });
      }
      if (touched.length > 0) {
        tx.xAdd(this.touchedKey, '*', {
          [RECORDS_FIELD]: JSON.stringify(touched),
        });
      }
      if (newAddresses.length > 0) {
        tx.addCommand(this.seen.insertCommand(newAddresses.map(toBytes)));
      }
      tx.hSet(this.hashesKey, field, block.hash)
        .hSet(
          this.balancesKey,
          field,
          packBalances(block.natives, block.tokenBalances),
        )
        .hDel(this.hashesKey, expired)
        .hDel(this.balancesKey, expired)
        .hSet(this.checkpointKey, CHECKPOINT, field)
        .hSetNX(this.checkpointKey, START, field);
    });
  }

  // Drops the blocks above `ancestor` up to the checkpoint and asks the
  // enricher to read their balances again at `rereadAt`, a block of the new
  // chain above all of them: the writer never takes an older block. One
  // stream entry per dropped block keeps each entry the size of a block.
  // Returns the number of blocks dropped.
  async rollback(
    ancestor: number,
    checkpoint: number,
    rereadAt: number,
  ): Promise<number> {
    const fields: string[] = [];
    for (let block = ancestor + 1; block <= checkpoint; block++) {
      fields.push(String(block));
    }
    if (fields.length === 0) {
      return 0;
    }

    await this.change(checkpoint, async (tx, client) => {
      const packed = await client.hmGet(this.balancesKey, fields);
      for (const value of packed) {
        if (!value) {
          continue;
        }
        const { natives, tokenBalances } = unpackBalances(value);
        const reread = touchedRecords(natives, tokenBalances, rereadAt);
        if (reread.length > 0) {
          tx.xAdd(this.touchedKey, '*', {
            [RECORDS_FIELD]: JSON.stringify(reread),
          });
        }
      }
      tx.hDel(this.hashesKey, fields)
        .hDel(this.balancesKey, fields)
        .hSet(this.checkpointKey, CHECKPOINT, String(ancestor));
    });
    return fields.length;
  }

  private async readCheckpoint(client: RedisClient): Promise<number | null> {
    const value = await client.hGet(this.checkpointKey, CHECKPOINT);
    return value === undefined || value === null ? null : Number(value);
  }

  // WATCH holds a connection's state, so it runs on an isolated one.
  private async change(
    expected: number | null,
    build: (tx: Multi, client: RedisClient) => void | Promise<void>,
  ): Promise<void> {
    try {
      await this.redis.client.executeIsolated(async (client) => {
        await client.watch(this.checkpointKey);
        try {
          if ((await this.readCheckpoint(client)) !== expected) {
            throw new CheckpointMovedError();
          }
          const tx = client.multi();
          await build(tx, client);
          await tx.exec();
        } catch (error) {
          // The connection goes back to a pool: a WATCH left on it would
          // fail its next EXEC.
          await client.unwatch().catch(() => undefined);
          throw error;
        }
      });
    } catch (error) {
      throw error instanceof WatchError ? new CheckpointMovedError() : error;
    }
  }
}
