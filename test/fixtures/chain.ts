import { createHash } from 'node:crypto';

// Blocks and receipts in the shape RPC providers send them, built from a
// short description so a test can lay out forks of a chain.

export const TRANSFER =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const TRANSFER_SINGLE =
  '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';

export function addr(name: string): string {
  return `0x${createHash('sha256').update(`address:${name}`).digest('hex').slice(0, 40)}`;
}

function hash(text: string): string {
  return `0x${createHash('sha256').update(text).digest('hex')}`;
}

export function topic(address: string): string {
  return `0x${'0'.repeat(24)}${address.slice(2)}`;
}

export interface LogSpec {
  address: string;
  topics: string[];
}

export function erc20Transfer(
  token: string,
  from: string,
  to: string,
): LogSpec {
  return { address: token, topics: [TRANSFER, topic(from), topic(to)] };
}

export interface TxSpec {
  from: string;
  to: string | null;
  nonce: number;
  created?: string;
  logs?: LogSpec[];
}

export interface BlockSpec {
  number: number;
  // Names the fork, so the same number on two forks gets two hashes.
  fork: string;
  parentHash: string;
  miner: string;
  txs?: TxSpec[];
  withdrawals?: string[];
}

export interface RpcBlock {
  hash: string;
  block: Record<string, unknown>;
  // The block as eth_getBlockByNumber sends it with transaction hashes only.
  header: Record<string, unknown>;
  receipts: Record<string, unknown>[];
}

const hex = (n: number) => `0x${n.toString(16)}`;

export function rpcBlock(spec: BlockSpec): RpcBlock {
  const blockHash = hash(`block:${spec.number}:${spec.fork}`);
  const txs = spec.txs ?? [];
  const txHashes = txs.map((tx) => hash(`tx:${tx.from}:${tx.nonce}`));
  const block = {
    number: hex(spec.number),
    hash: blockHash,
    parentHash: spec.parentHash,
    timestamp: hex(1_700_000_000 + spec.number * 12),
    miner: spec.miner,
    transactions: txs.map((tx, i) => ({
      hash: txHashes[i],
      from: tx.from,
      to: tx.to,
      nonce: hex(tx.nonce),
      value: '0x0',
    })),
    withdrawals: (spec.withdrawals ?? []).map((address, i) => ({
      index: hex(i),
      address,
      amount: '0x1',
    })),
  };
  return {
    hash: blockHash,
    block,
    header: { ...block, transactions: txHashes },
    receipts: txs.map((tx, i) => ({
      transactionHash: txHashes[i],
      blockHash,
      blockNumber: hex(spec.number),
      from: tx.from,
      to: tx.to,
      contractAddress: tx.created ?? null,
      status: '0x1',
      logs: (tx.logs ?? []).map((log) => ({
        ...log,
        data: `0x${'0'.repeat(64)}`,
      })),
    })),
  };
}

// Builds a run of blocks on one fork, each the parent of the next.
export function forkFrom(
  parentHash: string,
  fork: string,
  specs: Omit<BlockSpec, 'fork' | 'parentHash'>[],
): RpcBlock[] {
  const blocks: RpcBlock[] = [];
  let parent = parentHash;
  for (const spec of specs) {
    const block = rpcBlock({ ...spec, fork, parentHash: parent });
    blocks.push(block);
    parent = block.hash;
  }
  return blocks;
}
