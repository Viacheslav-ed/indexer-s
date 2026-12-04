import { addr } from '../../test/fixtures/chain';
import { FakeState } from '../../test/fixtures/multicall';
import { type TouchedRecord } from '../live/live-store';
import { RpcUnavailableError } from '../rpc/rpc.errors';
import { AbiError } from './abi';
import { mergeRecords, parseRecord } from '../writer/write-records';
import {
  CALLS_PER_MULTICALL,
  enrich,
  type EnrichOptions,
  parseTouched,
  RECENT_STATE_BLOCKS,
} from './enrich';

const ALICE = addr('alice');
const BOB = addr('bob');
const NEWBIE = addr('newbie');
const PLAIN = addr('plain-token');
const REVERTS = addr('reverting-token');
const BURNS = addr('gas-burning-token');
const STARVES = addr('gas-starving-token');
const REBASES = addr('rebasing-token');
const LISTED = addr('listed-token');
const OTHER_LISTED = addr('other-listed-token');

const native = (address: string, block: number): TouchedRecord => ({
  type: 'native',
  address,
  block,
});
const token = (address: string, t: string, block: number): TouchedRecord => ({
  type: 'token',
  address,
  token: t,
  block,
});
const fresh = (address: string, block: number): TouchedRecord => ({
  type: 'new',
  address,
  block,
});

function chain(): FakeState {
  const state = new FakeState();
  state.natives = { 10: { [ALICE]: 5n, [NEWBIE]: 7n }, 12: { [ALICE]: 4n } };
  state.tokens = {
    [PLAIN]: {
      balances: { 10: { [ALICE]: 100n, [BOB]: 0n } },
      decimals: 6,
      symbol: 'PLN',
    },
    [REVERTS]: { reverts: true, decimals: 'revert' },
    [BURNS]: { burns: true, decimals: 18, symbol: 'BRN' },
    [STARVES]: { starves: true, decimals: 18, symbol: 'STV' },
    // A rebase changes the balance between blocks with no Transfer.
    [REBASES]: {
      balances: { 10: { [ALICE]: 1000n }, 11: { [ALICE]: 1010n } },
      decimals: 18,
      symbol: { bytes32: 'RBS' },
    },
    [LISTED]: {
      balances: { 10: { [NEWBIE]: 3n } },
      decimals: 18,
      symbol: 'LST',
    },
    [OTHER_LISTED]: { balances: {}, decimals: 'garbage', symbol: 'OTH' },
  };
  state.code = {
    [PLAIN]: '0x6080',
    [NEWBIE]: '0x',
  };
  return state;
}

function options(state: FakeState, known: string[] = []): EnrichOptions {
  return {
    listed: [LISTED, OTHER_LISTED],
    head: state.head,
    knownTokens: (tokens) =>
      Promise.resolve(tokens.map((t) => known.includes(t))),
    observe: () => undefined,
  };
}

// What the writer would hold after taking the records.
function written(records: unknown[]) {
  const parsed = records.map(parseRecord);
  expect(parsed).not.toContain(null);
  return mergeRecords(parsed as NonNullable<(typeof parsed)[number]>[]);
}

const hex = (address: string) => address.slice(2);

describe('enrich', () => {
  it('reads a plain token, skips a reverting one and follows a rebasing one', async () => {
    const state = chain();

    const result = await enrich(
      state.rpc,
      [
        token(ALICE, PLAIN, 10),
        token(ALICE, REVERTS, 10),
        token(ALICE, REBASES, 10),
        // Live asks again at a later block, as after a reorganisation.
        token(ALICE, REBASES, 12),
        native(ALICE, 10),
        native(ALICE, 12),
      ],
      options(state, [PLAIN, REVERTS, REBASES]),
    );

    const balances = result.records.filter((r) => r.type === 'token_balance');
    expect(balances).toEqual([
      {
        type: 'token_balance',
        address: ALICE,
        token: PLAIN,
        balance: '100',
        block: 10,
      },
      {
        type: 'token_balance',
        address: ALICE,
        token: REBASES,
        balance: '1000',
        block: 10,
      },
      {
        type: 'token_balance',
        address: ALICE,
        token: REBASES,
        balance: '1010',
        block: 12,
      },
    ]);
    expect(result.failed).toEqual({ balance: 1 });

    const rows = written(result.records);
    expect(
      rows.tokenBalances.map((row) => [
        row.token.toString('hex'),
        row.balance,
        row.block,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [hex(PLAIN), '100', 10],
        [hex(REBASES), '1010', 12],
      ]),
    );
    expect(rows.natives).toEqual([
      { address: Buffer.from(hex(ALICE), 'hex'), balance: '4', block: 12 },
    ]);
  });

  it('writes a zero balance a Transfer asked for', async () => {
    const state = chain();

    const result = await enrich(
      state.rpc,
      [token(BOB, PLAIN, 10)],
      options(state, [PLAIN]),
    );

    expect(result.records).toEqual([
      {
        type: 'token_balance',
        address: BOB,
        token: PLAIN,
        balance: '0',
        block: 10,
      },
    ]);
  });

  it('asks each call of a Multicall that failed whole once more alone', async () => {
    const state = chain();

    const result = await enrich(
      state.rpc,
      [token(ALICE, PLAIN, 10), token(ALICE, BURNS, 10), native(ALICE, 10)],
      options(state, [PLAIN, BURNS]),
    );

    expect(result.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'native', balance: '5' }),
        expect.objectContaining({ token: PLAIN, balance: '100' }),
      ]),
    );
    expect(result.records).not.toContainEqual(
      expect.objectContaining({ token: BURNS }),
    );
    expect(result.failed).toEqual({ balance: 1 });
    expect(state.multicalls.filter((m) => m.failed)).toEqual([
      { block: 10, calls: 3, failed: true },
      { block: 10, calls: 1, failed: true },
    ]);
  });

  it('asks the calls a gas-starving token failed once more alone', async () => {
    const state = chain();

    const result = await enrich(
      state.rpc,
      [token(ALICE, STARVES, 10), token(ALICE, PLAIN, 10), native(ALICE, 10)],
      options(state, [PLAIN, STARVES]),
    );

    expect(result.records).toEqual([
      { type: 'native', address: ALICE, balance: '5', block: 10 },
      {
        type: 'token_balance',
        address: ALICE,
        token: PLAIN,
        balance: '100',
        block: 10,
      },
    ]);
    expect(result.failed).toEqual({ balance: 1 });
    expect(state.multicalls.map((m) => m.calls)).toEqual([3, 1, 1]);
  });

  it('counts a read the node refuses alone as failed', async () => {
    const state = chain();
    state.callError = 'execution aborted (timeout = 5s)';

    const result = await enrich(
      state.rpc,
      [native(ALICE, 10), native(BOB, 10)],
      options(state),
    );

    expect(result.records).toEqual([]);
    expect(result.failed).toEqual({ native: 2 });
    expect(state.calls).toHaveLength(2);
  });

  it('throws on an answer Multicall3 cannot have given', async () => {
    const state = chain();
    state.garble = true;

    await expect(
      enrich(state.rpc, [native(ALICE, 10)], options(state)),
    ).rejects.toBeInstanceOf(AbiError);
  });

  it('writes no snapshot for an address whose code it could not read', async () => {
    const state = chain();
    state.code[NEWBIE] = 'not code';

    const result = await enrich(
      state.rpc,
      [fresh(NEWBIE, 10)],
      options(state, [LISTED, OTHER_LISTED]),
    );

    expect(result.records.map((r) => r.type)).toEqual([
      'native',
      'token_balance',
    ]);
    expect(result.snapshots).toBe(0);
    expect(result.failed).toEqual({ code: 1 });
  });

  it('gives a new address its kind, native balance and the listed tokens it holds', async () => {
    const state = chain();
    state.code[ALICE] = `0xef0100${'ab'.repeat(20)}`;

    const result = await enrich(
      state.rpc,
      [fresh(NEWBIE, 10), fresh(PLAIN, 10), fresh(ALICE, 10)],
      options(state, [LISTED, OTHER_LISTED]),
    );

    expect(result.records).toEqual(
      expect.arrayContaining([
        { type: 'native', address: NEWBIE, balance: '7', block: 10 },
        {
          type: 'token_balance',
          address: NEWBIE,
          token: LISTED,
          balance: '3',
          block: 10,
        },
        { type: 'snapshot', address: NEWBIE, kind: 1, block: 10 },
        { type: 'snapshot', address: PLAIN, kind: 2, block: 10 },
        { type: 'snapshot', address: ALICE, kind: 3, block: 10 },
      ]),
    );
    // A zero balance of a listed token makes no row.
    expect(
      result.records.filter((r) => r.type === 'token_balance'),
    ).toHaveLength(1);
    expect(result.snapshots).toBe(3);
    expect(result.addresses).toBe(3);
  });

  it('reads the metadata of a token it has not met', async () => {
    const state = chain();

    const result = await enrich(
      state.rpc,
      [
        token(ALICE, PLAIN, 10),
        token(BOB, PLAIN, 10),
        token(ALICE, REBASES, 10),
        token(ALICE, REVERTS, 10),
        fresh(NEWBIE, 10),
      ],
      options(state, [REBASES]),
    );

    const metadata = result.records.filter((r) => r.type === 'token');
    expect(metadata).toEqual(
      expect.arrayContaining([
        {
          type: 'token',
          address: PLAIN,
          symbol: 'PLN',
          decimals: 6,
          listed: false,
        },
        {
          type: 'token',
          address: REVERTS,
          symbol: null,
          decimals: null,
          listed: false,
        },
        {
          type: 'token',
          address: LISTED,
          symbol: 'LST',
          decimals: 18,
          listed: true,
        },
        {
          type: 'token',
          address: OTHER_LISTED,
          symbol: 'OTH',
          decimals: null,
          listed: true,
        },
      ]),
    );
    expect(metadata).toHaveLength(4);
    expect(result.newTokens.sort()).toEqual(
      [PLAIN, REVERTS, LISTED, OTHER_LISTED].sort(),
    );
    expect(written(result.records).tokens).toHaveLength(4);
  });

  it('reads a block the nodes no longer hold the state of near the head instead', async () => {
    const state = chain();
    state.head = 200;

    const result = await enrich(
      state.rpc,
      [native(ALICE, 10), native(BOB, 190)],
      options(state),
    );

    expect(result.records.map((r) => 'block' in r && r.block)).toEqual([
      200 - RECENT_STATE_BLOCKS,
      190,
    ]);
  });

  it('asks each read once per block and fills each Multicall up to its size', async () => {
    const state = chain();
    const sizes: number[] = [];
    const holders = Array.from({ length: CALLS_PER_MULTICALL + 1 }, (_, i) =>
      addr(`holder-${i}`),
    );

    await enrich(
      state.rpc,
      [...holders, ...holders].map((holder) => token(holder, PLAIN, 10)),
      { ...options(state, [PLAIN]), observe: (calls) => sizes.push(calls) },
    );

    expect(sizes).toEqual([CALLS_PER_MULTICALL, 1]);
    expect(state.calls).toHaveLength(1);
  });

  it('throws when no provider answers', async () => {
    const state = chain();
    state.failBatches = 1;

    await expect(
      enrich(state.rpc, [native(ALICE, 10)], options(state)),
    ).rejects.toBeInstanceOf(RpcUnavailableError);
  });

  it('returns nothing for no records', async () => {
    const state = chain();

    await expect(enrich(state.rpc, [], options(state))).resolves.toMatchObject({
      records: [],
      newTokens: [],
    });
    expect(state.calls).toHaveLength(0);
  });
});

describe('parseTouched', () => {
  it('takes the records live writes, lower-cased', () => {
    expect(
      parseTouched({
        type: 'token',
        address: ALICE.toUpperCase().replace('0X', '0x'),
        token: PLAIN,
        block: 3,
      }),
    ).toEqual({ type: 'token', address: ALICE, token: PLAIN, block: 3 });
    expect(parseTouched({ type: 'new', address: ALICE, block: 0 })).toEqual({
      type: 'new',
      address: ALICE,
      block: 0,
    });
  });

  it.each([
    null,
    'native',
    { type: 'native', address: ALICE },
    { type: 'native', address: ALICE, block: -1 },
    { type: 'native', address: '0x12', block: 1 },
    { type: 'token', address: ALICE, block: 1 },
    { type: 'balance', address: ALICE, block: 1 },
  ])('refuses %p', (value) => {
    expect(parseTouched(value)).toBeNull();
  });
});
