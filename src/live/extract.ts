import { type Block, type Receipt } from './chain-data';

export interface TokenHolder {
  address: string;
  token: string;
}

export interface BlockActivity {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  // Every address active in the block, with the sender's next nonce or null.
  addresses: Map<string, number | null>;
  // Addresses whose native balance the block may have changed.
  natives: Set<string>;
  // ERC-20 balances the block may have changed, one per (address, token).
  tokenBalances: TokenHolder[];
  transactions: number;
  logs: number;
}

// keccak256 of the event signatures.
const TRANSFER =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TRANSFER_SINGLE =
  '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';
const TRANSFER_BATCH =
  '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb';

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const TOPIC_PADDING = '0'.repeat(24);

// An indexed address is the low 20 bytes of its topic; a topic with other
// high bytes is not an address, so the log is not a standard transfer.
function topicAddress(topic: string): string | null {
  return topic.slice(2, 26) === TOPIC_PADDING ? `0x${topic.slice(26)}` : null;
}

// The addresses, balances and nonces a block touched (decision D5 of the
// plan). The zero address marks mints and burns and is no participant.
export function extractActivity(
  block: Block,
  receipts: Receipt[],
): BlockActivity {
  const addresses = new Map<string, number | null>();
  const natives = new Set<string>();
  const tokenBalances = new Map<string, TokenHolder>();

  const touch = (address: string | null, native: boolean) => {
    if (address === null || address === ZERO_ADDRESS) {
      return;
    }
    if (!addresses.has(address)) {
      addresses.set(address, null);
    }
    if (native) {
      natives.add(address);
    }
  };

  touch(block.miner, true);
  block.withdrawals.forEach((address) => touch(address, true));

  block.transactions.forEach((tx, i) => {
    touch(tx.from, true);
    touch(tx.to, true);
    touch(receipts[i]?.contractAddress ?? null, true);
    if (tx.nonce !== null && tx.from !== ZERO_ADDRESS) {
      const next = tx.nonce + 1;
      const known = addresses.get(tx.from) ?? null;
      if (known === null || next > known) {
        addresses.set(tx.from, next);
      }
    }
  });

  let logs = 0;
  for (const receipt of receipts) {
    for (const log of receipt.logs) {
      logs += 1;
      const [topic0, ...indexed] = log.topics;
      const holders =
        topic0 === TRANSFER && (indexed.length === 2 || indexed.length === 3)
          ? [indexed[0], indexed[1]]
          : (topic0 === TRANSFER_SINGLE || topic0 === TRANSFER_BATCH) &&
              indexed.length === 3
            ? [indexed[1], indexed[2]]
            : [];
      const parsed = holders.map(topicAddress);
      if (parsed.some((holder) => holder === null)) {
        continue;
      }
      // Two indexed topics make an ERC-20 Transfer; ERC-721 indexes the
      // token id too, and NFT balances are not kept (decision D6).
      const erc20 = topic0 === TRANSFER && indexed.length === 2;
      for (const holder of parsed as string[]) {
        touch(holder, false);
        if (erc20 && holder !== ZERO_ADDRESS) {
          tokenBalances.set(`${holder}:${log.address}`, {
            address: holder,
            token: log.address,
          });
        }
      }
    }
  }

  return {
    number: block.number,
    hash: block.hash,
    parentHash: block.parentHash,
    timestamp: block.timestamp,
    addresses,
    natives,
    tokenBalances: [...tokenBalances.values()],
    transactions: block.transactions.length,
    logs,
  };
}
