import { type MergedBatch } from './write-records';

export interface Queryable {
  query(sql: string, params: unknown[]): Promise<{ rowCount: number | null }>;
}

export interface WrittenRows {
  addresses: number;
  natives: number;
  tokenBalances: number;
  snapshots: number;
  tokens: number;
}

// Every WHERE below skips a row the record would not change, so a batch
// written again rewrites nothing. At an equal block a different value wins:
// it is a later read of the same block number, after a reorganisation.

const UPSERT_ADDRESSES = `
  insert into addresses as t (chain_id, address, first_block, last_block, nonce)
  select $1, v.address, v.first_block, v.last_block, v.nonce
  from unnest($2::bytea[], $3::bigint[], $4::bigint[], $5::bigint[])
    as v(address, first_block, last_block, nonce)
  on conflict (chain_id, address) do update set
    first_block = least(t.first_block, excluded.first_block),
    last_block = greatest(t.last_block, excluded.last_block),
    nonce = greatest(t.nonce, excluded.nonce)
  where excluded.first_block < t.first_block
    or excluded.last_block > t.last_block
    or excluded.nonce > coalesce(t.nonce, -1)
`;

// A balance of an address with no row yet creates the row. A balance read
// is no activity, so last_block starts at 0; the address record that follows
// sets it, and lowers first_block, through greatest and least.
const UPSERT_NATIVES = `
  insert into addresses as t
    (chain_id, address, first_block, last_block, native, native_block)
  select $1, v.address, v.block, 0, v.balance, v.block
  from unnest($2::bytea[], $3::numeric[], $4::bigint[])
    as v(address, balance, block)
  on conflict (chain_id, address) do update set
    native = excluded.native,
    native_block = excluded.native_block
  where t.native_block is null
    or excluded.native_block > t.native_block
    or (excluded.native_block = t.native_block and excluded.native <> t.native)
`;

const UPSERT_TOKEN_BALANCES = `
  insert into token_balances as t (chain_id, address, token, balance, block)
  select $1, v.address, v.token, v.balance, v.block
  from unnest($2::bytea[], $3::bytea[], $4::numeric[], $5::bigint[])
    as v(address, token, balance, block)
  on conflict (chain_id, address, token) do update set
    balance = excluded.balance,
    block = excluded.block
  where excluded.block > t.block
    or (excluded.block = t.block and excluded.balance <> t.balance)
`;

// Creates the row as UPSERT_NATIVES does. snapshot_block keeps the newest
// snapshot, so kind is what the newest code says.
const UPSERT_SNAPSHOTS = `
  insert into addresses as t
    (chain_id, address, first_block, last_block, kind, snapshot_block)
  select $1, v.address, v.block, 0, v.kind, v.block
  from unnest($2::bytea[], $3::smallint[], $4::bigint[])
    as v(address, kind, block)
  on conflict (chain_id, address) do update set
    kind = excluded.kind,
    snapshot_block = excluded.snapshot_block
  where t.snapshot_block is null
    or excluded.snapshot_block > t.snapshot_block
    or (excluded.snapshot_block = t.snapshot_block and excluded.kind <> t.kind)
`;

// A value a later read failed to get keeps the one read before.
const UPSERT_TOKENS = `
  insert into tokens as t (chain_id, address, symbol, decimals, listed)
  select $1, v.address, v.symbol, v.decimals, v.listed
  from unnest($2::bytea[], $3::text[], $4::smallint[], $5::boolean[])
    as v(address, symbol, decimals, listed)
  on conflict (chain_id, address) do update set
    symbol = coalesce(excluded.symbol, t.symbol),
    decimals = coalesce(excluded.decimals, t.decimals),
    listed = excluded.listed
  where (t.symbol, t.decimals, t.listed) is distinct from
    (coalesce(excluded.symbol, t.symbol),
     coalesce(excluded.decimals, t.decimals),
     excluded.listed)
`;

export async function writeBatch(
  client: Queryable,
  chainId: number,
  batch: MergedBatch,
): Promise<WrittenRows> {
  const written: WrittenRows = {
    addresses: 0,
    natives: 0,
    tokenBalances: 0,
    snapshots: 0,
    tokens: 0,
  };

  if (batch.addresses.length > 0) {
    const rows = batch.addresses;
    const result = await client.query(UPSERT_ADDRESSES, [
      chainId,
      rows.map((row) => row.address),
      rows.map((row) => row.firstBlock),
      rows.map((row) => row.lastBlock),
      rows.map((row) => row.nonce),
    ]);
    written.addresses = result.rowCount ?? 0;
  }

  if (batch.natives.length > 0) {
    const rows = batch.natives;
    const result = await client.query(UPSERT_NATIVES, [
      chainId,
      rows.map((row) => row.address),
      rows.map((row) => row.balance),
      rows.map((row) => row.block),
    ]);
    written.natives = result.rowCount ?? 0;
  }

  if (batch.tokenBalances.length > 0) {
    const rows = batch.tokenBalances;
    const result = await client.query(UPSERT_TOKEN_BALANCES, [
      chainId,
      rows.map((row) => row.address),
      rows.map((row) => row.token),
      rows.map((row) => row.balance),
      rows.map((row) => row.block),
    ]);
    written.tokenBalances = result.rowCount ?? 0;
  }

  if (batch.snapshots.length > 0) {
    const rows = batch.snapshots;
    const result = await client.query(UPSERT_SNAPSHOTS, [
      chainId,
      rows.map((row) => row.address),
      rows.map((row) => row.kind),
      rows.map((row) => row.block),
    ]);
    written.snapshots = result.rowCount ?? 0;
  }

  if (batch.tokens.length > 0) {
    const rows = batch.tokens;
    const result = await client.query(UPSERT_TOKENS, [
      chainId,
      rows.map((row) => row.address),
      rows.map((row) => row.symbol),
      rows.map((row) => row.decimals),
      rows.map((row) => row.listed),
    ]);
    written.tokens = result.rowCount ?? 0;
  }

  return written;
}
