// Blocks and receipts as RPC providers send them, checked field by field:
// a provider's answer is untrusted input. Hex values come out lower-case.

export interface Transaction {
  hash: string;
  from: string;
  to: string | null;
  // Null when the value does not fit a safe integer.
  nonce: number | null;
}

export interface Block {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  miner: string;
  transactions: Transaction[];
  withdrawals: string[];
}

export interface Log {
  address: string;
  topics: string[];
}

export interface Receipt {
  transactionHash: string;
  blockHash: string;
  from: string;
  to: string | null;
  contractAddress: string | null;
  logs: Log[];
}

export class ChainDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChainDataError';
  }
}

const QUANTITY = /^0x[0-9a-f]+$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;

type Fields = Record<string, unknown>;

function fields(value: unknown, what: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ChainDataError(`${what} is not an object`);
  }
  return value as Fields;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ChainDataError(`${what} is not a list`);
  }
  return value;
}

function matching(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ChainDataError(`${what} is malformed`);
  }
  return value.toLowerCase();
}

function quantity(value: unknown, what: string): number | null {
  const number = Number(matching(value, QUANTITY, what));
  return Number.isSafeInteger(number) ? number : null;
}

function safeQuantity(value: unknown, what: string): number {
  const number = quantity(value, what);
  if (number === null) {
    throw new ChainDataError(`${what} is out of range`);
  }
  return number;
}

function address(value: unknown, what: string): string {
  return matching(value, ADDRESS, what);
}

function optionalAddress(value: unknown, what: string): string | null {
  return value === null || value === undefined ? null : address(value, what);
}

function parseTransaction(value: unknown, index: number): Transaction {
  const what = `transaction ${index}`;
  const tx = fields(value, what);
  return {
    hash: matching(tx.hash, HASH, `${what} hash`),
    from: address(tx.from, `${what} from`),
    to: optionalAddress(tx.to, `${what} to`),
    nonce: quantity(tx.nonce, `${what} nonce`),
  };
}

function headerFields(block: Fields): Omit<Block, 'transactions'> {
  const withdrawals =
    block.withdrawals === undefined || block.withdrawals === null
      ? []
      : list(block.withdrawals, 'withdrawals');
  return {
    number: safeQuantity(block.number, 'the block number'),
    hash: matching(block.hash, HASH, 'the block hash'),
    parentHash: matching(block.parentHash, HASH, 'the parent hash'),
    timestamp: safeQuantity(block.timestamp, 'the timestamp'),
    miner: address(block.miner, 'the miner'),
    withdrawals: withdrawals.map((item, i) =>
      address(fields(item, `withdrawal ${i}`).address, `withdrawal ${i}`),
    ),
  };
}

// A block fetched with full transactions.
export function parseBlock(value: unknown): Block {
  const block = fields(value, 'the block');
  return {
    ...headerFields(block),
    transactions: list(block.transactions, 'transactions').map(
      parseTransaction,
    ),
  };
}

export interface BlockHeader extends Omit<Block, 'transactions'> {
  transactionHashes: string[];
}

// A block fetched with transaction hashes only.
export function parseHeader(value: unknown): BlockHeader {
  const block = fields(value, 'the block');
  return {
    ...headerFields(block),
    transactionHashes: list(block.transactions, 'transactions').map((hash, i) =>
      matching(hash, HASH, `transaction ${i} hash`),
    ),
  };
}

export function parseReceipts(value: unknown): Receipt[] {
  return list(value, 'the receipts').map((item, i) => {
    const what = `receipt ${i}`;
    const receipt = fields(item, what);
    return {
      transactionHash: matching(receipt.transactionHash, HASH, `${what} hash`),
      blockHash: matching(receipt.blockHash, HASH, `${what} block hash`),
      from: address(receipt.from, `${what} from`),
      to: optionalAddress(receipt.to, `${what} to`),
      contractAddress: optionalAddress(
        receipt.contractAddress,
        `${what} contract`,
      ),
      logs: list(receipt.logs, `${what} logs`).map((entry, j) => {
        const log = fields(entry, `${what} log ${j}`);
        return {
          address: address(log.address, `${what} log ${j} address`),
          topics: list(log.topics, `${what} log ${j} topics`).map((topic) =>
            matching(topic, HASH, `${what} log ${j} topic`),
          ),
        };
      }),
    };
  });
}

// Receipts that belong to the block, one per transaction in its order. A
// pool may take the two from providers on different forks near the head.
export function receiptsMatch(block: Block, receipts: Receipt[]): boolean {
  return (
    receipts.length === block.transactions.length &&
    receipts.every(
      (receipt, i) =>
        receipt.blockHash === block.hash &&
        receipt.transactionHash === block.transactions[i].hash,
    )
  );
}

// The block of a header, its transactions taken from the receipts, which
// carry the sender and the recipient but no nonce. Null when the receipts
// are not the block's.
export function blockFromReceipts(
  header: BlockHeader,
  receipts: Receipt[],
): Block | null {
  const { transactionHashes, ...rest } = header;
  const fits =
    receipts.length === transactionHashes.length &&
    receipts.every(
      (receipt, i) =>
        receipt.blockHash === header.hash &&
        receipt.transactionHash === transactionHashes[i],
    );
  return fits
    ? {
        ...rest,
        transactions: receipts.map((receipt) => ({
          hash: receipt.transactionHash,
          from: receipt.from,
          to: receipt.to,
          nonce: null,
        })),
      }
    : null;
}
