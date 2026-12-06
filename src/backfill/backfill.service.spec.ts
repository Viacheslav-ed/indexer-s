import { Registry } from 'prom-client';
import { WatchError } from 'redis';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { addr, rpcBlock, type RpcBlock } from '../../test/fixtures/chain';
import { WINDOW } from '../live/live-store';
import { type StatsService } from '../metrics/stats.service';
import { type RedisService } from '../redis/redis.service';
import { SeenFilter } from '../redis/seen-filter';
import { RpcRequestError } from '../rpc/rpc.errors';
import { type RpcCall, type RpcService } from '../rpc/rpc.service';
import { BackfillStore, CLAIM_IDLE_MS } from './backfill-store';
import { BackfillService } from './backfill.service';

const RANGES = '{1}:backfill:ranges';
const WRITES = '{1}:s:writes';
const TOUCHED = '{1}:s:touched:backfill';
const END = '{1}:backfill:end';
const CKPT = '{1}:ckpt';
const SEEN = '{1}:seen';
const LIMIT = 1000;

const PARENT = `0x${'11'.repeat(32)}`;

interface Entry {
  id: string;
  message: Record<string, string>;
}

const seq = (id: string) => Number(id.split('-')[0]);

// The ranges stream with its group, the two output streams, the end key
// under WATCH, the checkpoints and the seen filter: enough Redis for the
// backfill. Time stands still unless a test moves `now`.
class FakeRedis {
  ranges: Entry[] = [];
  // Pending ranges: the consumer that holds each and when it got it.
  pending = new Map<string, { consumer: string; at: number }>();
  delivered = 0;
  now = 0;
  writes: unknown[][] = [];
  touched: unknown[][] = [];
  extraWrites = 0;
  extraTouched = 0;
  seen = new Set<string>();
  strings = new Map<string, string>();
  ckpt = new Map<string, string>();
  acked: string[] = [];
  // Commits that fail before Redis runs them.
  failCommits = 0;
  watchFailures = 0;
  // Holds every EXEC under WATCH until released.
  execGate: Promise<void> | null = null;
  watches = 0;
  groupsCreated = 0;
  // Reads that fail as on a Redis that lost the group.
  noGroup = 0;
  unexpected: string[] = [];
  private versions = new Map<string, number>();
  private next = 1;

  private bump(key: string) {
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
  }

  private check(ok: boolean, what: string) {
    if (!ok) {
      this.unexpected.push(what);
    }
  }

  private deliver(entry: Entry, consumer: string) {
    this.pending.set(entry.id, { consumer, at: this.now });
    return entry;
  }

  private command(command: Array<string | Buffer>) {
    const [name, key, ...rest] = command;
    if (name === 'XACKDEL') {
      this.check(key === RANGES, `XACKDEL ${String(key)}`);
      const ids = rest.slice(3) as string[];
      this.acked.push(...ids);
      this.ranges = this.ranges.filter((entry) => !ids.includes(entry.id));
      ids.forEach((id) => this.pending.delete(id));
      return;
    }
    if (name === 'BF.INSERT') {
      this.check(key === SEEN, `BF.INSERT ${String(key)}`);
      const items = rest.slice(rest.indexOf('ITEMS') + 1) as Buffer[];
      items.forEach((item) => this.seen.add(item.toString('hex')));
      return;
    }
    if (name === 'BF.MEXISTS') {
      this.check(key === SEEN, `BF.MEXISTS ${String(key)}`);
      return (rest as Buffer[]).map((item) =>
        this.seen.has(item.toString('hex')) ? 1 : 0,
      );
    }
    this.unexpected.push(String(name));
  }

  private multi(watched?: Map<string, number>) {
    const ops: Array<() => void> = [];
    let commit = false;
    const tx = {
      xAdd: (key: string, _id: string, message: Record<string, string>) => {
        ops.push(() => {
          if (key === RANGES) {
            this.ranges.push({ id: `${this.next++}-0`, message });
            return;
          }
          this.check(key === WRITES || key === TOUCHED, `XADD ${key}`);
          const records = JSON.parse(message.records) as unknown[];
          (key === WRITES ? this.writes : this.touched).push(records);
        });
        return tx;
      },
      set: (key: string, value: string) => {
        ops.push(() => {
          this.strings.set(key, value);
          this.bump(key);
        });
        return tx;
      },
      addCommand: (command: Array<string | Buffer>) => {
        commit ||= command[0] === 'XACKDEL';
        ops.push(() => this.command(command));
        return tx;
      },
      exec: async () => {
        if (watched && this.execGate) {
          await this.execGate;
        }
        if (commit && this.failCommits > 0) {
          this.failCommits -= 1;
          throw new Error('connection lost');
        }
        for (const [key, version] of watched ?? []) {
          if ((this.versions.get(key) ?? 0) !== version) {
            this.watchFailures += 1;
            throw new WatchError();
          }
        }
        ops.forEach((op) => op());
        return [];
      },
    };
    return tx;
  }

  readonly client = {
    xGroupCreate: () => {
      this.groupsCreated += 1;
      return Promise.resolve('OK');
    },
    get: (key: string) => Promise.resolve(this.strings.get(key) ?? null),
    hGet: (key: string, field: string) => {
      this.check(key === CKPT, `HGET ${key}`);
      return Promise.resolve(this.ckpt.get(field));
    },
    xLen: (key: string) =>
      Promise.resolve(
        key === RANGES
          ? this.ranges.length
          : key === WRITES
            ? this.writes.length + this.extraWrites
            : this.touched.length + this.extraTouched,
      ),
    sendCommand: (command: Array<string | Buffer>) =>
      Promise.resolve(this.command(command)),
    multi: () => this.multi(),
    executeIsolated: <T>(fn: (client: unknown) => Promise<T>) => {
      const watched = new Map<string, number>();
      return fn({
        watch: (key: string) => {
          this.watches += 1;
          watched.set(key, this.versions.get(key) ?? 0);
          return Promise.resolve('OK');
        },
        unwatch: () => Promise.resolve('OK'),
        get: this.client.get,
        hGet: this.client.hGet,
        multi: () => this.multi(watched),
      });
    },
    // As Redis does: from `start`, the first COUNT pending entries idle for
    // `minIdle` or more go to `consumer`; the cursor goes on after the last
    // entry looked at, or back to 0-0 at the end of the list.
    xAutoClaim: (
      key: string,
      _group: string,
      consumer: string,
      minIdle: number,
      start: string,
      options: { COUNT: number },
    ) => {
      this.check(key === RANGES, `XAUTOCLAIM ${key}`);
      const listed = this.ranges.filter(
        (entry) => this.pending.has(entry.id) && seq(entry.id) >= seq(start),
      );
      const messages: Entry[] = [];
      let last = -1;
      for (const [i, entry] of listed.entries()) {
        if (messages.length === options.COUNT) {
          break;
        }
        last = i;
        const held = this.pending.get(entry.id);
        if (held && this.now - held.at >= minIdle) {
          messages.push(this.deliver(entry, consumer));
        }
      }
      const after = listed[last + 1];
      return Promise.resolve({ nextId: after ? after.id : '0-0', messages });
    },
    // '>' gives the next new range; an id gives the consumer's own pending
    // ranges after it.
    xReadGroup: (
      _group: string,
      consumer: string,
      from: { key: string; id: string },
      options: { COUNT: number },
    ) => {
      this.check(from.key === RANGES, `XREADGROUP ${from.key}`);
      if (this.noGroup > 0) {
        this.noGroup -= 1;
        return Promise.reject(
          new Error('NOGROUP No such key or consumer group'),
        );
      }
      const entries =
        from.id === '>'
          ? this.ranges.filter((entry) => seq(entry.id) > this.delivered)
          : this.ranges.filter(
              (entry) =>
                this.pending.get(entry.id)?.consumer === consumer &&
                seq(entry.id) > seq(from.id),
            );
      const taken = entries.slice(0, options.COUNT).map((entry) => {
        if (from.id === '>') {
          this.delivered = seq(entry.id);
          return this.deliver(entry, consumer);
        }
        return entry;
      });
      return Promise.resolve(
        taken.length === 0 ? null : [{ name: RANGES, messages: taken }],
      );
    },
  };

  readonly service = { client: this.client } as unknown as RedisService;

  filter() {
    return new SeenFilter(this.service, { chainId: 1 } as never);
  }
}

// `refused`: blocks whose receipts every provider refuses, a failure the
// scan does not retry.
function fakeRpc(
  blocks: Map<number, RpcBlock>,
  refused = new Set<number>(),
  head: number | null = 10_000,
) {
  return {
    knownHead: () => head,
    batch: (calls: RpcCall[]) =>
      Promise.resolve(
        calls.map((call) => {
          const number = Number(call.params[0]);
          const block = blocks.get(number);
          if (call.method === 'eth_getBlockReceipts' && refused.has(number)) {
            return {
              ok: false,
              error: new RpcRequestError(-32000, 'response too large'),
            };
          }
          return {
            ok: true,
            result:
              call.method === 'eth_getBlockByNumber'
                ? block?.header
                : block?.receipts,
          };
        }),
      ),
  } as unknown as RpcService;
}

// Block n: transfers from one of seven senders to addresses of its own.
function chain(count: number, transfers = 1) {
  const blocks = new Map<number, RpcBlock>();
  for (let n = 0; n < count; n++) {
    blocks.set(
      n,
      rpcBlock({
        number: n,
        fork: 'main',
        parentHash: PARENT,
        miner: addr('miner'),
        txs: Array.from({ length: transfers }, (_, i) => ({
          from: addr(`sender${n % 7}`),
          to: addr(i === 0 ? `to${n}` : `to${n}:${i}`),
          nonce: n * transfers + i,
        })),
      }),
    );
  }
  return blocks;
}

const services: BackfillService[] = [];

const registries = new Map<BackfillService, Registry>();

async function start(redis: FakeRedis, rpc: RpcService) {
  const registry = new Registry();
  const service = new BackfillService(
    { maxQueueEntries: LIMIT, pollMs: 10 },
    { chainId: 1 } as never,
    rpc,
    redis.service,
    redis.filter(),
    registry,
    { register: jest.fn() } as unknown as StatsService,
  );
  registries.set(service, registry);
  services.push(service);
  await service.onApplicationBootstrap();
  return service;
}

async function until(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) {
    await sleep(10);
  }
  expect(check()).toBe(true);
}

type AddressRecord = { type: 'address'; address: string; block: number };
type NewRecord = { type: 'new'; address: string; block: number };

function spans(records: AddressRecord[]) {
  const span = new Map<string, { first: number; last: number }>();
  for (const { address, block } of records) {
    const known = span.get(address);
    span.set(address, {
      first: Math.min(known?.first ?? block, block),
      last: Math.max(known?.last ?? block, block),
    });
  }
  return span;
}

describe('BackfillService', () => {
  let redis: FakeRedis;

  beforeEach(() => {
    redis = new FakeRedis();
  });

  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.onModuleDestroy()));
    expect(redis.unexpected).toEqual([]);
  });

  it('reaches block 0 after a failed range and a restart, with no gap and no duplicate', async () => {
    const blocks = chain(2500);
    redis.ckpt.set('live:start', '2500');
    const refused = new Set([1200]);

    const first = await start(redis, fakeRpc(blocks, refused));
    // The range 500..1499 fails and waits; the others are done.
    await until(() => redis.acked.length === 2);
    expect(first.snapshot()).toMatchObject({ failures: 1, ranges: 2 });
    await first.onModuleDestroy();
    expect(redis.ranges).toHaveLength(1);
    expect([...redis.pending.values()]).toEqual([
      { consumer: hostname(), at: 0 },
    ]);

    // The restarted process takes its own range back without waiting.
    refused.clear();
    const second = await start(redis, fakeRpc(blocks, refused));
    await until(() => redis.ranges.length === 0);

    expect(redis.acked).toHaveLength(3);
    const expected = new Map<string, { first: number; last: number }>();
    for (let n = 0; n < 2500; n++) {
      for (const address of [
        addr('miner'),
        addr(`sender${n % 7}`),
        addr(`to${n}`),
      ]) {
        const known = expected.get(address);
        expected.set(address, {
          first: Math.min(known?.first ?? n, n),
          last: Math.max(known?.last ?? n, n),
        });
      }
    }
    expect(spans(redis.writes.flat() as AddressRecord[])).toEqual(expected);

    // Each address is new once, in the newest range it is active in.
    const fresh = redis.touched.flat() as NewRecord[];
    expect(fresh).toHaveLength(expected.size);
    expect(new Set(fresh.map((record) => record.address)).size).toBe(
      expected.size,
    );
    expect(fresh).toContainEqual({
      type: 'new',
      address: addr('miner'),
      block: 2499,
    });
    expect(redis.seen.size).toBe(expected.size);

    await until(() => second.snapshot().finished);
    expect(second.snapshot()).toMatchObject({
      end: 2500,
      remainingBlocks: 0,
      percent: 100,
      etaSeconds: 0,
    });
    const metrics = await registries.get(second)?.getMetricsAsJSON();
    const value = (name: string) =>
      metrics?.find((metric) => metric.name === name)?.values[0]?.value;
    expect(value('indexer_backfill_remaining_blocks')).toBe(0);
    expect(value('indexer_backfill_progress_ratio')).toBe(1);
    expect(value('indexer_backfill_eta_seconds')).toBe(0);
    expect(value('indexer_backfill_blocks_per_second')).toBeGreaterThan(0);
  });

  it('creates the group again when Redis lost it', async () => {
    redis.ckpt.set('live:start', '10');
    redis.noGroup = 1;

    const service = await start(redis, fakeRpc(chain(10)));
    await until(() => redis.acked.length === 1);

    expect(redis.groupsCreated).toBe(2);
    expect(service.snapshot()).toMatchObject({ failures: 1, ranges: 1 });
  });

  it('leaves a range whose commit failed pending, with nothing written, and does it after the claim time', async () => {
    redis.ckpt.set('live:start', '10');
    redis.failCommits = 1;

    const service = await start(redis, fakeRpc(chain(10)));
    await until(() => service.snapshot().failures === 1);
    await sleep(30);

    expect(redis.pending.size).toBe(1);
    expect(redis.writes).toEqual([]);
    expect(redis.touched).toEqual([]);
    expect(redis.seen.size).toBe(0);

    redis.now += CLAIM_IDLE_MS;
    await until(() => redis.ranges.length === 0);

    // The miner, seven senders and ten recipients; the miner and three
    // senders are active twice.
    expect(redis.writes.flat()).toHaveLength(18 + 4);
    expect(redis.touched.flat()).toHaveLength(18);
    expect(redis.seen.size).toBe(18);
  });

  it('publishes the ranges once when two processes race', async () => {
    redis.ckpt.set('live:start', '2500');
    let release = () => {};
    redis.execGate = new Promise((resolve) => {
      release = resolve;
    });
    const stores = [1, 2].map(
      (n) => new BackfillStore(redis.service, redis.filter(), 1, `worker${n}`),
    );

    const published = Promise.all(
      stores.map((store) => store.publish(2500 + WINDOW)),
    );
    await until(() => redis.watches === 2);
    release();

    expect(await published).toEqual([2500, 2500]);
    expect(redis.watchFailures).toBe(1);
    expect(redis.ranges.map((entry) => entry.message)).toEqual([
      { from: '1500', to: '2499' },
      { from: '500', to: '1499' },
      { from: '0', to: '499' },
    ]);
  });

  it('takes over a range only after it idles for the claim time', async () => {
    redis.ranges.push(
      { id: '1-0', message: { from: '0', to: '9' } },
      { id: '2-0', message: { from: '10', to: '19' } },
    );
    redis.delivered = 2;
    redis.pending.set('1-0', { consumer: 'dead', at: 0 });
    redis.pending.set('2-0', { consumer: 'dead', at: 5 });
    const store = new BackfillStore(redis.service, redis.filter(), 1, 'me');

    redis.now = CLAIM_IDLE_MS - 1;
    expect(await store.take()).toBeNull();

    redis.now = CLAIM_IDLE_MS + 4;
    expect(await store.take()).toEqual({
      id: '1-0',
      range: { from: 0, to: 9 },
    });
    // The cursor went on past the claimed range and wrapped at the end.
    expect(await store.take()).toBeNull();
    redis.now = CLAIM_IDLE_MS + 5;
    expect(await store.take()).toEqual({
      id: '2-0',
      range: { from: 10, to: 19 },
    });
    expect(redis.pending.get('2-0')?.consumer).toBe('me');
  });

  it("waits for live's first block to be a window below the head", async () => {
    const blocks = chain(10);
    redis.ckpt.set('live:start', '10');

    const early = await start(
      redis,
      fakeRpc(blocks, new Set(), 10 + WINDOW - 1),
    );
    await until(() => early.snapshot().waiting === 'live');
    expect(redis.strings.has(END)).toBe(false);
    await early.onModuleDestroy();

    await start(redis, fakeRpc(blocks, new Set(), 10 + WINDOW));
    await until(() => redis.acked.length === 1);
    expect(redis.strings.get(END)).toBe('10');
  });

  it('waits for live to process its first block', async () => {
    const service = await start(redis, fakeRpc(chain(0)));
    await until(() => service.snapshot().waiting === 'live');

    expect(redis.ranges).toHaveLength(0);
    expect(redis.strings.has(END)).toBe(false);
  });

  it.each([
    ['the writes stream holds half the live limit', LIMIT / 2, 0],
    ['its touched stream holds the live limit', 0, LIMIT],
  ])('waits while %s, then goes on', async (_name, writes, touched) => {
    redis.ckpt.set('live:start', '10');
    redis.extraWrites = writes;
    redis.extraTouched = touched;

    const service = await start(redis, fakeRpc(chain(10)));
    await until(() => service.snapshot().waiting === 'queue');
    expect(redis.pending.size).toBe(0);

    redis.extraWrites = 0;
    redis.extraTouched = 0;
    await until(() => redis.ranges.length === 0);
    expect(service.snapshot().waiting).toBeNull();
  });

  it('holds a scanned range until the writes stream has room for it', async () => {
    redis.ckpt.set('live:start', '10');
    // Room for one entry, and the range makes two.
    redis.extraWrites = LIMIT / 2 - 1;

    const service = await start(redis, fakeRpc(chain(10, 101)));
    await until(() => service.snapshot().waiting === 'queue');
    expect(redis.pending.size).toBe(1);
    expect(redis.writes).toEqual([]);

    redis.extraWrites = 0;
    await until(() => redis.ranges.length === 0);
  });

  it.each([
    ['backwards', { from: '5', to: '2' }],
    ['longer than a range', { from: '0', to: '1000' }],
    ['not a number', { from: 'x', to: '2' }],
  ])('drops a range entry that is %s', async (_name, message) => {
    redis.strings.set(END, '0');
    redis.ranges.push({ id: '1-0', message });

    const service = await start(redis, fakeRpc(chain(0)));
    await until(() => redis.ranges.length === 0);

    expect(service.snapshot()).toMatchObject({ droppedRanges: 1 });
    expect(redis.writes).toEqual([]);
  });
});
