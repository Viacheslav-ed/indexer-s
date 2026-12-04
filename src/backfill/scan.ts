import { extractActivity } from '../live/extract';
import {
  blockFromReceipts,
  ChainDataError,
  parseHeader,
  parseReceipts,
} from '../live/chain-data';
import { type RpcResult, type RpcService } from '../rpc/rpc.service';

// Blocks in one pool batch. A recent block's receipts run to about 1 MB (an
// estimate), and two batches are in flight at once: the one parsed and the
// next.
export const FETCH_BLOCKS = 50;

export interface BlockRange {
  // Both ends are included.
  from: number;
  to: number;
}

export interface Span {
  first: number;
  last: number;
}

export interface ScannedRange {
  // Every address active in the range, with the first and last block it was
  // active in.
  addresses: Map<string, Span>;
  blocks: number;
  transactions: number;
  logs: number;
}

function unwrap(result: RpcResult<unknown>): unknown {
  if (!result.ok) {
    throw result.error;
  }
  return result.result;
}

// Finds the active addresses of the range from its headers and receipts:
// the receipts carry the sender and the recipient, so the transactions are
// not fetched. Throws on the first block it cannot read, so the range is
// done whole or not at all.
export async function scanRange(
  rpc: RpcService,
  range: BlockRange,
  signal: AbortSignal,
): Promise<ScannedRange> {
  const scanned: ScannedRange = {
    addresses: new Map(),
    blocks: 0,
    transactions: 0,
    logs: 0,
  };
  const fetch = (first: number) => {
    const numbers: number[] = [];
    for (
      let n = first;
      n <= Math.min(range.to, first + FETCH_BLOCKS - 1);
      n++
    ) {
      numbers.push(n);
    }
    const answers = rpc.batch(
      numbers.flatMap((number) => {
        const tag = `0x${number.toString(16)}`;
        return [
          {
            method: 'eth_getBlockByNumber',
            params: [tag, false],
            required: true,
          },
          { method: 'eth_getBlockReceipts', params: [tag], required: true },
        ];
      }),
    );
    // Awaited later, or never when an earlier batch throws.
    void answers.catch(() => undefined);
    return { numbers, answers };
  };

  // The next batch is fetched while this one is parsed.
  signal.throwIfAborted();
  let next = range.from <= range.to ? fetch(range.from) : null;
  while (next !== null) {
    const { numbers, answers: pending } = next;
    const following = numbers[numbers.length - 1] + 1;
    next = following <= range.to ? fetch(following) : null;
    const answers = await pending;
    signal.throwIfAborted();
    numbers.forEach((number, i) => {
      const header = parseHeader(unwrap(answers[2 * i]));
      if (header.number !== number) {
        throw new ChainDataError(
          `asked for block ${number}, got block ${header.number}`,
        );
      }
      const receipts = parseReceipts(unwrap(answers[2 * i + 1]));
      const block = blockFromReceipts(header, receipts);
      if (block === null) {
        throw new ChainDataError(
          `the receipts of block ${number} ${header.hash} do not match it`,
        );
      }
      const activity = extractActivity(block, receipts);
      for (const address of activity.addresses.keys()) {
        const span = scanned.addresses.get(address);
        if (span) {
          span.first = Math.min(span.first, number);
          span.last = Math.max(span.last, number);
        } else {
          scanned.addresses.set(address, { first: number, last: number });
        }
      }
      scanned.blocks += 1;
      scanned.transactions += activity.transactions;
      scanned.logs += activity.logs;
    });
  }
  return scanned;
}
