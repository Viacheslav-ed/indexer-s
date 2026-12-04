import { Registry } from 'prom-client';
import { WatchError } from 'redis';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  addr,
  erc20Transfer,
  forkFrom,
  type RpcBlock,
} from '../../test/fixtures/chain';
import { type StatsService } from '../metrics/stats.service';
import { type RedisService } from '../redis/redis.service';
import { SeenFilter } from '../redis/seen-filter';
import { RpcUnavailableError } from '../rpc/rpc.errors';
import { type RpcCall, type RpcService } from '../rpc/rpc.service';
import { mergeRecords, parseRecord } from '../writer/write-records';
import { type TouchedRecord } from './live-store';
import { LiveService } from './live.service';

const CHECKPOINT = '{1}:ckpt';
const HASHES = '{1}:head:hashes';
const WRITES = '{1}:s:writes';
const TOUCHED = '{1}:s:touched';

// Enough of Redis hashes, streams, the seen filter, WATCH and MULTI for the
// live store. A key's version moves on every write, as WATCH sees it.
class FakeRedis {
  readonly hashes = new Map<string, Map<string, string>>();
  readonly streams = new Map<string, string[]>();
  readonly seen = new Set<string>();
  private readonly versions = new Map<string, number>();
  // EXECs to fail before they apply anything, as a dropped connection would.
  failExecs = 0;

  hash(key: string) {
    let hash = this.hashes.get(key);
    if (!hash) {
      hash = new Map();
      this.hashes.set(key, hash);
    }
    return hash;
  }

  records<T>(key: string): T[][] {
    return (this.streams.get(key) ?? []).map(
      (entry) => JSON.parse(entry) as T[],
    );
  }

  private touch(key: string) {
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
  }

  private connection() {
    const watched = new Map<string, number>();
    const connection = {
      ...this.client,
      watch: (key: string) => {
        watched.set(key, this.versions.get(key) ?? 0);
        return Promise.resolve('OK');
      },
      unwatch: () => {
        watched.clear();
        return Promise.resolve('OK');
      },
      multi: () => this.multi(watched),
    };
    return connection;
  }

  private multi(watched: Map<string, number>) {
    const ops: Array<() => void> = [];
    const tx = {
      xAdd: (key: string, _id: string, message: Record<string, string>) => {
        ops.push(() => {
          const stream = this.streams.get(key) ?? [];
          stream.push(message.records);
          this.streams.set(key, stream);
        });
        return tx;
      },
      hSet: (key: string, field: string, value: string) => {
        ops.push(() => {
          this.hash(key).set(field, value);
          this.touch(key);
        });
        return tx;
      },
      hSetNX: (key: string, field: string, value: string) => {
        ops.push(() => {
          if (!this.hash(key).has(field)) {
            this.hash(key).set(field, value);
            this.touch(key);
          }
        });
        return tx;
      },
      hDel: (key: string, fields: string | string[]) => {
        ops.push(() => {
          [fields].flat().forEach((field) => this.hash(key).delete(field));
          this.touch(key);
        });
        return tx;
      },
      addCommand: (args: Array<string | Buffer>) => {
        expect(args.slice(0, 2)).toEqual(['BF.INSERT', '{1}:seen']);
        const items = args.slice(args.indexOf('ITEMS') + 1) as Buffer[];
        ops.push(() =>
          items.forEach((item) => this.seen.add(item.toString('hex'))),
        );
        return tx;
      },
      exec: () => {
        if (this.failExecs > 0) {
          this.failExecs -= 1;
          return Promise.reject(new Error('Socket closed unexpectedly'));
        }
        for (const [key, version] of watched) {
          if ((this.versions.get(key) ?? 0) !== version) {
            return Promise.reject(new WatchError());
          }
        }
        ops.forEach((op) => op());
        return Promise.resolve([]);
      },
    };
    return tx;
  }

  client = {
    hGet: (key: string, field: string) =>
      Promise.resolve(this.hash(key).get(field) ?? null),
    hmGet: (key: string, fields: string[]) =>
      Promise.resolve(fields.map((field) => this.hash(key).get(field) ?? null)),
    xLen: (key: string) => Promise.resolve(this.streams.get(key)?.length ?? 0),
    sendCommand: (args: Array<string | Buffer>) => {
      expect(args.slice(0, 2)).toEqual(['BF.MEXISTS', '{1}:seen']);
      return Promise.resolve(
        (args.slice(2) as Buffer[]).map((item) =>
          this.seen.has(item.toString('hex')) ? 1 : 0,
        ),
      );
    },
    executeIsolated: <T>(work: (client: unknown) => Promise<T>) =>
      work(this.connection()),
  };
}

// A chain served the way the pool serves it: by number from the canonical
// blocks, by hash from every block ever served.
class FakeChain {
  canonical = new Map<number, RpcBlock>();
  readonly known = new Map<string, RpcBlock>();
  // Receipts by number come from these blocks instead, once each.
  readonly staleReceipts = new Map<number, RpcBlock>();

  serve(blocks: RpcBlock[]) {
    for (const block of blocks) {
      this.canonical.set(Number(block.block.number), block);
      this.known.set(block.hash, block);
    }
  }

  get head() {
    return Math.max(...this.canonical.keys());
  }

  rpc = {
    freshHead: () => Promise.resolve(this.head),
    batch: (calls: RpcCall[]) =>
      Promise.resolve(calls.map((call) => this.answer(call))),
  } as unknown as RpcService;

  private answer(call: RpcCall) {
    const [ref] = call.params as [string];
    const byHash = ref.length === 66;
    const found = byHash
      ? this.known.get(ref)
      : this.canonical.get(Number(ref));
    let result: unknown = null;
    if (call.method === 'eth_getBlockReceipts') {
      const stale = byHash ? undefined : this.staleReceipts.get(Number(ref));
      this.staleReceipts.delete(Number(ref));
      result = (stale ?? found)?.receipts ?? null;
    } else {
      result = found?.block ?? null;
    }
    if (result === null && call.required) {
      return {
        ok: false,
        error: new RpcUnavailableError(`${call.method} found nothing`, []),
      };
    }
    return { ok: true, result };
  }
}

function startLive(chain: FakeChain, redis: FakeRedis, maxQueueEntries = 1000) {
  const live = new LiveService(
    { pollMs: 5, maxQueueEntries },
    { chainId: 1, wsUrl: null } as never,
    chain.rpc,
    redis as unknown as RedisService,
    new SeenFilter(redis as unknown as RedisService, { chainId: 1 } as never),
    new Registry(),
    { register: () => undefined } as unknown as StatsService,
  );
  live.onApplicationBootstrap();
  return live;
}

async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await sleep(5);
  }
}

function reached(redis: FakeRedis, block: RpcBlock) {
  const number = String(Number(block.block.number));
  return () =>
    redis.hash(CHECKPOINT).get('live') === number &&
    redis.hash(HASHES).get(number) === block.hash;
}

// The address rows the writer would hold after every write of the run.
function addressState(redis: FakeRedis) {
  const records = redis
    .records(WRITES)
    .flat()
    .map((value) => parseRecord(value));
  return new Map(
    mergeRecords(records.filter((r) => r !== null)).addresses.map((row) => [
      `0x${row.address.toString('hex')}`,
      { first: row.firstBlock, last: row.lastBlock, nonce: row.nonce },
    ]),
  );
}

function reads(redis: FakeRedis, type: TouchedRecord['type']) {
  return new Set(
    redis
      .records<TouchedRecord>(TOUCHED)
      .flat()
      .filter((record) => record.type === type)
      .map((record) =>
        record.type === 'token'
          ? `${record.address}:${record.token}@${record.block}`
          : `${record.address}@${record.block}`,
      ),
  );
}

const GENESIS = `0x${'00'.repeat(31)}01`;
const TOKEN = addr('token');
const MINER = addr('miner');

// Blocks 100..102 on both forks; 103 and 104 differ. The dropped fork mined
// by another miner and carried frank's transaction, which the new fork never
// includes; the other transactions land in blocks of the same numbers.
const common = forkFrom(GENESIS, 'common', [
  {
    number: 100,
    miner: MINER,
    txs: [
      {
        from: addr('alice'),
        to: TOKEN,
        nonce: 0,
        logs: [erc20Transfer(TOKEN, addr('alice'), addr('bob'))],
      },
    ],
  },
  {
    number: 101,
    miner: MINER,
    txs: [
      { from: addr('bob'), to: addr('carol'), nonce: 0 },
      { from: addr('alice'), to: null, nonce: 1, created: addr('contract') },
    ],
  },
  { number: 102, miner: MINER, withdrawals: [addr('dave')] },
]);
const top = common[common.length - 1].hash;

const carolToErin = {
  from: addr('carol'),
  to: TOKEN,
  nonce: 0,
  logs: [erc20Transfer(TOKEN, addr('carol'), addr('erin'))],
};
const aliceToBob = { from: addr('alice'), to: addr('bob'), nonce: 2 };

const dropped = forkFrom(top, 'old', [
  {
    number: 103,
    miner: addr('old-miner'),
    txs: [carolToErin, { from: addr('frank'), to: addr('bob'), nonce: 0 }],
  },
  { number: 104, miner: addr('old-miner'), txs: [aliceToBob] },
]);
const replacement = forkFrom(top, 'new', [
  { number: 103, miner: MINER, txs: [carolToErin] },
  { number: 104, miner: MINER, txs: [aliceToBob] },
  {
    number: 105,
    miner: MINER,
    txs: [{ from: addr('bob'), to: addr('alice'), nonce: 1 }],
  },
]);

describe('LiveService', () => {
  const running: LiveService[] = [];

  afterEach(async () => {
    await Promise.all(running.splice(0).map((live) => live.onModuleDestroy()));
  });

  function run(chain: FakeChain, redis: FakeRedis, maxQueueEntries?: number) {
    const live = startLive(chain, redis, maxQueueEntries);
    running.push(live);
    return live;
  }

  function fromCheckpoint(block: number) {
    const redis = new FakeRedis();
    redis.hash(CHECKPOINT).set('live', String(block));
    return redis;
  }

  it('reaches the state of the new chain after a reorganisation of depth 2', async () => {
    const straight = new FakeChain();
    straight.serve([...common, ...replacement]);
    const plain = fromCheckpoint(99);
    run(straight, plain);
    await until(reached(plain, replacement[2]));

    const forked = new FakeChain();
    forked.serve([...common, ...dropped]);
    const redis = fromCheckpoint(99);
    const live = run(forked, redis);
    await until(reached(redis, dropped[1]));
    forked.serve(replacement);
    await until(reached(redis, replacement[2]));

    // The same blocks, hashes and checkpoint as on the straight chain.
    expect(redis.hash(HASHES)).toEqual(plain.hash(HASHES));
    expect(redis.hash(CHECKPOINT).get('live')).toBe('105');

    // The same address rows, but for the two addresses only the dropped
    // blocks had: their record stays until their next activity, as the plan
    // says for stage 3.
    const state = addressState(redis);
    const onlyDropped = [addr('frank'), addr('old-miner')];
    for (const address of onlyDropped) {
      expect(state.get(address)).toMatchObject({ first: 103 });
      state.delete(address);
    }
    expect(state).toEqual(addressState(plain));

    // Every balance read of the straight chain, and the balances the dropped
    // blocks touched read again at block 105.
    for (const type of ['native', 'token'] as const) {
      const got = reads(redis, type);
      reads(plain, type).forEach((read) => expect(got).toContain(read));
    }
    for (const address of [
      addr('carol'),
      addr('frank'),
      addr('bob'),
      addr('alice'),
      addr('old-miner'),
      TOKEN,
    ]) {
      expect(reads(redis, 'native')).toContain(`${address}@105`);
    }
    expect(reads(redis, 'token')).toContain(`${addr('erin')}:${TOKEN}@105`);
    expect(reads(redis, 'token')).toContain(`${addr('carol')}:${TOKEN}@105`);

    // New addresses: those of the straight chain, and the two of the dropped
    // blocks.
    const fresh = (r: FakeRedis) =>
      new Set([...reads(r, 'new')].map((read) => read.split('@')[0]));
    expect(fresh(redis)).toEqual(new Set([...fresh(plain), ...onlyDropped]));
    // The new addresses of the dropped blocks are asked for again at 105, so
    // no snapshot of the dropped chain stays.
    for (const address of onlyDropped) {
      expect(reads(redis, 'new')).toContain(`${address}@105`);
    }

    expect(live.snapshot()).toMatchObject({ reorgs: 1, droppedBlocks: 2 });
  });

  it('keeps the new addresses of a block whose commit failed', async () => {
    const chain = new FakeChain();
    chain.serve(common);
    const redis = fromCheckpoint(99);
    redis.failExecs = 1;
    const live = run(chain, redis);

    await until(reached(redis, common[2]));

    expect(live.snapshot().failures).toBe(1);
    const fresh = [...reads(redis, 'new')];
    expect(fresh).toContain(`${addr('alice')}@100`);
    expect(fresh).toContain(`${MINER}@100`);
  });

  it('finishes a reorganisation after a restart between the rollback and the new branch', async () => {
    const straight = new FakeChain();
    straight.serve([...common, ...replacement]);
    const plain = fromCheckpoint(99);
    run(straight, plain);
    await until(reached(plain, replacement[2]));

    const forked = new FakeChain();
    forked.serve([...common, ...dropped]);
    const redis = fromCheckpoint(99);
    const first = run(forked, redis);
    await until(reached(redis, dropped[1]));
    await first.onModuleDestroy();
    running.splice(running.indexOf(first), 1);

    // The rollback commits, then the process dies before the new branch:
    // the next commit fails and nothing else runs.
    forked.serve(replacement);
    const live = new LiveService(
      { pollMs: 5, maxQueueEntries: 1000 },
      { chainId: 1, wsUrl: null } as never,
      forked.rpc,
      redis as unknown as RedisService,
      new SeenFilter(redis as unknown as RedisService, { chainId: 1 } as never),
      new Registry(),
      { register: () => undefined } as unknown as StatsService,
    );
    const store = (
      live as unknown as { store: { commit: () => Promise<void> } }
    ).store;
    store.commit = () => Promise.reject(new Error('killed'));
    live.onApplicationBootstrap();
    await until(() => redis.hash(CHECKPOINT).get('live') === '102');
    await live.onModuleDestroy();

    run(forked, redis);
    await until(reached(redis, replacement[2]));

    expect(redis.hash(HASHES)).toEqual(plain.hash(HASHES));
    const state = addressState(redis);
    state.delete(addr('frank'));
    state.delete(addr('old-miner'));
    expect(state).toEqual(addressState(plain));
  });

  it('publishes each block once with two live processes on one chain', async () => {
    const chain = new FakeChain();
    chain.serve([...common, ...replacement]);
    const redis = fromCheckpoint(99);
    const one = run(chain, redis);
    const two = run(chain, redis);

    await until(reached(redis, replacement[2]));

    expect(redis.records(WRITES)).toHaveLength(6);
    expect(redis.hash(HASHES).size).toBe(6);
    expect(one.snapshot().blocks + two.snapshot().blocks).toBe(6);
  });

  it('starts at the head when there is no checkpoint', async () => {
    const chain = new FakeChain();
    chain.serve([...common]);
    const redis = new FakeRedis();
    run(chain, redis);

    await until(reached(redis, common[2]));

    expect([...redis.hash(HASHES).keys()]).toEqual(['102']);
    expect(redis.hash(CHECKPOINT).get('live:start')).toBe('102');
  });

  it('undoes what it can of a reorganisation below its first block', async () => {
    const chain = new FakeChain();
    chain.serve([...common, ...dropped.slice(0, 1)]);
    const redis = new FakeRedis();
    const live = run(chain, redis);
    await until(reached(redis, dropped[0]));

    chain.serve(replacement.slice(0, 2));
    await until(reached(redis, replacement[1]));

    expect(live.snapshot()).toMatchObject({ reorgs: 1, droppedBlocks: 1 });
    expect(redis.hash(HASHES).get('103')).toBe(replacement[0].hash);
  });

  it('fetches the receipts again by hash when they came from another fork', async () => {
    const chain = new FakeChain();
    chain.serve(common);
    chain.staleReceipts.set(
      101,
      forkFrom(common[0].hash, 'other', [
        {
          number: 101,
          miner: MINER,
          txs: [{ from: addr('zed'), to: null, nonce: 0 }],
        },
      ])[0],
    );
    const redis = fromCheckpoint(99);
    run(chain, redis);

    await until(reached(redis, common[2]));

    expect(addressState(redis).has(addr('zed'))).toBe(false);
    expect(addressState(redis).get(addr('contract'))).toMatchObject({
      first: 101,
    });
  });

  it('waits while an output stream is full', async () => {
    const chain = new FakeChain();
    chain.serve(common);
    const redis = fromCheckpoint(99);
    redis.streams.set(WRITES, ['[]', '[]']);
    const live = run(chain, redis, 2);

    await until(() => live.snapshot().waitingForQueue);
    expect(redis.hash(CHECKPOINT).get('live')).toBe('99');

    redis.streams.set(WRITES, []);
    await until(reached(redis, common[2]));
    expect(live.snapshot().waitingForQueue).toBe(false);
  });
});
