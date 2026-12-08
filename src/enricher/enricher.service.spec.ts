import { Registry } from 'prom-client';
import { setTimeout as sleep } from 'node:timers/promises';
import { addr } from '../../test/fixtures/chain';
import { FakeState } from '../../test/fixtures/multicall';
import { type StatsService } from '../metrics/stats.service';
import { type RedisService } from '../redis/redis.service';
import { EnricherService } from './enricher.service';

const TOUCHED = '{1}:s:touched';
const BACKFILL = '{1}:s:touched:backfill';
const WRITES = '{1}:s:writes';
const TOKENS = '{1}:seen:tokens';

const ALICE = addr('alice');
const TOKEN = addr('token');

interface FakeStream {
  entries: { id: string; records: string | null }[];
  pending: Set<string>;
  lastDelivered: number;
}

const stream = (): FakeStream => ({
  entries: [],
  pending: new Set(),
  lastDelivered: 0,
});

// One consumer group on each touched stream, the writes stream, the token
// filter and MULTI: enough Redis for the enricher.
class FakeRedis {
  streams: Record<string, FakeStream> = {
    [TOUCHED]: stream(),
    [BACKFILL]: stream(),
  };
  writes: unknown[][] = [];
  filter = new Set<string>();
  failExecs = 0;
  // The stream of each read that returned entries, in order.
  reads: string[] = [];
  private next = 1;

  get touched() {
    return this.streams[TOUCHED].entries;
  }

  get pending() {
    return this.streams[TOUCHED].pending;
  }

  set lastDelivered(value: number) {
    this.streams[TOUCHED].lastDelivered = value;
  }

  add(records: unknown, key = TOUCHED) {
    return this.addRaw(JSON.stringify(records), key);
  }

  addRaw(records: string, key = TOUCHED) {
    const id = `${this.next++}-0`;
    this.streams[key].entries.push({ id, records });
    return id;
  }

  private readGroup = async (
    _group: string,
    _consumer: string,
    from: { key: string; id: string },
    options: { COUNT: number; BLOCK?: number },
  ) => {
    const target = this.streams[from.key];
    const seq = (id: string) => Number(id.split('-')[0]);
    const entries =
      from.id === '>'
        ? target.entries.filter((entry) => seq(entry.id) > target.lastDelivered)
        : target.entries.filter(
            (entry) =>
              target.pending.has(entry.id) && seq(entry.id) > seq(from.id),
          );
    const taken = entries.slice(0, options.COUNT);
    if (taken.length === 0 && options.BLOCK !== undefined) {
      // A blocking read that finds nothing waits, as Redis does.
      await sleep(5);
    }
    for (const entry of taken) {
      target.pending.add(entry.id);
      target.lastDelivered = Math.max(target.lastDelivered, seq(entry.id));
    }
    if (taken.length > 0) {
      this.reads.push(from.key);
    }
    return taken.length === 0
      ? null
      : [
          {
            name: from.key,
            messages: taken.map((entry) => ({
              id: entry.id,
              message:
                entry.records === null ? null : { records: entry.records },
            })),
          },
        ];
  };

  private run(command: Array<string | Buffer>) {
    const [name, key, ...rest] = command;
    if (name === 'XACKDEL') {
      const target = this.streams[key as string];
      const ids = rest.slice(3) as string[];
      target.entries = target.entries.filter(
        (entry) => !ids.includes(entry.id),
      );
      ids.forEach((id) => target.pending.delete(id));
      return;
    }
    if (name === 'BF.INSERT') {
      expect(key).toBe(TOKENS);
      const items = rest.slice(rest.indexOf('ITEMS') + 1) as Buffer[];
      items.forEach((item) => this.filter.add(item.toString('hex')));
      return;
    }
    throw new Error(`unexpected ${String(name)}`);
  }

  readonly client = {
    xGroupCreate: () =>
      Promise.reject(new Error('BUSYGROUP Consumer Group name already exists')),
    xLen: (key: string) => Promise.resolve(this.streams[key].entries.length),
    sendCommand: (command: Array<string | Buffer>) => {
      expect(command[0]).toBe('BF.MEXISTS');
      expect(command[1]).toBe(TOKENS);
      return Promise.resolve(
        (command.slice(2) as Buffer[]).map((item) =>
          this.filter.has(item.toString('hex')) ? 1 : 0,
        ),
      );
    },
    multi: () => {
      const ops: Array<() => void> = [];
      const tx = {
        xAdd: (key: string, _id: string, message: Record<string, string>) => {
          expect(key).toBe(WRITES);
          ops.push(() =>
            this.writes.push(JSON.parse(message.records) as unknown[]),
          );
          return tx;
        },
        addCommand: (command: Array<string | Buffer>) => {
          ops.push(() => this.run(command));
          return tx;
        },
        exec: () => {
          if (this.failExecs > 0) {
            this.failExecs -= 1;
            return Promise.reject(new Error('connection lost'));
          }
          ops.forEach((op) => op());
          return Promise.resolve([]);
        },
      };
      return tx;
    },
  };

  readonly service = {
    client: this.client,
    openConnection: () =>
      Promise.resolve({
        xReadGroup: this.readGroup,
        disconnect: () => Promise.resolve(),
      }),
  } as unknown as RedisService;
}

const services: EnricherService[] = [];

async function start(redis: FakeRedis, state: FakeState) {
  const registry = new Registry();
  const service = new EnricherService(
    { chainId: 1 } as never,
    state.rpc,
    redis.service,
    registry,
    { register: jest.fn() } as unknown as StatsService,
  );
  services.push(service);
  await service.onApplicationBootstrap();
  return { service, registry };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) {
    await sleep(10);
  }
  expect(check()).toBe(true);
}

function state() {
  const chain = new FakeState();
  chain.natives = { 5: { [ALICE]: 9n } };
  chain.tokens = {
    [TOKEN]: { balances: { 5: { [ALICE]: 2n } }, decimals: 6, symbol: 'TKN' },
  };
  return chain;
}

describe('EnricherService', () => {
  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.onModuleDestroy()));
  });

  it('puts the reads on the writes stream and deletes the touched entries', async () => {
    const redis = new FakeRedis();
    redis.add([{ type: 'native', address: ALICE, block: 5 }]);
    redis.add([{ type: 'token', address: ALICE, token: TOKEN, block: 5 }]);

    await start(redis, state());
    await until(() => redis.touched.length === 0);

    expect(redis.writes).toEqual([
      expect.arrayContaining([
        { type: 'native', address: ALICE, balance: '9', block: 5 },
        {
          type: 'token_balance',
          address: ALICE,
          token: TOKEN,
          balance: '2',
          block: 5,
        },
        {
          type: 'token',
          address: TOKEN,
          symbol: 'TKN',
          decimals: 6,
          listed: false,
        },
      ]),
    ]);
    expect(redis.filter).toEqual(new Set([TOKEN.slice(2)]));
    expect(redis.pending.size).toBe(0);
  });

  it('reads the metadata of a token only the first time', async () => {
    const redis = new FakeRedis();
    const chain = state();
    redis.add([{ type: 'token', address: ALICE, token: TOKEN, block: 5 }]);

    await start(redis, chain);
    await until(() => redis.writes.length === 1);
    redis.add([{ type: 'token', address: ALICE, token: TOKEN, block: 5 }]);
    await until(() => redis.writes.length === 2);

    expect(redis.writes[1]).toEqual([
      {
        type: 'token_balance',
        address: ALICE,
        token: TOKEN,
        balance: '2',
        block: 5,
      },
    ]);
  });

  it('reads the entries again after the providers or the commit failed', async () => {
    const redis = new FakeRedis();
    const chain = state();
    chain.throwBatches = 1;
    redis.failExecs = 1;
    redis.add([{ type: 'native', address: ALICE, block: 5 }]);

    const { registry } = await start(redis, chain);
    await until(() => redis.touched.length === 0);

    expect(redis.writes).toEqual([
      [{ type: 'native', address: ALICE, balance: '9', block: 5 }],
    ]);
    const failures = await registry
      .getSingleMetric('indexer_enricher_failures_total')
      ?.get();
    expect(failures?.values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ labels: { stage: 'enrich' }, value: 1 }),
        expect.objectContaining({ labels: { stage: 'commit' }, value: 1 }),
      ]),
    );
  });

  it('handles on start the entries a stopped enricher read but did not acknowledge', async () => {
    const redis = new FakeRedis();
    const id = redis.add([{ type: 'native', address: ALICE, block: 5 }]);
    redis.pending.add(id);
    redis.lastDelivered = 1;

    await start(redis, state());
    await until(() => redis.touched.length === 0);

    expect(redis.writes).toEqual([
      [{ type: 'native', address: ALICE, balance: '9', block: 5 }],
    ]);
  });

  it('drops malformed records and acknowledges their entries', async () => {
    const redis = new FakeRedis();
    redis.addRaw('not json');
    redis.add([
      { type: 'native', address: 'nope', block: 5 },
      { type: 'native', address: ALICE, block: 5 },
    ]);

    const { service } = await start(redis, state());
    await until(() => redis.touched.length === 0);

    expect(redis.writes).toEqual([
      [{ type: 'native', address: ALICE, balance: '9', block: 5 }],
    ]);
    expect(service.snapshot()).toMatchObject({
      invalidRecords: 2,
      records: 1,
      entries: 2,
    });
  });

  it('reads the backfill stream only while live has no entries', async () => {
    const redis = new FakeRedis();
    const BOB = addr('bob');
    const chain = state();
    chain.natives = { 5: { [ALICE]: 9n, [BOB]: 4n } };
    redis.add([{ type: 'native', address: BOB, block: 5 }], BACKFILL);
    redis.add([{ type: 'native', address: ALICE, block: 5 }]);

    const { service } = await start(redis, chain);
    await until(
      () =>
        redis.touched.length === 0 &&
        redis.streams[BACKFILL].entries.length === 0,
    );

    expect(redis.reads).toEqual([TOUCHED, BACKFILL]);
    expect(redis.writes).toEqual([
      [{ type: 'native', address: ALICE, balance: '9', block: 5 }],
      [{ type: 'native', address: BOB, balance: '4', block: 5 }],
    ]);
    expect(redis.streams[BACKFILL].pending.size).toBe(0);
    expect(service.snapshot()).toMatchObject({
      queueDepth: { live: 0, backfill: 0 },
    });
  });

  it('handles on start the backfill entries a stopped enricher left pending', async () => {
    const redis = new FakeRedis();
    const id = redis.add(
      [{ type: 'native', address: ALICE, block: 5 }],
      BACKFILL,
    );
    redis.streams[BACKFILL].pending.add(id);
    redis.streams[BACKFILL].lastDelivered = 1;

    await start(redis, state());
    await until(() => redis.streams[BACKFILL].entries.length === 0);

    expect(redis.writes).toEqual([
      [{ type: 'native', address: ALICE, balance: '9', block: 5 }],
    ]);
  });

  it('asks the pool for the head when it knows none, and reads an old block near it', async () => {
    const redis = new FakeRedis();
    const chain = state();
    chain.natives = { 5: { [ALICE]: 9n }, 136: { [ALICE]: 7n } };
    Object.assign(chain.rpc, { freshHead: () => Promise.resolve(200) });
    redis.add([{ type: 'native', address: ALICE, block: 5 }], BACKFILL);

    await start(redis, chain);
    await until(() => redis.streams[BACKFILL].entries.length === 0);

    expect(redis.writes).toEqual([
      [{ type: 'native', address: ALICE, balance: '7', block: 136 }],
    ]);
  });
});
