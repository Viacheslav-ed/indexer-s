import { MAX_SYMBOL_CHARS, UNSAFE_SYMBOL_CHARS } from '../writer/write-records';

// Just enough of the Solidity ABI for Multicall3 and the ERC-20 reads.

// The same address on every chain that has Multicall3.
export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

export const SELECTORS = {
  aggregate3: '82ad56cb',
  getEthBalance: '4d2301cc',
  balanceOf: '70a08231',
  decimals: '313ce567',
  symbol: '95d89b41',
} as const;

const WORD = 32;
// A symbol is shown, never parsed: longer text is spam or garbage.
const MAX_SYMBOL_BYTES = 64;

export interface SubCall {
  target: string;
  data: string;
}

export interface SubResult {
  success: boolean;
  data: Buffer;
}

export class AbiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AbiError';
  }
}

function word(value: bigint | number): Buffer {
  return Buffer.from(BigInt(value).toString(16).padStart(64, '0'), 'hex');
}

function addressWord(address: string): Buffer {
  return Buffer.concat([
    Buffer.alloc(12),
    Buffer.from(address.slice(2), 'hex'),
  ]);
}

function padded(data: Buffer): Buffer {
  const rest = data.length % WORD;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(WORD - rest)]);
}

export function callWithAddress(selector: string, address: string): string {
  return `0x${selector}${addressWord(address).toString('hex')}`;
}

// aggregate3((address target, bool allowFailure, bytes callData)[]), every
// call allowed to fail, so one bad token does not revert the others.
export function encodeAggregate3(calls: SubCall[]): string {
  const tuples = calls.map(({ target, data }) => {
    const bytes = Buffer.from(data.slice(2), 'hex');
    return Buffer.concat([
      addressWord(target),
      word(1),
      word(3 * WORD),
      word(bytes.length),
      padded(bytes),
    ]);
  });
  const offsets: Buffer[] = [];
  let offset = calls.length * WORD;
  for (const tuple of tuples) {
    offsets.push(word(offset));
    offset += tuple.length;
  }
  return `0x${SELECTORS.aggregate3}${Buffer.concat([
    word(WORD),
    word(calls.length),
    ...offsets,
    ...tuples,
  ]).toString('hex')}`;
}

function readWord(data: Buffer, at: number): bigint {
  if (at < 0 || at + WORD > data.length) {
    throw new AbiError(`a word at ${at} is past the end`);
  }
  return BigInt(`0x${data.toString('hex', at, at + WORD)}`);
}

function readOffset(data: Buffer, at: number): number {
  const value = readWord(data, at);
  if (value > BigInt(data.length)) {
    throw new AbiError(`an offset at ${at} is past the end`);
  }
  return Number(value);
}

function readBytes(data: Buffer, at: number): Buffer {
  const length = readOffset(data, at);
  const start = at + WORD;
  if (start + length > data.length) {
    throw new AbiError(`bytes at ${at} run past the end`);
  }
  return data.subarray(start, start + length);
}

// The (bool success, bytes returnData)[] that aggregate3 returns.
export function decodeAggregate3(hex: unknown, expected: number): SubResult[] {
  if (typeof hex !== 'string' || !/^0x([0-9a-f]{2})*$/i.test(hex)) {
    throw new AbiError('the answer is not hex data');
  }
  const data = Buffer.from(hex.slice(2), 'hex');
  const array = readOffset(data, 0);
  const count = readWord(data, array);
  if (count !== BigInt(expected)) {
    throw new AbiError(`${count} results for ${expected} calls`);
  }
  const base = array + WORD;
  const results: SubResult[] = [];
  for (let i = 0; i < expected; i++) {
    const tuple = base + readOffset(data, base + i * WORD);
    const success = readWord(data, tuple);
    if (success > 1n) {
      throw new AbiError(`result ${i} has no boolean flag`);
    }
    results.push({
      success: success === 1n,
      data: readBytes(data, tuple + readOffset(data, tuple + WORD)),
    });
  }
  return results;
}

// A uint256 return: exactly one word, or null for anything else.
export function decodeUint(result: SubResult): bigint | null {
  return result.success && result.data.length === WORD
    ? readWord(result.data, 0)
    : null;
}

export function decodeDecimals(result: SubResult): number | null {
  const value = decodeUint(result);
  return value !== null && value <= 255n ? Number(value) : null;
}

// A string, or the bytes32 that early tokens such as MKR return. Text that is
// not valid UTF-8 or too long is dropped, and the characters the writer
// refuses are removed.
export function decodeSymbol(result: SubResult): string | null {
  if (!result.success) {
    return null;
  }
  let bytes: Buffer;
  if (result.data.length === WORD) {
    const end = result.data.indexOf(0);
    bytes = result.data.subarray(0, end === -1 ? WORD : end);
  } else {
    try {
      bytes = readBytes(result.data, readOffset(result.data, 0));
    } catch {
      return null;
    }
  }
  if (bytes.length > MAX_SYMBOL_BYTES) {
    return null;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const clean = text
    .replace(new RegExp(UNSAFE_SYMBOL_CHARS.source, 'gu'), '')
    .trim();
  return clean.length > 0 && [...clean].length <= MAX_SYMBOL_CHARS
    ? clean
    : null;
}
