import { addr } from '../../test/fixtures/chain';
import {
  NEW_PER_ENTRY,
  RANGE_BLOCKS,
  rangeOutput,
  rangesBelow,
  RECORDS_PER_ENTRY,
} from './backfill-store';

describe('rangesBelow', () => {
  it('covers every block below the end, the newest range first', () => {
    expect(rangesBelow(2 * RANGE_BLOCKS + 5)).toEqual([
      { from: RANGE_BLOCKS + 5, to: 2 * RANGE_BLOCKS + 4 },
      { from: 5, to: RANGE_BLOCKS + 4 },
      { from: 0, to: 4 },
    ]);
  });

  it('has no range below block 0', () => {
    expect(rangesBelow(0)).toEqual([]);
    expect(rangesBelow(1)).toEqual([{ from: 0, to: 0 }]);
  });
});

describe('rangeOutput', () => {
  it('writes the first and last block and asks for the new addresses', () => {
    const output = rangeOutput(
      {
        addresses: new Map([
          [addr('alice'), { first: 3, last: 9 }],
          [addr('bob'), { first: 4, last: 4 }],
        ]),
        blocks: 10,
        transactions: 0,
        logs: 0,
      },
      (address) => address === addr('alice'),
    );

    expect(output.writes).toEqual([
      [
        { type: 'address', address: addr('alice'), block: 3 },
        { type: 'address', address: addr('alice'), block: 9 },
        { type: 'address', address: addr('bob'), block: 4 },
      ],
    ]);
    expect(output.touched).toEqual([
      [{ type: 'new', address: addr('bob'), block: 4 }],
    ]);
    expect(output.newAddresses).toEqual([
      Buffer.from(addr('bob').slice(2), 'hex'),
    ]);
  });

  it('splits the records into entries', () => {
    const addresses = new Map(
      Array.from({ length: RECORDS_PER_ENTRY + 1 }, (_, i) => [
        addr(`a${i}`),
        { first: 1, last: 1 },
      ]),
    );

    const output = rangeOutput(
      { addresses, blocks: 1, transactions: 0, logs: 0 },
      () => false,
    );

    expect(output.writes.map((entry) => entry.length)).toEqual([
      RECORDS_PER_ENTRY,
      1,
    ]);
    expect(output.touched).toHaveLength(
      Math.ceil((RECORDS_PER_ENTRY + 1) / NEW_PER_ENTRY),
    );
    expect(output.touched[0]).toHaveLength(NEW_PER_ENTRY);
  });
});
