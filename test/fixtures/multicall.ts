import { RpcRequestError, RpcUnavailableError } from '../../src/rpc/rpc.errors';
import {
  type RpcCall,
  type RpcResult,
  type RpcService,
} from '../../src/rpc/rpc.service';
import { runInitcode } from './evm';

// A chain's state for the enricher's reads, answered the way a node runs
// Multicall3 and initcode: native and token balances per block, token
// metadata, code.
// Written apart from src/enricher/abi.ts, so a mistake there shows here.

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

const hexWord = (value: bigint | number) =>
  BigInt(value).toString(16).padStart(64, '0');

const wordAt = (hex: string, byte: number) =>
  BigInt(`0x${hex.slice(byte * 2, byte * 2 + 64)}`);

export function uintData(value: bigint | number): string {
  return hexWord(value);
}

export function stringData(text: string): string {
  const bytes = Buffer.from(text, 'utf8').toString('hex');
  const padded = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
  return `${hexWord(32)}${hexWord(bytes.length / 2)}${padded}`;
}

export function bytes32Data(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex').padEnd(64, '0');
}

// The (target, callData) pairs of an aggregate3 call.
export function decodeCalls(data: string): { target: string; data: string }[] {
  if (!data.startsWith('0x82ad56cb')) {
    throw new Error(`not aggregate3: ${data.slice(0, 10)}`);
  }
  const hex = data.slice(10);
  const array = Number(wordAt(hex, 0));
  const count = Number(wordAt(hex, array));
  const base = array + 32;
  return Array.from({ length: count }, (_, i) => {
    const tuple = base + Number(wordAt(hex, base + i * 32));
    const target = `0x${hex.slice((tuple + 12) * 2, (tuple + 32) * 2)}`;
    const allowFailure = wordAt(hex, tuple + 32);
    if (allowFailure !== 1n) {
      throw new Error('a call that may not fail');
    }
    const bytes = tuple + Number(wordAt(hex, tuple + 64));
    const length = Number(wordAt(hex, bytes));
    return {
      target,
      data: `0x${hex.slice((bytes + 32) * 2, (bytes + 32 + length) * 2)}`,
    };
  });
}

export function encodeResults(
  results: { success: boolean; data: string }[],
): string {
  const tuples = results.map(({ success, data }) => {
    const padded = data.padEnd(Math.ceil(data.length / 64) * 64, '0');
    return `${hexWord(success ? 1 : 0)}${hexWord(64)}${hexWord(data.length / 2)}${padded}`;
  });
  let offset = results.length * 32;
  const offsets = tuples.map((tuple) => {
    const at = offset;
    offset += tuple.length / 2;
    return hexWord(at);
  });
  return `0x${hexWord(32)}${hexWord(results.length)}${offsets.join('')}${tuples.join('')}`;
}

type Answer = { success: boolean; data: string } | 'burn' | 'starve';

export interface TokenSpec {
  // balanceOf by block, then holder; a block missing takes the nearest
  // lower one, as state does.
  balances?: Record<number, Record<string, bigint>>;
  decimals?: number | 'revert' | 'garbage';
  // symbol() reverts when unset.
  symbol?: string | { bytes32: string };
  // balanceOf reverts.
  reverts?: boolean;
  // balanceOf burns all the gas, so the whole eth_call fails.
  burns?: boolean;
  // balanceOf burns most of the gas: it and every sub-call after it in the
  // same eth_call fail, while the eth_call succeeds.
  starves?: boolean;
}

export class FakeState {
  natives: Record<number, Record<string, bigint>> = {};
  tokens: Record<string, TokenSpec> = {};
  code: Record<string, string> = {};
  readonly calls: RpcCall[][] = [];
  // Every Multicall3 eth_call answered or refused, with its sub-calls.
  readonly multicalls: { block: number; calls: number; failed: boolean }[] = [];
  // Batches whose every call no provider answers.
  failBatches = 0;
  // Batches that throw, which the enricher does not send again.
  throwBatches = 0;
  // A request error every eth_call answers with, as a node without the
  // state does.
  callError: string | null = null;
  // Every Multicall3 eth_call answers with data that is no aggregate3 result.
  garble = false;

  readonly rpc = {
    batch: (calls: RpcCall[]) => this.batch(calls),
    knownHead: () => this.head,
    freshHead: () => Promise.resolve(this.head),
  } as unknown as RpcService;

  head: number | null = null;

  private atBlock<T>(
    table: Record<number, Record<string, T>>,
    block: number,
    key: string,
  ): T | undefined {
    const blocks = Object.keys(table)
      .map(Number)
      .filter((at) => at <= block)
      .sort((a, b) => b - a);
    for (const at of blocks) {
      if (key in table[at]) {
        return table[at][key];
      }
    }
    return undefined;
  }

  private answer(target: string, data: string, block: number): Answer {
    const selector = data.slice(2, 10);
    const argument = `0x${data.slice(34, 74)}`;
    if (target === MULTICALL3 && selector === '4d2301cc') {
      return {
        success: true,
        data: uintData(this.atBlock(this.natives, block, argument) ?? 0n),
      };
    }
    const token = this.tokens[target];
    if (!token) {
      // No code at the address: the call succeeds with no data.
      return { success: true, data: '' };
    }
    switch (selector) {
      case '70a08231':
        if (token.burns) {
          return 'burn';
        }
        if (token.starves) {
          return 'starve';
        }
        if (token.reverts) {
          return { success: false, data: '' };
        }
        return {
          success: true,
          data: uintData(
            this.atBlock(token.balances ?? {}, block, argument) ?? 0n,
          ),
        };
      case '313ce567':
        if (token.decimals === 'revert') {
          return { success: false, data: '' };
        }
        if (token.decimals === 'garbage') {
          return { success: true, data: 'ff'.repeat(40) };
        }
        return { success: true, data: uintData(token.decimals ?? 18) };
      case '95d89b41':
        if (token.symbol === undefined) {
          return { success: false, data: '' };
        }
        return {
          success: true,
          data:
            typeof token.symbol === 'string'
              ? stringData(token.symbol)
              : bytes32Data(token.symbol.bytes32),
        };
      default:
        return { success: false, data: '' };
    }
  }

  private batch(calls: RpcCall[]): Promise<RpcResult<unknown>[]> {
    this.calls.push(calls);
    if (this.throwBatches > 0) {
      this.throwBatches -= 1;
      return Promise.reject(
        new RpcUnavailableError('every provider failed', []),
      );
    }
    if (this.failBatches > 0) {
      this.failBatches -= 1;
      return Promise.resolve(
        calls.map(() => ({
          ok: false,
          error: new RpcUnavailableError('every provider failed', []),
        })),
      );
    }
    return Promise.resolve(
      calls.map((call): RpcResult<unknown> => {
        const block = Number(call.params[1]);
        if (call.method !== 'eth_call') {
          throw new Error(`unexpected ${call.method}`);
        }
        const { to, data } = call.params[0] as { to?: string; data: string };
        if (this.callError !== null) {
          return {
            ok: false,
            error: new RpcRequestError(-32000, this.callError),
          };
        }
        if (to === undefined) {
          const code = (hex: string) => Buffer.from(hex.slice(2), 'hex');
          const result = runInitcode(code(data), (address) =>
            code(this.code[address] ?? '0x'),
          );
          return { ok: true, result: `0x${result.toString('hex')}` };
        }
        if (to !== MULTICALL3) {
          throw new Error(`eth_call to ${to}`);
        }
        if (this.garble) {
          return { ok: true, result: '0x00' };
        }
        const sub = decodeCalls(data);
        const answers = sub.map((c) => this.answer(c.target, c.data, block));
        const starved = answers.indexOf('starve');
        if (starved !== -1) {
          answers.fill({ success: false, data: '' }, starved);
        }
        const failed = answers.includes('burn');
        this.multicalls.push({ block, calls: sub.length, failed });
        if (failed) {
          return {
            ok: false,
            error: new RpcRequestError(-32000, 'out of gas'),
          };
        }
        return {
          ok: true,
          result: encodeResults(
            answers as { success: boolean; data: string }[],
          ),
        };
      }),
    );
  }
}
