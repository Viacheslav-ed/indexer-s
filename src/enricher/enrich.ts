import { type TouchedRecord } from '../live/live-store';
import { RpcRequestError } from '../rpc/rpc.errors';
import { type RpcService } from '../rpc/rpc.service';
import { ADDRESS_KINDS, type AddressKind } from '../writer/write-records';
import {
  callWithAddress,
  decodeDecimals,
  decodeSymbol,
  decodeUint,
  MULTICALL3,
  SELECTORS,
  type SubCall,
} from './abi';
import { blockTag, type MulticallJob, runMulticalls } from './multicall';

// Sub-calls in one eth_call. A balanceOf costs about 10k gas (an estimate),
// so a full call stays far below the gas cap of public providers.
export const CALLS_PER_MULTICALL = 300;
// A full node keeps the state of about the last 128 blocks. A read for an
// older block goes to this many blocks below the head instead: the balance
// is then newer than asked, which the writer takes.
export const RECENT_STATE_BLOCKS = 64;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DELEGATION = /^0xef0100[0-9a-f]{40}$/i;
const CODE = /^0x([0-9a-f]{2})*$/i;

export type ReadKind = 'native' | 'balance' | 'decimals' | 'symbol' | 'code';

// The records the writer takes, as they go on the writes stream.
export type OutRecord =
  | { type: 'native'; address: string; balance: string; block: number }
  | {
      type: 'token_balance';
      address: string;
      token: string;
      balance: string;
      block: number;
    }
  | { type: 'snapshot'; address: string; kind: AddressKind; block: number }
  | {
      type: 'token';
      address: string;
      symbol: string | null;
      decimals: number | null;
      listed: boolean;
    };

export interface Enriched {
  records: OutRecord[];
  // Tokens whose metadata the records hold, for the token filter.
  newTokens: string[];
  addresses: number;
  snapshots: number;
  failed: Partial<Record<ReadKind, number>>;
}

export interface EnrichOptions {
  listed: readonly string[];
  head: number | null;
  // Tells, for each token, whether its metadata was read before.
  knownTokens: (tokens: string[]) => Promise<boolean[]>;
  observe: (calls: number) => void;
}

interface Pair {
  address: string;
  token: string;
  // A pair only a snapshot asks for is written when the balance is not
  // zero: no row means zero, and a row for each listed token of every
  // address would fill the table.
  zeroToo: boolean;
}

interface BlockReads {
  natives: Set<string>;
  // By `${address}:${token}`.
  balances: Map<string, Pair>;
  snapshots: Set<string>;
}

function isBlock(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function toAddress(value: unknown): string | null {
  return typeof value === 'string' && ADDRESS.test(value)
    ? value.toLowerCase()
    : null;
}

// Returns null for anything that is not a well-formed touched record.
export function parseTouched(value: unknown): TouchedRecord | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const address = toAddress(raw.address);
  if (!address || !isBlock(raw.block)) {
    return null;
  }
  switch (raw.type) {
    case 'native':
    case 'new':
      return { type: raw.type, address, block: raw.block };
    case 'token': {
      const token = toAddress(raw.token);
      return token ? { type: 'token', address, token, block: raw.block } : null;
    }
    default:
      return null;
  }
}

// Null for an answer that is not code, which a broken provider sends.
function kindOf(code: unknown): AddressKind | null {
  if (typeof code !== 'string' || !CODE.test(code)) {
    return null;
  }
  if (code === '0x') {
    return ADDRESS_KINDS.eoa;
  }
  return DELEGATION.test(code)
    ? ADDRESS_KINDS.delegated
    : ADDRESS_KINDS.contract;
}

function plan(
  records: TouchedRecord[],
  listed: readonly string[],
  at: (block: number) => number,
): Map<number, BlockReads> {
  const blocks = new Map<number, BlockReads>();
  const reads = (block: number) => {
    let entry = blocks.get(block);
    if (!entry) {
      entry = { natives: new Set(), balances: new Map(), snapshots: new Set() };
      blocks.set(block, entry);
    }
    return entry;
  };
  for (const record of records) {
    const block = reads(at(record.block));
    switch (record.type) {
      case 'native':
        block.natives.add(record.address);
        break;
      case 'token':
        block.balances.set(`${record.address}:${record.token}`, {
          address: record.address,
          token: record.token,
          zeroToo: true,
        });
        break;
      case 'new':
        block.natives.add(record.address);
        block.snapshots.add(record.address);
        for (const token of listed) {
          const key = `${record.address}:${token}`;
          if (!block.balances.has(key)) {
            block.balances.set(key, {
              address: record.address,
              token,
              zeroToo: false,
            });
          }
        }
        break;
    }
  }
  return blocks;
}

// Reads what the touched records ask for and returns the records for the
// writer. A read that fails is left out and counted; only a provider
// failure throws, and the caller retries the whole batch.
export async function enrich(
  rpc: RpcService,
  touched: TouchedRecord[],
  options: EnrichOptions,
): Promise<Enriched> {
  const { head } = options;
  const at = (block: number) =>
    head === null ? block : Math.max(block, head - RECENT_STATE_BLOCKS);
  const blocks = [...plan(touched, options.listed, at)];
  const failed: Enriched['failed'] = {};
  if (blocks.length === 0) {
    return { records: [], newTokens: [], addresses: 0, snapshots: 0, failed };
  }
  const fail = (kind: ReadKind) => {
    failed[kind] = (failed[kind] ?? 0) + 1;
  };

  const tokens = [
    ...new Set(
      blocks.flatMap(([, reads]) =>
        [...reads.balances.values()].map((pair) => pair.token),
      ),
    ),
  ];
  const known = await options.knownTokens(tokens);
  const newTokens = tokens.filter((_, i) => !known[i]);
  const latest = Math.max(...blocks.map(([block]) => block));

  const jobs: MulticallJob[] = blocks.map(([block, reads]) => ({
    block,
    calls: [
      ...[...reads.natives].map(
        (address): SubCall => ({
          target: MULTICALL3,
          data: callWithAddress(SELECTORS.getEthBalance, address),
        }),
      ),
      ...[...reads.balances.values()].map(
        (pair): SubCall => ({
          target: pair.token,
          data: callWithAddress(SELECTORS.balanceOf, pair.address),
        }),
      ),
    ],
  }));
  if (newTokens.length > 0) {
    jobs.push({
      block: latest,
      calls: newTokens.flatMap((token) => [
        { target: token, data: `0x${SELECTORS.decimals}` },
        { target: token, data: `0x${SELECTORS.symbol}` },
      ]),
    });
  }

  const codeCalls = blocks.flatMap(([block, reads]) =>
    [...reads.snapshots].map((address) => ({
      method: 'eth_getCode',
      params: [address, blockTag(block)],
    })),
  );
  const [results, codes] = await Promise.all([
    runMulticalls(rpc, jobs, CALLS_PER_MULTICALL, options.observe),
    codeCalls.length > 0 ? rpc.batch(codeCalls) : Promise.resolve([]),
  ]);

  const records: OutRecord[] = [];
  let code = 0;
  let addresses = 0;
  let snapshots = 0;
  blocks.forEach(([block, reads], index) => {
    const answers = results[index];
    const seen = new Set<string>();
    let i = 0;
    for (const address of reads.natives) {
      seen.add(address);
      const balance = decodeUint(answers[i++]);
      if (balance === null) {
        fail('native');
        continue;
      }
      records.push({
        type: 'native',
        address,
        balance: balance.toString(),
        block,
      });
    }
    for (const { address, token, zeroToo } of reads.balances.values()) {
      seen.add(address);
      const balance = decodeUint(answers[i++]);
      if (balance === null) {
        fail('balance');
        continue;
      }
      if (balance === 0n && !zeroToo) {
        continue;
      }
      records.push({
        type: 'token_balance',
        address,
        token,
        balance: balance.toString(),
        block,
      });
    }
    addresses += seen.size;
    // A failed code read writes no snapshot: an unknown kind at a newer
    // block would replace a known one.
    for (const address of reads.snapshots) {
      const answer = codes[code++];
      if (!answer.ok && !(answer.error instanceof RpcRequestError)) {
        throw answer.error;
      }
      const kind = answer.ok ? kindOf(answer.result) : null;
      if (kind === null) {
        fail('code');
        continue;
      }
      snapshots += 1;
      records.push({ type: 'snapshot', address, kind, block });
    }
  });

  // A read that failed here failed alone, so the token does not answer it:
  // the token is known from now on, with null for what it did not answer.
  if (newTokens.length > 0) {
    const answers = results[results.length - 1];
    const listed = new Set(options.listed);
    newTokens.forEach((token, i) => {
      const decimals = decodeDecimals(answers[2 * i]);
      const symbol = decodeSymbol(answers[2 * i + 1]);
      if (decimals === null) {
        fail('decimals');
      }
      if (symbol === null) {
        fail('symbol');
      }
      records.push({
        type: 'token',
        address: token,
        symbol,
        decimals,
        listed: listed.has(token),
      });
    });
  }

  return {
    records,
    newTokens,
    addresses,
    snapshots,
    failed,
  };
}
