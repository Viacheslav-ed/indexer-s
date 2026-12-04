import {
  addr,
  erc20Transfer,
  rpcBlock,
  topic,
  TRANSFER,
  TRANSFER_SINGLE,
  type TxSpec,
} from '../../test/fixtures/chain';
import { parseBlock, parseReceipts } from './chain-data';
import { extractActivity } from './extract';

const PARENT = `0x${'11'.repeat(32)}`;
const ZERO = `0x${'0'.repeat(40)}`;
const TOKEN = addr('token');
const NFT = addr('nft');

function extract(txs: TxSpec[], withdrawals: string[] = []) {
  const { block, receipts } = rpcBlock({
    number: 9,
    fork: 'a',
    parentHash: PARENT,
    miner: addr('miner'),
    txs,
    withdrawals,
  });
  return extractActivity(parseBlock(block), parseReceipts(receipts));
}

describe('extractActivity', () => {
  it('takes the miner, withdrawals, senders, recipients and new contracts', () => {
    const activity = extract(
      [
        { from: addr('alice'), to: addr('bob'), nonce: 4 },
        { from: addr('carol'), to: null, nonce: 0, created: addr('contract') },
      ],
      [addr('dave')],
    );

    expect([...activity.addresses.keys()].sort()).toEqual(
      [
        addr('miner'),
        addr('dave'),
        addr('alice'),
        addr('bob'),
        addr('carol'),
        addr('contract'),
      ].sort(),
    );
    expect([...activity.natives].sort()).toEqual(
      [...activity.addresses.keys()].sort(),
    );
    expect(activity.transactions).toBe(2);
  });

  it('gives each sender its next nonce, the highest of the block', () => {
    const activity = extract([
      { from: addr('alice'), to: addr('bob'), nonce: 5 },
      { from: addr('alice'), to: addr('bob'), nonce: 4 },
    ]);

    expect(activity.addresses.get(addr('alice'))).toBe(6);
    expect(activity.addresses.get(addr('bob'))).toBeNull();
  });

  it('takes ERC-20 holders with their token, without the zero address', () => {
    const activity = extract([
      {
        from: addr('alice'),
        to: TOKEN,
        nonce: 0,
        logs: [
          erc20Transfer(TOKEN, addr('alice'), addr('erin')),
          erc20Transfer(TOKEN, ZERO, addr('frank')),
        ],
      },
    ]);

    expect(activity.tokenBalances).toEqual(
      expect.arrayContaining([
        { address: addr('alice'), token: TOKEN },
        { address: addr('erin'), token: TOKEN },
        { address: addr('frank'), token: TOKEN },
      ]),
    );
    expect(activity.tokenBalances).toHaveLength(3);
    expect(activity.addresses.has(ZERO)).toBe(false);
    expect(activity.natives.has(addr('erin'))).toBe(false);
    expect(activity.logs).toBe(2);
  });

  it('makes NFT holders active without a token balance', () => {
    const activity = extract([
      {
        from: addr('alice'),
        to: NFT,
        nonce: 0,
        logs: [
          {
            address: NFT,
            topics: [
              TRANSFER,
              topic(addr('alice')),
              topic(addr('gina')),
              PARENT,
            ],
          },
          {
            address: NFT,
            topics: [
              TRANSFER_SINGLE,
              topic(addr('alice')),
              topic(addr('alice')),
              topic(addr('hank')),
            ],
          },
        ],
      },
    ]);

    expect(activity.addresses.has(addr('gina'))).toBe(true);
    expect(activity.addresses.has(addr('hank'))).toBe(true);
    expect(activity.tokenBalances).toEqual([]);
  });

  it('skips a transfer whose topic is not an address', () => {
    const activity = extract([
      {
        from: addr('alice'),
        to: TOKEN,
        nonce: 0,
        logs: [
          { address: TOKEN, topics: [TRANSFER, PARENT, topic(addr('ivan'))] },
        ],
      },
    ]);

    expect(activity.addresses.has(addr('ivan'))).toBe(false);
    expect(activity.tokenBalances).toEqual([]);
  });
});
