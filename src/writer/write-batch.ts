import { type MergedBatch } from './write-records';

export interface Queryable {
  query(sql: string, params: unknown[]): Promise<{ rowCount: number | null }>;
}

export interface WrittenRows {
  addresses: number;
  natives: number;
  tokenBalances: number;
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

export async function writeBatch(
  client: Queryable,
  chainId: number,
  batch: MergedBatch,
): Promise<WrittenRows> {
  const written: WrittenRows = { addresses: 0, natives: 0, tokenBalances: 0 };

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

  return written;
}
