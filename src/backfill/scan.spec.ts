import {
  addr,
  erc20Transfer,
  rpcBlock,
  type RpcBlock,
} from '../../test/fixtures/chain';
import { ChainDataError } from '../live/chain-data';
import { RpcUnavailableError } from '../rpc/rpc.errors';
import { type RpcCall, type RpcService } from '../rpc/rpc.service';
import { FETCH_BLOCKS, scanRange } from './scan';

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

const signal = new AbortController().signal;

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

  it(`fetches ${FETCH_BLOCKS} blocks a batch`, async () => {
    const { rpc, batches } = fakeRpc(chain(FETCH_BLOCKS + 1));

    const scanned = await scanRange(rpc, { from: 0, to: FETCH_BLOCKS }, signal);

    expect(scanned.blocks).toBe(FETCH_BLOCKS + 1);
    expect(batches.map((batch) => batch.length)).toEqual([2 * FETCH_BLOCKS, 2]);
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

  it('throws when no provider has the block', async () => {
    const { rpc } = fakeRpc(chain(1), {
      'eth_getBlockReceipts:0x0': new RpcUnavailableError(
        'every provider failed',
        [],
      ),
    });

    await expect(scanRange(rpc, { from: 0, to: 0 }, signal)).rejects.toThrow(
      RpcUnavailableError,
    );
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
