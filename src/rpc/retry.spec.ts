import { RpcRequestError, RpcUnavailableError } from './rpc.errors';
import { batchWithRetries, RETRY_WAITS_MS, withRetryScope } from './retry';
import { type RpcCall, type RpcResult, type RpcService } from './rpc.service';

jest.mock('node:timers/promises', () =>
  jest.requireActual<object>('../../test/fixtures/timers'),
);

const unavailable = new RpcUnavailableError('every provider failed', []);
const call = (n: number): RpcCall => ({ method: 'm', params: [n] });

// `answer` gives the result of a call on its `attempt`, counted from 0.
function fakeRpc(answer: (n: number, attempt: number) => RpcResult<unknown>): {
  rpc: RpcService;
  sent: number[][];
} {
  const sent: number[][] = [];
  const attempts = new Map<number, number>();
  const rpc = {
    batch: (calls: RpcCall[]) => {
      sent.push(calls.map((c) => c.params[0] as number));
      return Promise.resolve(
        calls.map((c) => {
          const n = c.params[0] as number;
          const attempt = attempts.get(n) ?? 0;
          attempts.set(n, attempt + 1);
          return answer(n, attempt);
        }),
      );
    },
  } as unknown as RpcService;
  return { rpc, sent };
}

const signal = new AbortController().signal;

describe('batchWithRetries', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('sends again only the calls no provider served, and keeps each result at its index', async () => {
    const { rpc, sent } = fakeRpc((n, attempt) =>
      n % 2 === 1 && attempt === 0
        ? { ok: false, error: unavailable }
        : { ok: true, result: n },
    );

    const results = batchWithRetries(rpc, [0, 1, 2, 3].map(call), signal);
    await jest.advanceTimersByTimeAsync(RETRY_WAITS_MS[0]);

    await expect(results).resolves.toEqual(
      [0, 1, 2, 3].map((n) => ({ ok: true, result: n })),
    );
    expect(sent).toEqual([
      [0, 1, 2, 3],
      [1, 3],
    ]);
  });

  it('does not send a request error again', async () => {
    const refused = new RpcRequestError(-32000, 'too large');
    const { rpc, sent } = fakeRpc(() => ({ ok: false, error: refused }));

    await expect(batchWithRetries(rpc, [call(0)], signal)).resolves.toEqual([
      { ok: false, error: refused },
    ]);
    expect(sent).toHaveLength(1);
  });

  it('rejects when the signal is aborted during a wait', async () => {
    const stop = new AbortController();
    const { rpc, sent } = fakeRpc(() => ({ ok: false, error: unavailable }));

    const results = expect(
      batchWithRetries(rpc, [call(0)], stop.signal),
    ).rejects.toThrow();
    await jest.advanceTimersByTimeAsync(RETRY_WAITS_MS[0] - 1);
    stop.abort();

    await results;
    expect(sent).toHaveLength(1);
  });
});

describe('withRetryScope', () => {
  it('aborts its scope when the work ends', async () => {
    let scope: AbortSignal | undefined;

    await withRetryScope(signal, (s) => {
      scope = s;
      return Promise.resolve();
    });

    expect(scope?.aborted).toBe(true);
  });
});
