import { writeBatch } from './write-batch';

describe('writeBatch', () => {
  const query = jest.fn<Promise<{ rowCount: number }>, [string, unknown[]]>();
  const a = Buffer.alloc(20, 0xaa);
  const t = Buffer.alloc(20, 0xcc);

  beforeEach(() => {
    query.mockReset().mockResolvedValue({ rowCount: 1 });
  });

  it('upserts addresses, native balances and token balances', async () => {
    const written = await writeBatch({ query }, 1, {
      addresses: [{ address: a, firstBlock: 5, lastBlock: 9, nonce: null }],
      natives: [{ address: a, balance: '10', block: 9 }],
      tokenBalances: [{ address: a, token: t, balance: '0', block: 9 }],
      snapshots: [{ address: a, kind: 1, block: 9 }],
      tokens: [{ address: t, symbol: 'T', decimals: null, listed: true }],
    });

    expect(written).toEqual({
      addresses: 1,
      natives: 1,
      tokenBalances: 1,
      snapshots: 1,
      tokens: 1,
    });
    const statements = query.mock.calls.map(([sql]) => sql.trim());
    expect(statements[0]).toMatch(/^insert into addresses/);
    expect(statements[1]).toMatch(/^insert into addresses/);
    expect(statements[2]).toMatch(/^insert into token_balances/);
    expect(statements[3]).toMatch(/^insert into addresses/);
    expect(statements[4]).toMatch(/^insert into tokens/);
    expect(query.mock.calls[0][1]).toEqual([1, [a], [5], [9], [null]]);
    expect(query.mock.calls[2][1]).toEqual([1, [a], [t], ['0'], [9]]);
    expect(query.mock.calls[3][1]).toEqual([1, [a], [1], [9]]);
    expect(query.mock.calls[4][1]).toEqual([1, [t], ['T'], [null], [true]]);
  });

  it('sends no statement for an empty part', async () => {
    const written = await writeBatch({ query }, 1, {
      addresses: [],
      natives: [],
      tokenBalances: [{ address: a, token: t, balance: '1', block: 2 }],
      snapshots: [],
      tokens: [],
    });

    expect(query).toHaveBeenCalledTimes(1);
    expect(written).toEqual({
      addresses: 0,
      natives: 0,
      tokenBalances: 1,
      snapshots: 0,
      tokens: 0,
    });
  });
});
