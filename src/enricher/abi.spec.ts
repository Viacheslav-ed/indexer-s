import {
  bytes32Data,
  decodeCalls,
  encodeResults,
  stringData,
  uintData,
} from '../../test/fixtures/multicall';
import {
  AbiError,
  callWithAddress,
  decodeAggregate3,
  decodeDecimals,
  decodeSymbol,
  decodeUint,
  encodeAggregate3,
  MULTICALL3,
  SELECTORS,
} from './abi';

const A = `0x${'aa'.repeat(20)}`;
const T = `0x${'cc'.repeat(20)}`;

const ok = (hex: string) => ({ success: true, data: Buffer.from(hex, 'hex') });

describe('encodeAggregate3', () => {
  it('encodes the calls a node decodes back', () => {
    const calls = [
      { target: MULTICALL3, data: callWithAddress(SELECTORS.getEthBalance, A) },
      { target: T, data: callWithAddress(SELECTORS.balanceOf, A) },
      { target: T, data: `0x${SELECTORS.symbol}` },
    ];

    expect(decodeCalls(encodeAggregate3(calls))).toEqual(calls);
  });

  it('puts the address in the last 20 bytes of the argument word', () => {
    expect(callWithAddress(SELECTORS.balanceOf, A)).toBe(
      `0x70a08231${'00'.repeat(12)}${'aa'.repeat(20)}`,
    );
  });
});

describe('decodeAggregate3', () => {
  it('reads each success flag and return data', () => {
    const results = decodeAggregate3(
      encodeResults([
        { success: true, data: uintData(5) },
        { success: false, data: '' },
        { success: true, data: stringData('wstETH') },
      ]),
      3,
    );

    expect(results.map((r) => r.success)).toEqual([true, false, true]);
    expect(decodeUint(results[0])).toBe(5n);
    expect(results[1].data.length).toBe(0);
    expect(decodeSymbol(results[2])).toBe('wstETH');
  });

  it.each([
    ['not hex', 'nope'],
    ['an odd length', '0x123'],
    ['too short', '0x00'],
    ['an offset past the end', `0x${uintData(1000)}`],
  ])('refuses %s', (_name, hex) => {
    expect(() => decodeAggregate3(hex, 1)).toThrow(AbiError);
  });

  it('refuses a count that differs from the calls', () => {
    const hex = encodeResults([{ success: true, data: uintData(1) }]);

    expect(() => decodeAggregate3(hex, 2)).toThrow(/1 results for 2 calls/);
  });

  it('refuses return data that runs past the end', () => {
    const hex = encodeResults([{ success: true, data: uintData(1) }]);
    // The success flag, the offset of the bytes, then their length: 32
    // made 99.
    const broken = hex.replace(
      `${uintData(1)}${uintData(64)}${uintData(32)}`,
      `${uintData(1)}${uintData(64)}${uintData(99)}`,
    );
    expect(broken).not.toBe(hex);

    expect(() => decodeAggregate3(broken, 1)).toThrow(AbiError);
  });
});

describe('decodeUint and decodeDecimals', () => {
  it('takes exactly one word', () => {
    expect(decodeUint(ok(uintData(2n ** 255n)))).toBe(2n ** 255n);
    expect(decodeUint(ok(''))).toBeNull();
    expect(decodeUint(ok(`${uintData(1)}${uintData(2)}`))).toBeNull();
    expect(
      decodeUint({ success: false, data: Buffer.from(uintData(1), 'hex') }),
    ).toBeNull();
  });

  it('takes decimals up to 255', () => {
    expect(decodeDecimals(ok(uintData(6)))).toBe(6);
    expect(decodeDecimals(ok(uintData(256)))).toBeNull();
  });
});

describe('decodeSymbol', () => {
  it('reads a string and the bytes32 of early tokens', () => {
    expect(decodeSymbol(ok(stringData('USDT')))).toBe('USDT');
    expect(decodeSymbol(ok(bytes32Data('MKR')))).toBe('MKR');
  });

  it('removes control, format and separator characters', () => {
    expect(decodeSymbol(ok(stringData('A\nB\u0000')))).toBe('AB');
    expect(decodeSymbol(ok(stringData('USD\u202eT\u2028\u200b')))).toBe('USDT');
  });

  it.each([
    ['a revert', { success: false, data: Buffer.alloc(0) }],
    ['no data', ok('')],
    [
      'invalid UTF-8',
      ok(`${uintData(32)}${uintData(2)}${'c328'.padEnd(64, '0')}`),
    ],
    ['more than 32 characters', ok(stringData('x'.repeat(33)))],
    ['only control characters', ok(stringData('\n'))],
    ['a length past the end', ok(`${uintData(32)}${uintData(500)}`)],
  ])('gives null for %s', (_name, result) => {
    expect(decodeSymbol(result)).toBeNull();
  });
});
