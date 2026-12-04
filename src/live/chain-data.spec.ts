import { addr, rpcBlock } from '../../test/fixtures/chain';
import {
  blockFromReceipts,
  ChainDataError,
  parseBlock,
  parseHeader,
  parseReceipts,
  receiptsMatch,
} from './chain-data';

const PARENT = `0x${'11'.repeat(32)}`;

function sample() {
  return rpcBlock({
    number: 7,
    fork: 'a',
    parentHash: PARENT,
    miner: addr('miner'),
    txs: [
      { from: addr('alice'), to: addr('bob'), nonce: 4 },
      { from: addr('bob'), to: null, nonce: 0, created: addr('contract') },
    ],
    withdrawals: [addr('dave')],
  });
}

describe('parseBlock', () => {
  it('reads a block with full transactions', () => {
    const { block, hash } = sample();

    expect(parseBlock(block)).toEqual({
      number: 7,
      hash,
      parentHash: PARENT,
      timestamp: 1_700_000_084,
      miner: addr('miner'),
      transactions: [
        expect.objectContaining({
          from: addr('alice'),
          to: addr('bob'),
          nonce: 4,
        }),
        expect.objectContaining({ from: addr('bob'), to: null, nonce: 0 }),
      ],
      withdrawals: [addr('dave')],
    });
  });

  it('lower-cases hex values', () => {
    const { block } = sample();
    const parsed = parseBlock({
      ...block,
      miner: (block.miner as string).toUpperCase().replace('0X', '0x'),
    });

    expect(parsed.miner).toBe(addr('miner'));
  });

  it('takes a block without withdrawals', () => {
    const { block } = sample();

    expect(
      parseBlock({ ...block, withdrawals: undefined }).withdrawals,
    ).toEqual([]);
  });

  it('keeps a nonce past a safe integer as unknown', () => {
    const { block } = sample();
    const transactions = block.transactions as Record<string, unknown>[];
    transactions[0] = { ...transactions[0], nonce: '0xffffffffffffffff' };

    expect(parseBlock(block).transactions[0].nonce).toBeNull();
  });

  it.each([
    ['a null block', null],
    ['a short hash', { hash: '0x12' }],
    [
      'a bad sender',
      { transactions: [{ hash: PARENT, from: 'alice', nonce: '0x0' }] },
    ],
    ['a huge number', { number: '0xffffffffffffffffff' }],
  ])('refuses %s', (_name, change) => {
    const { block } = sample();
    const value = change === null ? null : { ...block, ...change };

    expect(() => parseBlock(value)).toThrow(ChainDataError);
  });
});

describe('parseReceipts and receiptsMatch', () => {
  it('reads receipts and matches them to their block', () => {
    const { block, receipts } = sample();
    const parsed = parseReceipts(receipts);

    expect(parsed[1].contractAddress).toBe(addr('contract'));
    expect(receiptsMatch(parseBlock(block), parsed)).toBe(true);
  });

  it('tells receipts of another fork apart', () => {
    const { block } = sample();
    const other = rpcBlock({
      number: 7,
      fork: 'b',
      parentHash: PARENT,
      miner: addr('miner'),
      txs: [
        { from: addr('alice'), to: addr('bob'), nonce: 4 },
        { from: addr('bob'), to: null, nonce: 0 },
      ],
    });

    expect(
      receiptsMatch(parseBlock(block), parseReceipts(other.receipts)),
    ).toBe(false);
  });

  it('tells a missing receipt apart', () => {
    const { block, receipts } = sample();

    expect(
      receiptsMatch(parseBlock(block), parseReceipts(receipts.slice(1))),
    ).toBe(false);
  });

  it('refuses a log with a malformed topic', () => {
    const { receipts } = sample();
    receipts[0].logs = [{ address: addr('token'), topics: ['0x01'] }];

    expect(() => parseReceipts(receipts)).toThrow(/log 0 topic is malformed/);
  });
});

describe('parseHeader and blockFromReceipts', () => {
  it('builds the block of a header from its receipts', () => {
    const { block, header, receipts } = sample();
    const parsed = parseHeader(header);

    expect(parsed.transactionHashes).toHaveLength(2);
    expect(blockFromReceipts(parsed, parseReceipts(receipts))).toEqual({
      ...parseBlock(block),
      transactions: parseBlock(block).transactions.map((tx) => ({
        ...tx,
        nonce: null,
      })),
    });
  });

  it('tells receipts of another fork or with one missing apart', () => {
    const { header, receipts } = sample();
    const other = rpcBlock({
      number: 7,
      fork: 'b',
      parentHash: PARENT,
      miner: addr('miner'),
      txs: [
        { from: addr('alice'), to: addr('bob'), nonce: 4 },
        { from: addr('bob'), to: null, nonce: 0 },
      ],
    });

    expect(
      blockFromReceipts(parseHeader(header), parseReceipts(other.receipts)),
    ).toBeNull();
    expect(
      blockFromReceipts(parseHeader(header), parseReceipts(receipts.slice(1))),
    ).toBeNull();
  });

  it('refuses a header whose transactions are not hashes', () => {
    const { block } = sample();

    expect(() => parseHeader(block)).toThrow(/transaction 0 hash/);
  });

  it('refuses a receipt without a sender', () => {
    const { receipts } = sample();
    delete receipts[0].from;

    expect(() => parseReceipts(receipts)).toThrow(/receipt 0 from/);
  });
});
