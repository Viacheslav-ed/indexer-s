import { Registry } from 'prom-client';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import databaseConfig from '../src/config/database.config';
import redisConfig from '../src/config/redis.config';
import { DatabaseService } from '../src/database/database.service';
import { StatsService } from '../src/metrics/stats.service';
import { chainKey } from '../src/redis/redis.keys';
import { RedisService } from '../src/redis/redis.service';
import { SeenFilter } from '../src/redis/seen-filter';
import { writeBatch } from '../src/writer/write-batch';
import { mergeRecords, parseRecord } from '../src/writer/write-records';
import {
  RECORDS_FIELD,
  WRITES_STREAM,
  WriterService,
} from '../src/writer/writer.service';

// Runs against the local stand of compose.yaml, on a chain id of its own that
// it clears before and after.
const CHAIN = 990_000 + (process.pid % 10_000);
const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const T = `0x${'c3'.repeat(20)}`;

// Not process.loadEnvFile: it writes the real process.env, while Jest hands
// the test a copy of it.
if (existsSync('.env')) {
  for (const [name, value] of Object.entries(
    parseEnv(readFileSync('.env', 'utf8')),
  )) {
    process.env[name] ??= value;
  }
}

describe('storage on the local stand', () => {
  const database = new DatabaseService(databaseConfig());
  const redis = new RedisService(redisConfig());

  async function clear() {
    await database.transaction(async (client) => {
      await client.query('delete from addresses where chain_id = $1', [CHAIN]);
      await client.query('delete from token_balances where chain_id = $1', [
        CHAIN,
      ]);
      await client.query('delete from tokens where chain_id = $1', [CHAIN]);
    });
    await redis.client.del([
      chainKey(CHAIN, 'seen'),
      chainKey(CHAIN, WRITES_STREAM),
    ]);
  }

  async function write(values: unknown[]) {
    const records = values.map((value) => {
      const record = parseRecord(value);
      if (!record) {
        throw new Error(`malformed test record ${JSON.stringify(value)}`);
      }
      return record;
    });
    return database.transaction((client) =>
      writeBatch(client, CHAIN, mergeRecords(records)),
    );
  }

  async function state() {
    return database.transaction(async (client) => {
      const addresses = await client.query(
        `select encode(address, 'hex') as address, first_block, last_block,
                nonce, native, native_block
         from addresses where chain_id = $1 order by address`,
        [CHAIN],
      );
      const balances = await client.query(
        `select encode(address, 'hex') as address, balance, block
         from token_balances where chain_id = $1 order by address`,
        [CHAIN],
      );
      return { addresses: addresses.rows, balances: balances.rows };
    });
  }

  beforeAll(async () => {
    await database.onModuleInit();
    await redis.onModuleInit();
    await clear();
  });

  afterAll(async () => {
    await clear();
    await redis.onModuleDestroy();
    await database.onModuleDestroy();
  });

  beforeEach(clear);

  const batch = [
    { type: 'address', address: A, block: 10, nonce: 3 },
    { type: 'native', address: A, balance: '500', block: 10 },
    { type: 'token_balance', address: A, token: T, balance: '7', block: 10 },
    { type: 'snapshot', address: A, kind: 1, block: 10 },
    { type: 'token', address: T, symbol: 'TKN', decimals: 6, listed: true },
  ];

  it('changes nothing when the same batch is written again', async () => {
    await write(batch);
    const before = await state();

    await expect(write(batch)).resolves.toEqual({
      addresses: 0,
      natives: 0,
      tokenBalances: 0,
      snapshots: 0,
      tokens: 0,
    });
    expect(await state()).toEqual(before);
  });

  it('never lets an older block overwrite a newer state', async () => {
    await write(batch);

    await write([
      { type: 'address', address: A, block: 4, nonce: 1 },
      { type: 'native', address: A, balance: '1', block: 9 },
      { type: 'token_balance', address: A, token: T, balance: '0', block: 9 },
    ]);

    expect(await state()).toEqual({
      addresses: [
        {
          address: 'a1'.repeat(20),
          first_block: '4',
          last_block: '10',
          nonce: '3',
          native: '500',
          native_block: '10',
        },
      ],
      balances: [{ address: 'a1'.repeat(20), balance: '7', block: '10' }],
    });
  });

  it('takes a newer block, and a different value at the same block', async () => {
    await write(batch);

    await write([
      { type: 'address', address: A, block: 12, nonce: 5 },
      { type: 'native', address: A, balance: '400', block: 12 },
      { type: 'token_balance', address: A, token: T, balance: '8', block: 10 },
    ]);

    const { addresses, balances } = await state();
    expect(addresses[0]).toMatchObject({
      last_block: '12',
      nonce: '5',
      native: '400',
      native_block: '12',
    });
    expect(balances[0]).toMatchObject({ balance: '8', block: '10' });
  });

  it('keeps a native balance that arrives before its address record', async () => {
    await write([{ type: 'native', address: B, balance: '9', block: 20 }]);
    await write([{ type: 'address', address: B, block: 15, nonce: 2 }]);

    expect((await state()).addresses).toEqual([
      {
        address: 'b2'.repeat(20),
        first_block: '15',
        last_block: '15',
        nonce: '2',
        native: '9',
        native_block: '20',
      },
    ]);
  });

  it('keeps the kind of the newest snapshot and the token metadata read', async () => {
    await write(batch);
    await write([
      { type: 'snapshot', address: A, kind: 3, block: 12 },
      { type: 'snapshot', address: A, kind: 2, block: 11 },
      { type: 'snapshot', address: B, kind: 2, block: 12 },
      { type: 'token', address: T, symbol: null, decimals: 6, listed: true },
    ]);

    const rows = await database.transaction(async (client) => ({
      addresses: (
        await client.query(
          `select encode(address, 'hex') as address, kind, snapshot_block,
                  first_block, last_block
           from addresses where chain_id = $1 order by address`,
          [CHAIN],
        )
      ).rows,
      tokens: (
        await client.query(
          `select symbol, decimals, listed from tokens where chain_id = $1`,
          [CHAIN],
        )
      ).rows,
    }));
    expect(rows).toEqual({
      addresses: [
        {
          address: 'a1'.repeat(20),
          kind: 3,
          snapshot_block: '12',
          first_block: '10',
          last_block: '10',
        },
        // A snapshot is no activity, as a native balance is not.
        {
          address: 'b2'.repeat(20),
          kind: 2,
          snapshot_block: '12',
          first_block: '12',
          last_block: '0',
        },
      ],
      // The failed symbol read keeps the symbol read before.
      tokens: [{ symbol: 'TKN', decimals: 6, listed: true }],
    });
  });

  it('keeps a uint256 balance whole', async () => {
    const max = (2n ** 256n - 1n).toString();
    await write([
      { type: 'address', address: B, block: 1 },
      { type: 'native', address: B, balance: max, block: 1 },
    ]);

    expect((await state()).addresses[0]).toMatchObject({ native: max });
  });

  it('reports each address as new only the first time', async () => {
    const filter = new SeenFilter(redis, { chainId: CHAIN } as never);
    const a = Buffer.from(A.slice(2), 'hex');
    const b = Buffer.from(B.slice(2), 'hex');

    await expect(filter.add([a])).resolves.toEqual([true]);
    await expect(filter.add([a, b])).resolves.toEqual([false, true]);
  });

  it('writes the stream entries and deletes them once committed', async () => {
    const key = chainKey(CHAIN, WRITES_STREAM);
    await redis.client.xAdd(key, '*', {
      [RECORDS_FIELD]: JSON.stringify(batch),
    });
    const writer = new WriterService(
      { batchRecords: 100, batchMs: 20 },
      { chainId: CHAIN } as never,
      redis,
      database,
      new Registry(),
      { register: () => undefined } as unknown as StatsService,
    );

    await writer.onApplicationBootstrap();
    try {
      const deadline = Date.now() + 5000;
      while ((await redis.client.xLen(key)) > 0 && Date.now() < deadline) {
        await sleep(20);
      }
    } finally {
      await writer.onModuleDestroy();
    }

    expect(await redis.client.xLen(key)).toBe(0);
    expect((await state()).balances).toEqual([
      { address: 'a1'.repeat(20), balance: '7', block: '10' },
    ]);
  });
});
