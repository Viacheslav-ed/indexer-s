import { mergeRecords, parseRecord, type WriteRecord } from './write-records';

const A = `0x${'aa'.repeat(20)}`;
const B = `0x${'bb'.repeat(20)}`;
const T = `0x${'cc'.repeat(20)}`;

function record(value: unknown): WriteRecord {
  const parsed = parseRecord(value);
  if (!parsed) {
    throw new Error('expected a well-formed record');
  }
  return parsed;
}

describe('parseRecord', () => {
  it('reads each record type into raw bytes', () => {
    expect(record({ type: 'address', address: A, block: 5, nonce: 2 })).toEqual(
      { type: 'address', address: Buffer.alloc(20, 0xaa), block: 5, nonce: 2 },
    );
    expect(record({ type: 'address', address: A, block: 5 })).toEqual({
      type: 'address',
      address: Buffer.alloc(20, 0xaa),
      block: 5,
    });
    expect(
      record({ type: 'native', address: A, balance: '10', block: 5 }),
    ).toMatchObject({ type: 'native', balance: '10' });
    expect(
      record({
        type: 'token_balance',
        address: A,
        token: T,
        balance: '0',
        block: 5,
      }),
    ).toMatchObject({ token: Buffer.alloc(20, 0xcc), balance: '0' });
    expect(record({ type: 'snapshot', address: A, kind: 3, block: 5 })).toEqual(
      { type: 'snapshot', address: Buffer.alloc(20, 0xaa), kind: 3, block: 5 },
    );
    expect(
      record({
        type: 'token',
        address: T,
        symbol: 'USDT',
        decimals: 6,
        listed: true,
      }),
    ).toEqual({
      type: 'token',
      address: Buffer.alloc(20, 0xcc),
      symbol: 'USDT',
      decimals: 6,
      listed: true,
    });
    expect(
      record({
        type: 'token',
        address: T,
        symbol: null,
        decimals: null,
        listed: false,
      }),
    ).toMatchObject({ symbol: null, decimals: null });
  });

  it.each([
    null,
    'x',
    { type: 'unknown', address: A, block: 1 },
    { type: 'address', address: '0x12', block: 1 },
    { type: 'address', address: A.slice(2), block: 1 },
    { type: 'address', address: A, block: -1 },
    { type: 'address', address: A, block: 1.5 },
    { type: 'address', address: A, block: '1' },
    { type: 'address', address: A, block: 1, nonce: -1 },
    { type: 'native', address: A, block: 1, balance: 10 },
    { type: 'native', address: A, block: 1, balance: '-1' },
    { type: 'native', address: A, block: 1, balance: '01' },
    { type: 'native', address: A, block: 1, balance: '1'.repeat(79) },
    { type: 'token_balance', address: A, block: 1, balance: '1' },
    { type: 'snapshot', address: A, block: 1 },
    { type: 'snapshot', address: A, block: 1, kind: 4 },
    { type: 'snapshot', address: A, kind: 1 },
    { type: 'token', address: A, symbol: 'X', decimals: 6 },
    { type: 'token', address: A, symbol: '', decimals: 6, listed: false },
    {
      type: 'token',
      address: A,
      symbol: 'A\u0000',
      decimals: 6,
      listed: false,
    },
    {
      type: 'token',
      address: A,
      symbol: 'X'.repeat(33),
      decimals: 6,
      listed: false,
    },
    ...['USD\u202eT', 'A\u2028B', 'A\u200bB'].map((symbol) => ({
      type: 'token',
      address: A,
      symbol,
      decimals: 6,
      listed: false,
    })),
    { type: 'token', address: A, symbol: 'X', decimals: 256, listed: false },
    { type: 'token', address: A, symbol: 'X', decimals: 1.5, listed: false },
  ])('refuses %p', (value) => {
    expect(parseRecord(value)).toBeNull();
  });

  it('takes a 78-digit balance, the size of uint256', () => {
    const max = (2n ** 256n - 1n).toString();

    expect(
      record({ type: 'native', address: A, balance: max, block: 1 }),
    ).toMatchObject({ balance: max });
  });
});

describe('mergeRecords', () => {
  it('keeps one address row with the block range and the highest nonce', () => {
    const merged = mergeRecords([
      record({ type: 'address', address: A, block: 7, nonce: 3 }),
      record({ type: 'address', address: A, block: 5 }),
      record({ type: 'address', address: A, block: 9, nonce: 1 }),
      record({ type: 'address', address: B, block: 6 }),
    ]);

    expect(merged.addresses).toEqual([
      {
        address: Buffer.alloc(20, 0xaa),
        firstBlock: 5,
        lastBlock: 9,
        nonce: 3,
      },
      {
        address: Buffer.alloc(20, 0xbb),
        firstBlock: 6,
        lastBlock: 6,
        nonce: null,
      },
    ]);
  });

  it('keeps the balance of the newest block, and the later one at an equal block', () => {
    const merged = mergeRecords([
      record({ type: 'native', address: A, balance: '9', block: 9 }),
      record({ type: 'native', address: A, balance: '5', block: 5 }),
      record({
        type: 'token_balance',
        address: A,
        token: T,
        balance: '1',
        block: 4,
      }),
      record({
        type: 'token_balance',
        address: A,
        token: T,
        balance: '2',
        block: 4,
      }),
      record({
        type: 'token_balance',
        address: B,
        token: T,
        balance: '3',
        block: 4,
      }),
    ]);

    expect(merged.natives).toEqual([
      { address: Buffer.alloc(20, 0xaa), balance: '9', block: 9 },
    ]);
    expect(merged.tokenBalances.map((row) => row.balance)).toEqual(['2', '3']);
  });
});

describe('mergeRecords order', () => {
  it('sorts the rows by address, then token', () => {
    const merged = mergeRecords([
      record({ type: 'address', address: B, block: 1 }),
      record({ type: 'address', address: A, block: 1 }),
      record({
        type: 'token_balance',
        address: B,
        token: T,
        balance: '1',
        block: 1,
      }),
      record({
        type: 'token_balance',
        address: A,
        token: T,
        balance: '1',
        block: 1,
      }),
    ]);

    expect(merged.addresses.map((row) => row.address[0])).toEqual([0xaa, 0xbb]);
    expect(merged.tokenBalances.map((row) => row.address[0])).toEqual([
      0xaa, 0xbb,
    ]);
  });
});

describe('mergeRecords of snapshots and tokens', () => {
  it('keeps the newest snapshot, and the latest metadata over a failed read', () => {
    const merged = mergeRecords([
      record({ type: 'snapshot', address: A, kind: 3, block: 9 }),
      record({ type: 'snapshot', address: A, kind: 1, block: 4 }),
      record({
        type: 'token',
        address: T,
        symbol: 'OLD',
        decimals: 6,
        listed: false,
      }),
      record({
        type: 'token',
        address: T,
        symbol: 'NEW',
        decimals: null,
        listed: true,
      }),
    ]);

    expect(merged.snapshots).toEqual([
      { address: Buffer.alloc(20, 0xaa), kind: 3, block: 9 },
    ]);
    expect(merged.tokens).toEqual([
      {
        address: Buffer.alloc(20, 0xcc),
        symbol: 'NEW',
        decimals: 6,
        listed: true,
      },
    ]);
  });
});
