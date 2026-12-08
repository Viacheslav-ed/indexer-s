import { RpcRequestError } from '../rpc/rpc.errors';
import { batchWithRetries } from '../rpc/retry';
import {
  type RpcCall,
  type RpcResult,
  type RpcService,
} from '../rpc/rpc.service';
import {
  decodeAggregate3,
  encodeAggregate3,
  MULTICALL3,
  type SubCall,
  type SubResult,
} from './abi';

export interface MulticallJob {
  block: number;
  calls: SubCall[];
}

interface Chunk {
  job: number;
  start: number;
  calls: SubCall[];
}

const FAILED: SubResult = { success: false, data: Buffer.alloc(0) };

// eth_calls in one pool batch. A provider refuses or drops a batch of heavy
// calls: on 2026-12-06, with 300 sub-calls a call, publicnode answered HTTP
// 503 to 10 calls and stakely took over 5 s for 5; 2 took under 0.4 s on both.
export const MULTICALLS_PER_BATCH = 2;

export const blockTag = (block: number) => `0x${block.toString(16)}`;

function chunked(jobs: MulticallJob[], perCall: number): Chunk[] {
  return jobs.flatMap((job, index) => {
    const parts: Chunk[] = [];
    for (let start = 0; start < job.calls.length; start += perCall) {
      parts.push({
        job: index,
        start,
        calls: job.calls.slice(start, start + perCall),
      });
    }
    return parts;
  });
}

// Runs every job's calls through Multicall3 at the job's block, at most
// `perCall` calls an eth_call and MULTICALLS_PER_BATCH eth_calls a pool batch,
// the batches at once. A token that burns its gas starves the sub-calls after
// it, or the whole eth_call, so every sub-call that failed among others is
// sent once more alone; only a call that fails alone counts as failed. An
// eth_call no provider served is sent again after the waits of
// batchWithRetries, then throws, as does an answer Multicall3 cannot have
// given. A node without the block or its state answers with a provider error
// (src/rpc/rpc.errors.ts).
export async function runMulticalls(
  rpc: RpcService,
  jobs: MulticallJob[],
  perCall: number,
  observe: (calls: number) => void,
  signal: AbortSignal,
): Promise<SubResult[][]> {
  const results = jobs.map((job) =>
    new Array<SubResult>(job.calls.length).fill(FAILED),
  );
  let chunks = chunked(jobs, perCall);

  while (chunks.length > 0) {
    const calls: RpcCall[] = chunks.map((chunk) => ({
      method: 'eth_call',
      params: [
        { to: MULTICALL3, data: encodeAggregate3(chunk.calls) },
        blockTag(jobs[chunk.job].block),
      ],
    }));
    const batches: Promise<RpcResult<unknown>[]>[] = [];
    for (let i = 0; i < calls.length; i += MULTICALLS_PER_BATCH) {
      batches.push(
        batchWithRetries(rpc, calls.slice(i, i + MULTICALLS_PER_BATCH), signal),
      );
    }
    const answers = (await Promise.all(batches)).flat();
    const alone: Chunk[] = [];
    const again = (chunk: Chunk, offset: number) => {
      if (chunk.calls.length > 1) {
        alone.push({
          job: chunk.job,
          start: chunk.start + offset,
          calls: [chunk.calls[offset]],
        });
      }
    };
    chunks.forEach((chunk, i) => {
      const answer = answers[i];
      if (!answer.ok) {
        if (!(answer.error instanceof RpcRequestError)) {
          throw answer.error;
        }
        chunk.calls.forEach((_, offset) => again(chunk, offset));
        return;
      }
      observe(chunk.calls.length);
      decodeAggregate3(answer.result, chunk.calls.length).forEach(
        (result, offset) => {
          results[chunk.job][chunk.start + offset] = result;
          if (!result.success) {
            again(chunk, offset);
          }
        },
      );
    });
    chunks = alone;
  }
  return results;
}
