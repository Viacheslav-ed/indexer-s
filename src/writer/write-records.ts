// The records other processes put on the writes stream. Every value but a
// token's metadata is a state at a block: the writer keeps the newest and
// ignores older ones, so a record written twice or out of order changes
// nothing.
export type WriteRecord =
  // The address took part in the block; nonce is the sender's next nonce.
  | { type: 'address'; address: Buffer; block: number; nonce?: number }
  // The native balance at the block.
  | { type: 'native'; address: Buffer; balance: string; block: number }
  // The balance of an ERC-20 token at the block.
  | {
      type: 'token_balance';
      address: Buffer;
      token: Buffer;
      balance: string;
      block: number;
    }
  // A full balance snapshot of an address was read at the block; kind is
  // what its code at that block says.
  | { type: 'snapshot'; address: Buffer; kind: AddressKind; block: number }
  // A token's metadata; null where the token did not answer, which keeps
  // the value written before.
  | {
      type: 'token';
      address: Buffer;
      symbol: string | null;
      decimals: number | null;
      listed: boolean;
    };

export const ADDRESS_KINDS = {
  unknown: 0,
  eoa: 1,
  contract: 2,
  // An EOA whose code is an EIP-7702 delegation.
  delegated: 3,
} as const;

export type AddressKind = (typeof ADDRESS_KINDS)[keyof typeof ADDRESS_KINDS];

export interface AddressRow {
  address: Buffer;
  firstBlock: number;
  lastBlock: number;
  nonce: number | null;
}

export interface NativeRow {
  address: Buffer;
  balance: string;
  block: number;
}

export interface TokenBalanceRow {
  address: Buffer;
  token: Buffer;
  balance: string;
  block: number;
}

export interface SnapshotRow {
  address: Buffer;
  kind: AddressKind;
  block: number;
}

export interface TokenRow {
  address: Buffer;
  symbol: string | null;
  decimals: number | null;
  listed: boolean;
}

// One row per key: PostgreSQL refuses an upsert that touches a row twice.
export interface MergedBatch {
  addresses: AddressRow[];
  natives: NativeRow[];
  tokenBalances: TokenBalanceRow[];
  snapshots: SnapshotRow[];
  tokens: TokenRow[];
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// uint256 has at most 78 digits, which numeric(78,0) holds.
const AMOUNT = /^(0|[1-9]\d{0,77})$/;
// The bounds of a token symbol, which any contract chooses. Control,
// format (such as bidirectional overrides) and separator characters could
// forge a log line or reorder the text of a page.
export const MAX_SYMBOL_CHARS = 32;
export const UNSAFE_SYMBOL_CHARS = /[\p{C}\p{Zl}\p{Zp}]/u;
const KINDS = new Set<unknown>(Object.values(ADDRESS_KINDS));

function isBlock(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function toAddress(value: unknown): Buffer | null {
  return typeof value === 'string' && ADDRESS.test(value)
    ? Buffer.from(value.slice(2), 'hex')
    : null;
}

function isAmount(value: unknown): value is string {
  return typeof value === 'string' && AMOUNT.test(value);
}

function isSymbol(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === 'string' &&
      value.length > 0 &&
      [...value].length <= MAX_SYMBOL_CHARS &&
      !UNSAFE_SYMBOL_CHARS.test(value))
  );
}

function isDecimals(value: unknown): value is number | null {
  return (
    value === null ||
    (Number.isInteger(value) &&
      (value as number) >= 0 &&
      (value as number) <= 255)
  );
}

// Returns null for anything that is not a well-formed record.
export function parseRecord(value: unknown): WriteRecord | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const address = toAddress(raw.address);
  if (!address) {
    return null;
  }
  if (raw.type === 'token') {
    return isSymbol(raw.symbol) &&
      isDecimals(raw.decimals) &&
      typeof raw.listed === 'boolean'
      ? {
          type: 'token',
          address,
          symbol: raw.symbol,
          decimals: raw.decimals,
          listed: raw.listed,
        }
      : null;
  }
  if (!isBlock(raw.block)) {
    return null;
  }

  switch (raw.type) {
    case 'address':
      if (raw.nonce !== undefined && !isBlock(raw.nonce)) {
        return null;
      }
      return {
        type: 'address',
        address,
        block: raw.block,
        ...(raw.nonce === undefined ? {} : { nonce: raw.nonce }),
      };
    case 'native':
      return isAmount(raw.balance)
        ? { type: 'native', address, balance: raw.balance, block: raw.block }
        : null;
    case 'token_balance': {
      const token = toAddress(raw.token);
      return token && isAmount(raw.balance)
        ? {
            type: 'token_balance',
            address,
            token,
            balance: raw.balance,
            block: raw.block,
          }
        : null;
    }
    case 'snapshot':
      return KINDS.has(raw.kind)
        ? {
            type: 'snapshot',
            address,
            kind: raw.kind as AddressKind,
            block: raw.block,
          }
        : null;
    default:
      return null;
  }
}

export function mergeRecords(records: WriteRecord[]): MergedBatch {
  const addresses = new Map<string, AddressRow>();
  const natives = new Map<string, NativeRow>();
  const tokenBalances = new Map<string, TokenBalanceRow>();
  const snapshots = new Map<string, SnapshotRow>();
  const tokens = new Map<string, TokenRow>();

  for (const record of records) {
    const key = record.address.toString('hex');
    switch (record.type) {
      case 'address': {
        const nonce = record.nonce ?? null;
        const row = addresses.get(key);
        if (!row) {
          addresses.set(key, {
            address: record.address,
            firstBlock: record.block,
            lastBlock: record.block,
            nonce,
          });
          break;
        }
        row.firstBlock = Math.min(row.firstBlock, record.block);
        row.lastBlock = Math.max(row.lastBlock, record.block);
        if (nonce !== null && (row.nonce === null || nonce > row.nonce)) {
          row.nonce = nonce;
        }
        break;
      }
      case 'native': {
        const row = natives.get(key);
        // At an equal block the later record wins, as in stream order.
        if (!row || record.block >= row.block) {
          natives.set(key, {
            address: record.address,
            balance: record.balance,
            block: record.block,
          });
        }
        break;
      }
      case 'token_balance': {
        const pair = `${key}:${record.token.toString('hex')}`;
        const row = tokenBalances.get(pair);
        if (!row || record.block >= row.block) {
          tokenBalances.set(pair, {
            address: record.address,
            token: record.token,
            balance: record.balance,
            block: record.block,
          });
        }
        break;
      }
      case 'snapshot': {
        const row = snapshots.get(key);
        if (!row || record.block >= row.block) {
          snapshots.set(key, {
            address: record.address,
            kind: record.kind,
            block: record.block,
          });
        }
        break;
      }
      case 'token': {
        // Metadata has no block: the later record wins, except where it
        // failed to read a value.
        const row = tokens.get(key);
        tokens.set(key, {
          address: record.address,
          symbol: record.symbol ?? row?.symbol ?? null,
          decimals: record.decimals ?? row?.decimals ?? null,
          listed: record.listed,
        });
        break;
      }
    }
  }

  // In key order, so two transactions lock the rows of one statement in the
  // same order; a deadlock between them stays possible across statements.
  const byAddress = (a: { address: Buffer }, b: { address: Buffer }) =>
    Buffer.compare(a.address, b.address);
  return {
    addresses: [...addresses.values()].sort(byAddress),
    natives: [...natives.values()].sort(byAddress),
    tokenBalances: [...tokenBalances.values()].sort(
      (a, b) => byAddress(a, b) || Buffer.compare(a.token, b.token),
    ),
    snapshots: [...snapshots.values()].sort(byAddress),
    tokens: [...tokens.values()].sort(byAddress),
  };
}
