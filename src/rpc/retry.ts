import { setTimeout as sleep } from 'node:timers/promises';
import { RpcUnavailableError } from './rpc.errors';
import { type RpcCall, type RpcResult, type RpcService } from './rpc.service';

// Waits before the calls of a batch that no provider served are sent again.
// A burst of rate limits puts every provider into the pool's cooldown
// (RPC_RECOVERY_COOLDOWN_MS, 30 s by default), which the waits outlast.
export const RETRY_WAITS_MS = [1000, 5000, 30_000];

export async function batchWithRetries(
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

// Runs `work` with a signal that aborts with `signal` and when `work` ends, so
// the retries of batches still in flight stop when one of them fails.
export async function withRetryScope<T>(
  signal: AbortSignal,
  work: (scope: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const scope = new AbortController();
  const stop = () => scope.abort();
  signal.addEventListener('abort', stop);
  try {
    return await work(scope.signal);
  } finally {
    stop();
    signal.removeEventListener('abort', stop);
  }
}
