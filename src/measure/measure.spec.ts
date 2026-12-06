import {
  addr,
  erc20Transfer,
  rpcBlock,
  type RpcBlock,
} from '../../test/fixtures/chain';
import { RANGE_BLOCKS } from '../backfill/backfill-store';
import { RETRY_WAITS_MS } from '../backfill/scan';
import { WINDOW } from '../live/live-store';
import { FETCH_AHEAD } from '../live/live.service';
import { RpcUnavailableError } from '../rpc/rpc.errors';
import { type RpcCall, type RpcService } from '../rpc/rpc.service';
import { type MergedBatch } from '../writer/write-records';
import { measure, parseOptions, UsageError } from './measure';

jest.mock('node:timers/promises', () =>
  jest.requireActual<object>('../../test/fixtures/timers'),
);

const PARENT = `0x${'11'.repeat(32)}`;

// Block n: alice pays shop<n>, and every third block moves a token to bob.
function chain(from: number, to: number) {
  const blocks = new Map<number, RpcBlock>();
  for (let n = from; n <= to; n++) {
    blocks.set(
      n,
      rpcBlock({
        number: n,
        fork: 'main',
        parentHash: PARENT,
        miner: addr('miner'),
        txs: [
          {
            from: addr('alice'),
            to: addr(`shop${n}`),
            nonce: n,
            logs:
              n % 3 === 0
                ? [erc20Transfer(addr('token'), addr('alice'), addr('bob'))]
                : [],
          },
        ],
      }),
    );
  }
  return blocks;
}

function fakeRpc(
  blocks: Map<number, RpcBlock>,
  head = Math.max(...blocks.keys()) + WINDOW,
) {
  const asked: number[] = [];
  const rpc = {
    freshHead: () => Promise.resolve(head),
    batch: (calls: RpcCall[]) =>
      Promise.resolve(
        calls.map((call) => {
          const [tag, full] = call.params as [string, boolean | undefined];
          const block = blocks.get(Number(tag));
          if (!block) {
            return {
              ok: false,
              error: new RpcUnavailableError(`no block ${tag}`, []),
            };
          }
          if (call.method === 'eth_getBlockReceipts') {
            return { ok: true, result: block.receipts };
          }
          asked.push(Number(tag));
          return { ok: true, result: full ? block.block : block.header };
        }),
      ),
  } as unknown as RpcService;
  return { rpc, asked };
}

function fakeWriter() {
  const batches: MergedBatch[] = [];
  const write = (batch: MergedBatch) => {
    batches.push(batch);
    return Promise.resolve({
      addresses: batch.addresses.length,
      natives: 0,
      tokenBalances: 0,
      snapshots: 0,
      tokens: 0,
    });
  };
  return { batches, write };
}

const hex = (buffer: Buffer) => `0x${buffer.toString('hex')}`;
const log = () => undefined;

describe('parseOptions', () => {
  it('reads the mode and the range', () => {
    expect(
      parseOptions(['--mode', 'live', '--from', '10', '--to', '20']),
    ).toEqual({ mode: 'live', from: 10, to: 20 });
    expect(parseOptions(['--mode=backfill', '--from=5', '--to=5'])).toEqual({
      mode: 'backfill',
      from: 5,
      to: 5,
    });
  });

  it.each([
    [[]],
    [['--mode', 'all', '--from', '1', '--to', '2']],
    [['--mode', 'live', '--from', '3', '--to', '2']],
    [['--mode', 'live', '--from', '-1', '--to', '2']],
    [['--mode', 'live', '--from', '1.5', '--to', '2']],
    [['--mode', 'live', '--from', '1', '--to', '1e3']],
    [['--mode', 'live', '--from', '1']],
    [['--mode', 'live', '--from', '1', '--to', '2', '--fast']],
    [['--mode', 'live', '--from', '1', '--to', '2', 'extra']],
  ])('refuses %j', (args) => {
    expect(() => parseOptions(args)).toThrow(UsageError);
  });
});

describe('measure', () => {
  it('reads live blocks in steps of FETCH_AHEAD and writes their records', async () => {
    const from = 100;
    const to = from + FETCH_AHEAD * 2 + 3;
    const { rpc, asked } = fakeRpc(chain(from, to));
    const { batches, write } = fakeWriter();

    const report = await measure(
      { rpc, write, batchRecords: 7, log },
      { mode: 'live', from, to },
    );

    const count = to - from + 1;
    expect(asked.sort((a, b) => a - b)).toEqual(
      Array.from({ length: count }, (_, i) => from + i),
    );
    expect(report).toMatchObject({
      mode: 'live',
      blocks: count,
      transactions: count,
      logs: Array.from({ length: count }, (_, i) => from + i).filter(
        (n) => n % 3 === 0,
      ).length,
      writeBatches: batches.length,
    });
    // Per block: alice, the shop, the miner, and bob on token blocks.
    expect(report.records).toBe(3 * count + report.logs);
    const written = new Set(
      batches.flatMap((batch) =>
        batch.addresses.map((row) => hex(row.address)),
      ),
    );
    expect(written.has(addr(`shop${to}`))).toBe(true);
    const alice = batches
      .flatMap((batch) => batch.addresses)
      .filter((row) => hex(row.address) === addr('alice'));
    expect(Math.max(...alice.map((row) => row.lastBlock))).toBe(to);
    expect(Math.max(...alice.map((row) => row.nonce ?? 0))).toBe(to + 1);
  });

  it('writes no batch above batchRecords records', async () => {
    const { rpc } = fakeRpc(chain(0, 30));
    const sizes: number[] = [];
    const { write } = fakeWriter();

    const report = await measure(
      {
        rpc,
        write: (batch) => {
          sizes.push(batch.addresses.length);
          return write(batch);
        },
        batchRecords: 5,
        log,
      },
      { mode: 'live', from: 0, to: 30 },
    );

    expect(Math.max(...sizes)).toBeLessThanOrEqual(5);
    expect(report.writeBatches).toBe(Math.ceil(report.records / 5));
  });

  it('scans backfill ranges of RANGE_BLOCKS and writes each address at its first and last block', async () => {
    // Ranges start at `from`: here from..from+999 and the ten blocks after.
    const from = 5;
    const to = from + RANGE_BLOCKS + 9;
    const { rpc, asked } = fakeRpc(chain(from, to));
    const { batches, write } = fakeWriter();

    const report = await measure(
      { rpc, write, batchRecords: 1000, log },
      { mode: 'backfill', from, to },
    );

    expect(asked.sort((a, b) => a - b)).toEqual(
      Array.from({ length: to - from + 1 }, (_, i) => from + i),
    );
    expect(report.blocks).toBe(to - from + 1);
    const rows = batches.flatMap((batch) => batch.addresses);
    const alice = rows.filter((row) => hex(row.address) === addr('alice'));
    expect(Math.min(...alice.map((row) => row.firstBlock))).toBe(from);
    expect(Math.max(...alice.map((row) => row.lastBlock))).toBe(to);
    // Two ranges: alice, the miner and bob at both ends of each, and one
    // record per shop.
    expect(report.records).toBe(2 * 2 * 3 + (to - from + 1));
  });

  it('splits the time into RPC wait, CPU and writes', async () => {
    const { rpc } = fakeRpc(chain(0, 9));
    const { write } = fakeWriter();

    const report = await measure(
      {
        rpc,
        write: async (batch) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return write(batch);
        },
        batchRecords: 1000,
        log,
      },
      { mode: 'live', from: 0, to: 9 },
    );

    const { split } = report;
    expect(split.writeSeconds).toBeGreaterThanOrEqual(0.015);
    const parts = split.rpcWaitSeconds + split.cpuSeconds + split.writeSeconds;
    expect(parts).toBeLessThanOrEqual(report.seconds + 0.002);
    expect(report.blocksPerSecond).toBeGreaterThan(0);
  });

  it('refuses a range that reaches into the last WINDOW blocks', async () => {
    const { rpc, asked } = fakeRpc(chain(0, 9), 9 + WINDOW - 1);
    const { batches, write } = fakeWriter();

    await expect(
      measure(
        { rpc, write, batchRecords: 1000, log },
        { mode: 'live', from: 0, to: 9 },
      ),
    ).rejects.toThrow(UsageError);
    expect(asked).toEqual([]);
    expect(batches).toEqual([]);
  });

  it('fails, not as a usage error, when no provider reports the head', async () => {
    const { rpc } = fakeRpc(chain(0, 9));
    (rpc as { freshHead: () => Promise<number | null> }).freshHead = () =>
      Promise.resolve(null);
    const { write } = fakeWriter();

    const run = measure(
      { rpc, write, batchRecords: 1000, log },
      { mode: 'live', from: 0, to: 9 },
    );
    await expect(run).rejects.toThrow('No RPC provider reported the head');
    await expect(run).rejects.not.toBeInstanceOf(UsageError);
  });

  it('logs progress every RANGE_BLOCKS blocks and at the end', async () => {
    const to = RANGE_BLOCKS * 2 + 4;
    const { rpc } = fakeRpc(chain(0, to));
    const { write } = fakeWriter();
    const lines: string[] = [];

    await measure(
      { rpc, write, batchRecords: 1000, log: (line) => lines.push(line) },
      { mode: 'backfill', from: 0, to },
    );

    expect(lines.map((line) => line.split(':')[0])).toEqual([
      `Block ${RANGE_BLOCKS - 1}`,
      `Block ${RANGE_BLOCKS * 2 - 1}`,
      `Block ${to}`,
    ]);
  });

  it('takes a range of more records than one call can spread', async () => {
    const shops = 250_000;
    const blocks = new Map([
      [
        0,
        rpcBlock({
          number: 0,
          fork: 'main',
          parentHash: PARENT,
          miner: addr('miner'),
          txs: Array.from({ length: shops }, (_, i) => ({
            from: addr('alice'),
            to: `0x${(i + 1).toString(16).padStart(40, '0')}`,
            nonce: i,
          })),
        }),
      ],
    ]);
    const { rpc } = fakeRpc(blocks);
    const { write } = fakeWriter();

    const report = await measure(
      { rpc, write, batchRecords: 5000, log },
      { mode: 'backfill', from: 0, to: 0 },
    );

    expect(report.records).toBe(shops + 2);
    expect(report.writeBatches).toBe(Math.ceil((shops + 2) / 5000));
  });

  it('stops at a block no provider serves', async () => {
    jest.useFakeTimers();
    try {
      const { rpc } = fakeRpc(chain(0, 4), 5 + WINDOW);
      const { write } = fakeWriter();

      const run = expect(
        measure(
          { rpc, write, batchRecords: 1000, log },
          { mode: 'backfill', from: 0, to: 5 },
        ),
      ).rejects.toThrow(RpcUnavailableError);
      await jest.advanceTimersByTimeAsync(
        RETRY_WAITS_MS.reduce((sum, wait) => sum + wait, 0),
      );
      await run;
    } finally {
      jest.useRealTimers();
    }
  });
});
