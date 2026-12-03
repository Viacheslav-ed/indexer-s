export interface Migration {
  name: string;
  sql: string;
}

// Applied in this order, each once. An applied migration is never edited:
// a change is a new entry at the end. Each runs in a transaction under the
// pool's statement timeout; a longer one raises it with `set local`.
// The state tables are updated in place on every block: free space in each
// page keeps those updates HOT, with no new index entry.
export const MIGRATIONS: Migration[] = [
  {
    name: '0001_state',
    sql: `
      create table chains (
        chain_id int primary key,
        name text not null
      );

      create table addresses (
        chain_id int not null,
        address bytea not null check (octet_length(address) = 20),
        kind smallint not null default 0,
        first_block bigint not null,
        last_block bigint not null,
        nonce bigint,
        native numeric(78, 0) check (native >= 0),
        native_block bigint,
        snapshot_block bigint,
        primary key (chain_id, address)
      ) with (fillfactor = 90);

      create table tokens (
        chain_id int not null,
        address bytea not null check (octet_length(address) = 20),
        symbol text,
        decimals smallint,
        listed boolean not null default false,
        primary key (chain_id, address)
      );

      create table token_balances (
        chain_id int not null,
        address bytea not null check (octet_length(address) = 20),
        token bytea not null check (octet_length(token) = 20),
        balance numeric(78, 0) not null check (balance >= 0),
        block bigint not null,
        primary key (chain_id, address, token)
      ) with (fillfactor = 90);

      create table checkpoints (
        chain_id int not null,
        name text not null,
        block bigint not null,
        primary key (chain_id, name)
      );
    `,
  },
];
