import { RpcProviderError } from './rpc.errors';
import { RpcProvider } from './rpc-provider';

function make() {
  return new RpcProvider('https://node.example/key', 0, {
    initialConcurrency: 4,
    maxConcurrency: 16,
    failureThreshold: 2,
    recoveryCooldownMs: 30_000,
  });
}

const timeout = new RpcProviderError('timeout', 'timed out');

describe('RpcProvider', () => {
  it('keeps its cooldown when a request sent before it succeeds late', () => {
    const provider = make();
    const sentBefore = 1;
    provider.recordFailure(timeout, 2, 10);
    provider.recordFailure(timeout, 3, 11);
    expect(provider.isAvailable()).toBe(false);

    expect(provider.recordSuccess(50, sentBefore)).toBe(false);
    expect(provider.isAvailable()).toBe(false);

    expect(provider.recordSuccess(50, 12)).toBe(true);
    expect(provider.isAvailable()).toBe(true);
  });

  it('halves once for 429s of requests sent before the decrease', () => {
    const provider = make();
    const limited = new RpcProviderError('rate_limit', 'HTTP 429');

    provider.recordFailure(limited, 1, 5);
    provider.recordFailure(limited, 2, 6);
    provider.recordFailure(limited, 3, 7);

    expect(provider.concurrencyLimit).toBe(2);
    expect(provider.snapshot().consecutiveFailures).toBe(1);
  });

  it('ignores a missing method for health', () => {
    const provider = make();
    const unsupported = new RpcProviderError('unsupported', 'no such method');

    for (let i = 0; i < 5; i += 1) {
      provider.recordFailure(unsupported, i, i + 1);
    }

    expect(provider.snapshot()).toMatchObject({
      available: true,
      consecutiveFailures: 0,
    });
  });

  it('ranks a provider with recent failures behind an equal one without', () => {
    const healthy = make();
    const failing = make();
    healthy.recordSuccess(100, 0);
    failing.recordSuccess(100, 0);
    failing.recordFailure(timeout, 1, 2);

    expect(failing.score()).toBeGreaterThan(healthy.score());
  });

  it('labels itself by host and index only', () => {
    expect(make().label).toBe('0:node.example');
  });
});
