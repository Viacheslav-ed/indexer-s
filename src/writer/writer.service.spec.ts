import { Registry } from 'prom-client';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseService } from '../database/database.service';
import { StatsService } from '../metrics/stats.service';
import { RedisService } from '../redis/redis.service';
import { RECORDS_FIELD, WriterService } from './writer.service';

interface Entry {
  id: string;
  message: Record<string, string> | null;
}

const KEY = '{1}:s:writes';

function seq(id: string): number {
  return Number(id.split('-')[0]);
}

// A stream with one consumer group, enough of XREADGROUP and XACKDEL for the
// writer.
class FakeStream {
  entries: Entry[] = [];
  delivered = new Set<string>();
  lastDelivered = 0;
  acked: string[][] = [];
  failAcks = 0;
  readErrors: string[] = [];
  groupExists = true;
  hangReads = false;
  private dropRead: ((error: Error) => void) | null = null;

  // The writer's own connection for blocking reads; closing it fails the read
  // in flight, as a closed socket does.
  reader = {
    on: jest.fn(),
    connect: jest.fn(() => Promise.resolve()),
    disconnect: jest.fn(() => {
      this.dropRead?.(new Error('Disconnects client'));
      return Promise.resolve();
    }),
    xReadGroup: (...args: Parameters<FakeStream['client']['xReadGroup']>) =>
      this.hangReads
        ? new Promise<never>((_, reject) => {
            this.dropRead = reject;
          })
        : this.client.xReadGroup(...args),
  };
  private next = 1;

  add(records: unknown) {
    const id = `${this.next++}-0`;
    this.entries.push({
      id,
      message: { [RECORDS_FIELD]: JSON.stringify(records) },
    });
    return id;
  }

  client = {
    xGroupCreate: jest.fn(() => {
      if (this.groupExists) {
        return Promise.reject(
          new Error('BUSYGROUP Consumer Group name already exists'),
        );
      }
      this.groupExists = true;
      return Promise.resolve('OK');
    }),
    xLen: jest.fn(() => Promise.resolve(this.entries.length)),
    xReadGroup: jest.fn(
      async (
        _group: string,
        _consumer: string,
        stream: { key: string; id: string },
        options: { COUNT: number; BLOCK?: number },
      ) => {
        expect(stream.key).toBe(KEY);
        const failure = this.readErrors.shift();
        if (failure) {
          throw new Error(failure);
        }
        if (!this.groupExists) {
          throw new Error('NOGROUP No such key or consumer group');
        }
        let messages: Entry[];
        if (stream.id === '>') {
          messages = this.entries
            .filter((entry) => seq(entry.id) > this.lastDelivered)
            .slice(0, options.COUNT);
          if (messages.length === 0) {
            await sleep(options.BLOCK ?? 0);
            return null;
          }
          this.lastDelivered = seq(messages[messages.length - 1].id);
          messages.forEach((entry) => this.delivered.add(entry.id));
        } else {
          messages = this.entries
            .filter(
              (entry) =>
                this.delivered.has(entry.id) && seq(entry.id) > seq(stream.id),
            )
            .slice(0, options.COUNT);
        }
        return [{ name: stream.key, messages }];
      },
    ),
    sendCommand: jest.fn((args: string[]) => {
      expect(args.slice(0, 4)).toEqual(['XACKDEL', KEY, 'writer', 'IDS']);
      if (this.failAcks > 0) {
        this.failAcks -= 1;
        return Promise.reject(new Error('connection lost'));
      }
      const ids = args.slice(5);
      this.acked.push(ids);
      this.entries = this.entries.filter((entry) => !ids.includes(entry.id));
      ids.forEach((id) => this.delivered.delete(id));
      return Promise.resolve(ids.map(() => 1));
    }),
  };
}

class FakeDatabase {
  transactions: unknown[][][] = [];
  failures = 0;

  transaction = jest.fn(
    async (work: (client: { query: jest.Mock }) => Promise<unknown>) => {
      if (this.failures > 0) {
        this.failures -= 1;
        throw new Error('database down');
      }
      const calls: unknown[][] = [];
      const result = await work({
        query: jest.fn((sql: string, params: unknown[]) => {
          calls.push([sql.trim().split('\n')[0], params]);
          return Promise.resolve({ rowCount: 1 });
        }),
      });
      this.transactions.push(calls);
      return result;
    },
  );
}

const A = `0x${'aa'.repeat(20)}`;
const B = `0x${'bb'.repeat(20)}`;

async function until(condition: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await sleep(5);
  }
}

describe('WriterService', () => {
  let stream: FakeStream;
  let database: FakeDatabase;
  let writer: WriterService;

  function start(config = { batchRecords: 100, batchMs: 20 }) {
    writer = new WriterService(
      config,
      { chainId: 1 } as never,
      {
        client: stream.client,
        openConnection: () => Promise.resolve(stream.reader),
      } as unknown as RedisService,
      database as unknown as DatabaseService,
      new Registry(),
      { register: jest.fn() } as unknown as StatsService,
    );
    return writer.onApplicationBootstrap();
  }

  beforeEach(() => {
    stream = new FakeStream();
    database = new FakeDatabase();
  });

  afterEach(async () => {
    await writer.onModuleDestroy();
  });

  it('writes a batch in one transaction and acknowledges it after the commit', async () => {
    const first = stream.add([{ type: 'address', address: A, block: 5 }]);
    const second = stream.add([
      { type: 'address', address: A, block: 6, nonce: 1 },
      { type: 'native', address: A, balance: '7', block: 6 },
    ]);

    await start();
    await until(() => stream.acked.length === 1);

    expect(database.transactions).toHaveLength(1);
    const [addresses, natives] = database.transactions[0];
    expect(addresses[1]).toEqual([1, [Buffer.alloc(20, 0xaa)], [5], [6], [1]]);
    expect(natives[1]).toEqual([1, [Buffer.alloc(20, 0xaa)], ['7'], [6]]);
    expect(stream.acked[0]).toEqual([first, second]);
    expect(writer.snapshot()).toMatchObject({ batches: 1, records: 3 });
    await until(() => writer.snapshot().queueDepth === 0);
  });

  it('writes the entries it read but never acknowledged before it reads new ones', async () => {
    const pending = stream.add([{ type: 'address', address: A, block: 1 }]);
    stream.delivered.add(pending);
    stream.lastDelivered = 1;
    const fresh = stream.add([{ type: 'address', address: B, block: 2 }]);

    await start();
    await until(() => stream.entries.length === 0);

    expect(stream.acked.flat()).toEqual([pending, fresh]);
    const firstWrite = database.transactions[0][0][1] as unknown[];
    expect((firstWrite[1] as Buffer[])[0]).toEqual(Buffer.alloc(20, 0xaa));
  });

  it('closes a batch once it holds batchRecords records, without waiting batchMs', async () => {
    for (let block = 1; block <= 3; block += 1) {
      stream.add([
        { type: 'address', address: A, block },
        { type: 'address', address: B, block },
      ]);
    }

    await start({ batchRecords: 4, batchMs: 10_000 });
    await until(() => stream.acked.length === 1, 1000);

    expect(stream.acked[0]).toHaveLength(3);
  });

  it('retries a failed write and acknowledges nothing until it commits', async () => {
    database.failures = 1;
    stream.add([{ type: 'address', address: A, block: 1 }]);

    await start();
    await until(() => database.transaction.mock.calls.length === 1);
    expect(stream.acked).toHaveLength(0);

    await until(() => stream.acked.length === 1);
    expect(database.transactions).toHaveLength(1);
    expect(writer.snapshot()).toMatchObject({ failures: 1, batches: 1 });
  });

  it('retries a failed acknowledgement without writing again', async () => {
    stream.failAcks = 1;
    stream.add([{ type: 'address', address: A, block: 1 }]);

    await start();
    await until(() => stream.acked.length === 1);

    expect(database.transactions).toHaveLength(1);
    expect(writer.snapshot()).toMatchObject({ failures: 1 });
  });

  it('drops malformed records, writes the rest and acknowledges every entry', async () => {
    const broken = stream.add('not an array');
    const mixed = stream.add([
      { type: 'address', address: A, block: 1 },
      { type: 'address', address: 'nope', block: 1 },
    ]);

    await start();
    await until(() => stream.acked.length === 1);

    expect(stream.acked[0]).toEqual([broken, mixed]);
    expect(database.transactions).toHaveLength(1);
    expect(writer.snapshot()).toMatchObject({ invalidRecords: 2, records: 1 });
  });

  it('acknowledges a batch of malformed records without a transaction', async () => {
    stream.add([{ type: 'address', address: 'nope', block: 1 }]);

    await start();
    await until(() => stream.acked.length === 1);

    expect(database.transaction).not.toHaveBeenCalled();
  });

  it('stops on module destroy while it waits for entries', async () => {
    await start();
    await sleep(30);

    await writer.onModuleDestroy();

    const reads = stream.client.xReadGroup.mock.calls.length;
    await sleep(60);
    expect(stream.client.xReadGroup.mock.calls.length).toBe(reads);
  });

  it('gives up a failing write on shutdown and leaves the entries pending', async () => {
    database.failures = Number.POSITIVE_INFINITY;
    stream.add([{ type: 'address', address: A, block: 1 }]);

    await start();
    await until(() => database.transaction.mock.calls.length === 1);
    await writer.onModuleDestroy();

    expect(stream.acked).toHaveLength(0);
    expect(stream.delivered.size).toBe(1);
  });
  it('holds a batch open for batchMs past the one-second read', async () => {
    await start({ batchRecords: 100, batchMs: 1500 });
    stream.add([{ type: 'address', address: A, block: 1 }]);

    await sleep(1200);
    expect(stream.acked).toHaveLength(0);

    await until(() => stream.acked.length === 1);
  });

  it('creates the group again after a read reports NOGROUP', async () => {
    await start();
    stream.groupExists = false;
    stream.add([{ type: 'address', address: A, block: 1 }]);

    await until(() => stream.acked.length === 1);

    expect(stream.client.xGroupCreate).toHaveBeenCalledTimes(2);
  });

  it('pauses after a failed read and goes on reading', async () => {
    stream.readErrors.push('connection lost');
    stream.add([{ type: 'address', address: A, block: 1 }]);

    await start();
    await until(() => stream.acked.length === 1);

    expect(writer.snapshot()).toMatchObject({ failures: 1, records: 1 });
  });

  it('acknowledges a pending entry that was deleted while pending', async () => {
    const pending = stream.add([]);
    stream.entries[0].message = null;
    stream.delivered.add(pending);
    stream.lastDelivered = 1;

    await start();
    await until(() => stream.acked.length === 1);

    expect(stream.acked[0]).toEqual([pending]);
    expect(writer.snapshot()).toMatchObject({ invalidRecords: 1 });
  });

  it('keeps the queue depth current while writes fail', async () => {
    database.failures = Number.POSITIVE_INFINITY;
    stream.add([{ type: 'address', address: A, block: 1 }]);

    await start();
    await until(() => database.transaction.mock.calls.length === 1);
    stream.add([{ type: 'address', address: B, block: 2 }]);

    await until(() => writer.snapshot().queueDepth === 2, 2500);
  });
  it('ends a read blocked on a dead connection by closing the reader', async () => {
    stream.hangReads = true;
    await start();
    await sleep(20);

    const startedAt = Date.now();
    await writer.onModuleDestroy();

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(stream.reader.disconnect).toHaveBeenCalledTimes(1);
  });
});
