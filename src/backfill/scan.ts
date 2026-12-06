import { setTimeout as sleep } from 'node:timers/promises';
import { extractActivity } from '../live/extract';
import {
  blockFromReceipts,
  ChainDataError,
  parseHeader,
  parseReceipts,
} from '../live/chain-data';
import { RpcUnavailableError } from '../rpc/rpc.errors';
import {
  type RpcCall,
  type RpcResult,
  type RpcService,
} from '../rpc/rpc.service';
import { chunks } from './backfill-store';

// Blocks fetched at once, about 1 MB of receipts each for a recent block (an
// estimate). Two groups are in flight at once: the one parsed and the next.
export const FETCH_BLOCKS = 50;
// Blocks in one pool batch. A provider refuses a batch whose answer is too
// large: on 2026-12-06 publicnode refused 50 recent blocks and served 5, and
// a batch per block drew more rate limits.
export const BATCH_BLOCKS = 5;
// Waits before the calls of a batch that no provider served are sent again.
// A burst of rate limits puts every provider into the pool's cooldown
// (RPC_RECOVERY_COOLDOWN_MS, 30 s by default), which the waits outlast.
export const RETRY_WAITS_MS = [1000, 5000, 30_000];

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

async function fetchBatch(
  rpc: RpcService,
  calls: RpcCall[],
  signal: AbortSignal,
): Promise<RpcResult<unknown>[]> {
  const results = await rpc.batch(calls);
  for (const wait of RETRY_WAITS_MS) {
    const failed = results.flatMap((result, i) =>
      !result.ok && result.error instanceof RpcUnavailableError ? [i] : [],
    );
    if (failed.length === 0) {
      break;
    }
    await sleep(wait, undefined, { signal });
    const again = await rpc.batch(failed.map((i) => calls[i]));
    failed.forEach((index, i) => {
      results[index] = again[i];
    });
  }
  return results;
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
  // Ends the retries of the groups still in flight when the scan ends.
  const scan = new AbortController();
  const stop = () => scan.abort();
  const fetch = (first: number) => {
    const numbers: number[] = [];
    for (
      let n = first;
      n <= Math.min(range.to, first + FETCH_BLOCKS - 1);
      n++
    ) {
      numbers.push(n);
    }
    const answers = Promise.all(
      chunks(numbers, BATCH_BLOCKS).map((batch) =>
        fetchBatch(
          rpc,
          batch.flatMap((number) => {
            const tag = `0x${number.toString(16)}`;
            return [
              {
                method: 'eth_getBlockByNumber',
                params: [tag, false],
                required: true,
              },
              {
                method: 'eth_getBlockReceipts',
                params: [tag],
                required: true,
              },
            ];
          }),
          scan.signal,
        ),
      ),
    ).then((parts) => parts.flat());
    // Awaited later, or never when an earlier group throws.
    void answers.catch(() => undefined);
    return { numbers, answers };
  };

  signal.throwIfAborted();
  signal.addEventListener('abort', stop);
  try {
    // The next group is fetched while this one is parsed.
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
  } finally {
    stop();
    signal.removeEventListener('abort', stop);
  }
  return scanned;
}
