import {
  addr,
  erc20Transfer,
  rpcBlock,
  type RpcBlock,
} from '../../test/fixtures/chain';
import { ChainDataError } from '../live/chain-data';
import { RpcRequestError, RpcUnavailableError } from '../rpc/rpc.errors';
import { type RpcCall, type RpcService } from '../rpc/rpc.service';
import { RETRY_WAITS_MS } from '../rpc/retry';
import { BATCH_BLOCKS, FETCH_BLOCKS, scanRange } from './scan';

jest.mock('node:timers/promises', () =>
  jest.requireActual<object>('../../test/fixtures/timers'),
);

const PARENT = `0x${'11'.repeat(32)}`;

function chain(
  count: number,
  spec: (n: number) => Partial<Parameters<typeof rpcBlock>[0]> = () => ({}),
) {
  const blocks = new Map<number, RpcBlock>();
  for (let n = 0; n < count; n++) {
    blocks.set(
      n,
      rpcBlock({
        number: n,
        fork: 'main',
        parentHash: PARENT,
        miner: addr('miner'),
        ...spec(n),
      }),
    );
  }
  return blocks;
}

function fakeRpc(
  blocks: Map<number, RpcBlock>,
  overrides: Partial<Record<string, unknown>> = {},
) {
  const batches: RpcCall[][] = [];
  const rpc = {
    batch: (calls: RpcCall[]) => {
      batches.push(calls);
      return Promise.resolve(
        calls.map((call) => {
          const tag = call.params[0] as string;
          const key = `${call.method}:${tag}`;
          if (key in overrides) {
            const value = overrides[key];
            return value instanceof Error
              ? { ok: false, error: value }
              : { ok: true, result: value };
          }
          const block = blocks.get(Number(tag));
          if (!block) {
            return { ok: true, result: null };
          }
          return {
            ok: true,
            result:
              call.method === 'eth_getBlockByNumber'
                ? block.header
                : block.receipts,
          };
        }),
      );
    },
  } as unknown as RpcService;
  return { rpc, batches };
}

// `refusals`: how many times no provider serves a call, by method and tag.
function refusingRpc(
  blocks: Map<number, RpcBlock>,
  refusals: Record<string, number>,
  overrides: Partial<Record<string, unknown>> = {},
) {
  const { rpc: chainRpc } = fakeRpc(blocks, overrides);
  const batches: RpcCall[][] = [];
  const left = { ...refusals };
  const rpc = {
    batch: async (calls: RpcCall[]) => {
      batches.push(calls);
      const results = await chainRpc.batch(calls);
      return results.map((result, i) => {
        const key = `${calls[i].method}:${calls[i].params[0] as string}`;
        if ((left[key] ?? 0) === 0) {
          return result;
        }
        left[key] -= 1;
        return {
          ok: false,
          error: new RpcUnavailableError('every provider failed', []),
        };
      });
    },
  } as unknown as RpcService;
  return { rpc, batches };
}

const signal = new AbortController().signal;
const allWaits = RETRY_WAITS_MS.reduce((sum, wait) => sum + wait, 0);

describe('scanRange', () => {
  it('finds every active address with its first and last block', async () => {
    const blocks = chain(4, (n) => ({
      txs:
        n === 0
          ? []
          : [
              {
                from: addr('alice'),
                to: addr(`shop${n}`),
                nonce: n,
                logs:
                  n === 3
                    ? [erc20Transfer(addr('token'), addr('alice'), addr('bob'))]
                    : [],
              },
            ],
      withdrawals: n === 2 ? [addr('validator')] : [],
    }));
    const { rpc, batches } = fakeRpc(blocks);

    const scanned = await scanRange(rpc, { from: 0, to: 3 }, signal);

    expect(Object.fromEntries(scanned.addresses)).toEqual({
      [addr('miner')]: { first: 0, last: 3 },
      [addr('alice')]: { first: 1, last: 3 },
      [addr('shop1')]: { first: 1, last: 1 },
      [addr('shop2')]: { first: 2, last: 2 },
      [addr('validator')]: { first: 2, last: 2 },
      [addr('shop3')]: { first: 3, last: 3 },
      [addr('bob')]: { first: 3, last: 3 },
    });
    expect(scanned).toMatchObject({ blocks: 4, transactions: 3, logs: 1 });
    expect(batches[0]).toEqual(
      expect.arrayContaining([
        {
          method: 'eth_getBlockByNumber',
          params: ['0x0', false],
          required: true,
        },
        { method: 'eth_getBlockReceipts', params: ['0x0'], required: true },
      ]),
    );
  });

  it(`asks for ${BATCH_BLOCKS} blocks a batch, ${FETCH_BLOCKS} at once`, async () => {
    const { rpc, batches } = fakeRpc(chain(FETCH_BLOCKS + 1));

    const scanned = await scanRange(rpc, { from: 0, to: FETCH_BLOCKS }, signal);

    expect(scanned.blocks).toBe(FETCH_BLOCKS + 1);
    expect(batches.map((batch) => batch.length)).toEqual([
      ...Array<number>(FETCH_BLOCKS / BATCH_BLOCKS).fill(2 * BATCH_BLOCKS),
      2,
    ]);
    expect(batches.flat().map((call) => [call.method, call.params[0]])).toEqual(
      Array.from({ length: FETCH_BLOCKS + 1 }, (_, n) => [
        ['eth_getBlockByNumber', `0x${n.toString(16)}`],
        ['eth_getBlockReceipts', `0x${n.toString(16)}`],
      ]).flat(),
    );
  });

  it("throws on receipts that are not the block's", async () => {
    const blocks = chain(2, () => ({
      txs: [{ from: addr('alice'), to: addr('bob'), nonce: 1 }],
    }));
    const { rpc } = fakeRpc(blocks, {
      'eth_getBlockReceipts:0x1': blocks.get(0)?.receipts,
    });

    await expect(scanRange(rpc, { from: 0, to: 1 }, signal)).rejects.toThrow(
      /receipts of block 1/,
    );
  });

  it('throws on a block it did not ask for', async () => {
    const blocks = chain(2);
    const { rpc } = fakeRpc(blocks, {
      'eth_getBlockByNumber:0x1': blocks.get(0)?.header,
    });

    await expect(scanRange(rpc, { from: 0, to: 1 }, signal)).rejects.toThrow(
      ChainDataError,
    );
  });

  it('throws when one batch of a group fails while the others are in flight', async () => {
    const { rpc: chainRpc } = fakeRpc(chain(2 * FETCH_BLOCKS));
    const failure = new RpcUnavailableError('every provider failed', []);
    const sent: Promise<unknown>[] = [];
    const rpc = {
      batch: (batch: RpcCall[]) => {
        const answer =
          sent.length === 1
            ? Promise.reject(failure)
            : new Promise((resolve) => setTimeout(resolve, 5)).then(() =>
                chainRpc.batch(batch),
              );
        sent.push(answer);
        return answer;
      },
    } as unknown as RpcService;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      await expect(
        scanRange(rpc, { from: 0, to: 2 * FETCH_BLOCKS - 1 }, signal),
      ).rejects.toBe(failure);
      await Promise.allSettled(sent);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(sent).toHaveLength((2 * FETCH_BLOCKS) / BATCH_BLOCKS);
    expect(unhandled).toEqual([]);
  });

  describe('when no provider serves a call', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('sends that call again after each wait', async () => {
      const { rpc, batches } = refusingRpc(chain(2), {
        'eth_getBlockReceipts:0x1': RETRY_WAITS_MS.length,
      });

      const scan = scanRange(rpc, { from: 0, to: 1 }, signal);
      for (const [i, wait] of RETRY_WAITS_MS.entries()) {
        await jest.advanceTimersByTimeAsync(wait - 1);
        expect(batches).toHaveLength(i + 1);
        await jest.advanceTimersByTimeAsync(1);
        expect(batches).toHaveLength(i + 2);
      }

      await expect(scan).resolves.toMatchObject({ blocks: 2 });
      expect(batches[0]).toHaveLength(4);
      expect(batches.slice(1)).toEqual(
        RETRY_WAITS_MS.map(() => [
          { method: 'eth_getBlockReceipts', params: ['0x1'], required: true },
        ]),
      );
    });

    it('throws once the last retry is refused', async () => {
      const { rpc, batches } = refusingRpc(chain(1), {
        'eth_getBlockReceipts:0x0': RETRY_WAITS_MS.length + 1,
      });

      const scan = expect(
        scanRange(rpc, { from: 0, to: 0 }, signal),
      ).rejects.toThrow(RpcUnavailableError);
      await jest.advanceTimersByTimeAsync(allWaits);

      await scan;
      expect(batches).toHaveLength(RETRY_WAITS_MS.length + 1);
    });

    it('stops the retries of the group fetched ahead when the scan fails', async () => {
      const { rpc, batches } = refusingRpc(
        chain(FETCH_BLOCKS + 1),
        { [`eth_getBlockReceipts:0x${FETCH_BLOCKS.toString(16)}`]: 1 },
        { 'eth_getBlockReceipts:0x0': new RpcRequestError(-32000, 'refused') },
      );

      const scan = expect(
        scanRange(rpc, { from: 0, to: FETCH_BLOCKS }, signal),
      ).rejects.toThrow(RpcRequestError);
      await jest.advanceTimersByTimeAsync(allWaits);

      await scan;
      expect(batches).toHaveLength(FETCH_BLOCKS / BATCH_BLOCKS + 1);
    });

    it('stops waiting when the signal is aborted', async () => {
      const stop = new AbortController();
      const { rpc, batches } = refusingRpc(chain(1), {
        'eth_getBlockReceipts:0x0': 1,
      });

      const scan = expect(
        scanRange(rpc, { from: 0, to: 0 }, stop.signal),
      ).rejects.toThrow();
      await jest.advanceTimersByTimeAsync(RETRY_WAITS_MS[0] - 1);
      stop.abort();
      await jest.advanceTimersByTimeAsync(allWaits);

      await scan;
      expect(batches).toHaveLength(1);
    });
  });

  it('does not send a call again on a request error', async () => {
    const { rpc, batches } = fakeRpc(chain(1), {
      'eth_getBlockReceipts:0x0': new RpcRequestError(-32000, 'too large'),
    });

    await expect(scanRange(rpc, { from: 0, to: 0 }, signal)).rejects.toThrow(
      RpcRequestError,
    );
    expect(batches).toHaveLength(1);
  });

  it('stops when the signal is aborted', async () => {
    const stop = new AbortController();
    stop.abort();
    const { rpc, batches } = fakeRpc(chain(1));

    await expect(
      scanRange(rpc, { from: 0, to: 0 }, stop.signal),
    ).rejects.toThrow();
    expect(batches).toHaveLength(0);
  });
});
