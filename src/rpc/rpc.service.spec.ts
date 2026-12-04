import { Registry } from 'prom-client';
import { StatsService } from '../metrics/stats.service';
import {
  RpcProviderError,
  RpcRequestError,
  RpcUnavailableError,
} from './rpc.errors';
import { RpcService } from './rpc.service';
import { RpcTransport } from './rpc.transport';

interface Request {
  id: number;
  method: string;
  params: unknown[];
}

interface NodeOptions {
  batch?: boolean;
  chainId?: string;
  // Throws for every request after the probe, as a dead provider does.
  down?: RpcProviderError;
  delayMs?: number;
  // Batches fail at the transport, as a timeout would.
  batchTimesOut?: boolean;
  // Trace probes fail at the transport.
  traceTimesOut?: boolean;
  answer?: (request: Request) => unknown;
}

const RPC_ERROR = Symbol('rpc error');

function rpcError(code: number, message: string) {
  return { [RPC_ERROR]: { code, message } };
}

function respond(request: Request, options: NodeOptions) {
  const base: Record<string, unknown> = {
    eth_chainId: options.chainId ?? '0x1',
    eth_blockNumber: '0x10',
    eth_getBlockReceipts: [],
    trace_block: rpcError(-32601, 'method not found'),
    debug_traceBlockByNumber: rpcError(-32601, 'method not found'),
  };
  // The chain id stays the node's own, so a test answer cannot fail the probe.
  // An answer of undefined keeps the default; null is a result of its own.
  const answered = options.answer?.(request);
  const value =
    request.method === 'eth_chainId'
      ? base.eth_chainId
      : answered !== undefined
        ? answered
        : request.method in base
          ? base[request.method]
          : `${request.method}-ok`;
  if (typeof value === 'object' && value !== null && RPC_ERROR in value) {
    return { jsonrpc: '2.0', id: request.id, error: value[RPC_ERROR] };
  }
  return { jsonrpc: '2.0', id: request.id, result: value };
}

interface Sent {
  url: string;
  body: unknown;
}

function fakeTransport(nodes: Record<string, NodeOptions>) {
  const sent: Sent[] = [];
  const inFlight = new Map<string, number>();
  const peak = new Map<string, number>();
  let probing = true;
  const transport: RpcTransport = async (url, body, _timeout, signal) => {
    // As the real transport: a body that cannot be serialised throws first.
    JSON.stringify(body);
    sent.push({ url, body });
    inFlight.set(url, (inFlight.get(url) ?? 0) + 1);
    peak.set(url, Math.max(peak.get(url) ?? 0, inFlight.get(url) ?? 0));
    try {
      return await answerAfterDelay(url, body, signal);
    } finally {
      inFlight.set(url, (inFlight.get(url) ?? 1) - 1);
    }
  };
  const answerAfterDelay = async (
    url: string,
    body: unknown,
    signal?: AbortSignal,
  ) => {
    const options = nodes[url];
    if (options.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, options.delayMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new RpcProviderError('network', 'aborted by the caller'));
        });
      });
    }
    if (options.down && !probing) {
      throw options.down;
    }
    if (
      options.traceTimesOut &&
      !Array.isArray(body) &&
      (body as Request).method.includes('trace')
    ) {
      throw new RpcProviderError('timeout', 'timed out');
    }
    if (Array.isArray(body)) {
      if (options.batchTimesOut) {
        throw new RpcProviderError('timeout', 'timed out');
      }
      if (options.batch === false) {
        throw new RpcProviderError('http', 'HTTP 400', 400);
      }
      return (body as Request[]).map((r) => respond(r, options));
    }
    return respond(body as Request, options);
  };
  return {
    transport,
    sent,
    peak,
    // Probes bypass the slots, so the counts start after them.
    endProbe: () => {
      probing = false;
      sent.length = 0;
      peak.clear();
    },
  };
}

const A = 'https://a.example/key-a';
const B = 'https://b.example';
const C = 'https://c.example';

function config(urls: string[], overrides: object = {}) {
  return {
    urls,
    wsUrl: null,
    allowedMethods: ['eth_blockNumber'],
    chainId: 1,
    timeoutMs: 1000,
    healthcheckIntervalMs: 60_000,
    failureThreshold: 3,
    recoveryCooldownMs: 30_000,
    maxAttempts: 3,
    maxBatchSize: 100,
    maxConcurrency: 16,
    ...overrides,
  };
}

describe('RpcService', () => {
  const services: RpcService[] = [];
  let registry: Registry;

  async function start(
    nodes: Record<string, NodeOptions>,
    urls = Object.keys(nodes),
    overrides: object = {},
  ) {
    const fake = fakeTransport(nodes);
    registry = new Registry();
    const service = new RpcService(
      config(urls, overrides),
      fake.transport,
      registry,
      { register: jest.fn() } as unknown as StatsService,
    );
    services.push(service);
    service.onModuleInit();
    await allProbed(service);
    fake.endProbe();
    return { service, sent: fake.sent, peak: fake.peak };
  }

  function healthcheck(service: RpcService) {
    return (
      service as unknown as { runHealthcheck: () => Promise<void> }
    ).runHealthcheck();
  }

  // Waits until the provider's capabilities settle, or the time runs out.
  async function settled(service: RpcService, label: string, ms = 1000) {
    const until = Date.now() + ms;
    while (
      !provider(service, label).capabilitiesSettled &&
      Date.now() < until
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async function allProbed(service: RpcService) {
    while (
      service
        .snapshot()
        .providers.some((p) => p.excludedReason === 'not probed yet')
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  function provider(service: RpcService, label: string) {
    const found = service.snapshot().providers.find((p) => p.label === label);
    if (!found) {
      throw new Error(`no provider ${label}`);
    }
    return found;
  }

  afterEach(() => {
    services.splice(0).forEach((s) => s.onModuleDestroy());
  });

  describe('probe', () => {
    it('serves the first call once one provider is probed, not all', async () => {
      const fake = fakeTransport({ [A]: {}, [B]: { delayMs: 500 } });
      const service = new RpcService(
        config([A, B]),
        fake.transport,
        new Registry(),
        { register: jest.fn() } as unknown as StatsService,
      );
      services.push(service);
      service.onModuleInit();
      const startedAt = Date.now();

      await expect(service.call('eth_blockNumber')).resolves.toBe('0x10');
      expect(Date.now() - startedAt).toBeLessThan(400);
    });

    it('records what each provider supports', async () => {
      const { service } = await start({ [A]: {}, [B]: { batch: false } });

      expect(provider(service, '0:a.example').capabilities).toEqual({
        maxBatch: 100,
        blockReceipts: true,
        traces: null,
      });
      expect(provider(service, '1:b.example').capabilities.maxBatch).toBe(1);
    });

    it('keeps probes of missing features out of health', async () => {
      const { service } = await start({ [A]: { batch: false } });

      expect(provider(service, '0:a.example')).toMatchObject({
        available: true,
        consecutiveFailures: 0,
      });
    });

    it('excludes a provider of another chain and never sends it calls', async () => {
      const { service, sent } = await start({
        [A]: {},
        [B]: { chainId: '0x89' },
      });

      for (let i = 0; i < 5; i += 1) {
        await service.call('eth_blockNumber');
      }

      expect(provider(service, '1:b.example').excludedReason).toBe(
        'serves chain 137, not 1',
      );
      expect(sent.every((s) => s.url === A)).toBe(true);
    });

    it('labels providers by host and config index, past a skipped URL', async () => {
      const { service } = await start({ [A]: {}, [B]: {} }, [
        A,
        'not a url',
        B,
      ]);

      expect(service.snapshot().providers.map((p) => p.label)).toEqual([
        '0:a.example',
        '2:b.example',
      ]);
      await expect(service.call('eth_blockNumber')).resolves.toBe('0x10');
    });

    it('stops the boot when no URL is valid', () => {
      const fake = fakeTransport({});
      const service = new RpcService(
        config(['not a url']),
        fake.transport,
        new Registry(),
        { register: jest.fn() } as unknown as StatsService,
      );

      expect(() => service.onModuleInit()).toThrow(/no valid RPC URL/);
    });
  });

  describe('call', () => {
    it('throws a request error at once and keeps the provider healthy', async () => {
      const invalid = (r: Request) =>
        r.method === 'eth_getBalance'
          ? rpcError(-32602, 'invalid params')
          : undefined;
      const { service, sent } = await start({
        [A]: { answer: invalid },
        [B]: { answer: invalid },
      });

      await expect(
        service.call('eth_getBalance', ['x']),
      ).rejects.toBeInstanceOf(RpcRequestError);
      expect(sent).toHaveLength(1);
      const asked = service
        .snapshot()
        .providers.find((p) => sent[0].url.includes(p.label.split(':')[1]));
      expect(asked).toMatchObject({ available: true, consecutiveFailures: 0 });
    });

    it('moves to the next provider when one is down', async () => {
      const { service } = await start({
        [A]: { down: new RpcProviderError('network', 'ECONNRESET') },
        [B]: { delayMs: 20 },
      });

      await expect(service.call('eth_blockNumber')).resolves.toBe('0x10');
      const metrics = await registry.getSingleMetricAsString(
        'indexer_rpc_retries_total',
      );
      expect(metrics).toMatch(/method="eth_blockNumber"\} 1/);
    });

    it('gives up after maxAttempts providers and lists each failure', async () => {
      const down = new RpcProviderError('http', 'HTTP 503');
      const { service } = await start(
        { [A]: { down }, [B]: { down }, [C]: { down } },
        [A, B, C],
        { maxAttempts: 2 },
      );

      const error = await service
        .call('eth_blockNumber')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(RpcUnavailableError);
      expect((error as RpcUnavailableError).attempts).toHaveLength(2);
    });

    it('cools a provider down after failureThreshold failures in a row', async () => {
      const { service } = await start(
        { [A]: { down: new RpcProviderError('timeout', 'timed out') } },
        [A],
        { failureThreshold: 2, maxAttempts: 1 },
      );

      await service.call('eth_blockNumber').catch(() => undefined);
      expect(provider(service, '0:a.example').available).toBe(true);
      await service.call('eth_blockNumber').catch(() => undefined);

      expect(provider(service, '0:a.example')).toMatchObject({
        available: false,
        lastError: 'timeout: timed out',
      });
      await expect(service.call('eth_blockNumber')).rejects.toBeInstanceOf(
        RpcUnavailableError,
      );
    });

    it('halves the concurrency once for a burst of 429s sent together', async () => {
      const { service } = await start(
        {
          [A]: {
            down: new RpcProviderError('rate_limit', 'HTTP 429'),
            delayMs: 10,
          },
        },
        [A],
        { maxAttempts: 1, failureThreshold: 10 },
      );
      const before = provider(service, '0:a.example').concurrencyLimit;

      await Promise.all(
        Array.from({ length: before }, () =>
          service.call('eth_blockNumber').catch(() => undefined),
        ),
      );

      expect(provider(service, '0:a.example')).toMatchObject({
        available: true,
        consecutiveFailures: 1,
        concurrencyLimit: Math.floor(before / 2),
      });
    });

    it('cools down a provider that keeps answering 429', async () => {
      const { service } = await start(
        { [A]: { down: new RpcProviderError('rate_limit', 'HTTP 429') } },
        [A],
        { maxAttempts: 1, failureThreshold: 3 },
      );

      for (let i = 0; i < 3; i += 1) {
        await service.call('eth_blockNumber').catch(() => undefined);
      }

      expect(provider(service, '0:a.example')).toMatchObject({
        available: false,
        concurrencyLimit: 1,
      });
    });

    it('never names the key in the URL path', async () => {
      const { service } = await start({ [A]: {} });

      expect(JSON.stringify(service.snapshot())).not.toContain('key-a');
      expect(await registry.metrics()).not.toContain('key-a');
    });
  });

  describe('batch', () => {
    const calls = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        method: 'eth_getBlockByNumber',
        params: [`0x${i.toString(16)}`, false],
      }));

    it('sends one HTTP request per chunk and keeps the order of the calls', async () => {
      const { service, sent } = await start(
        {
          [A]: {
            answer: (r) =>
              r.method === 'eth_getBlockByNumber' ? r.params[0] : undefined,
          },
        },
        [A],
      );

      const results = await service.batch(calls(5));

      expect(sent).toHaveLength(1);
      expect(results).toEqual(
        ['0x0', '0x1', '0x2', '0x3', '0x4'].map((result) => ({
          ok: true,
          result,
        })),
      );
    });

    it('splits calls by the batch size the provider took', async () => {
      const { service, sent } = await start({ [A]: {} }, [A], {
        maxBatchSize: 2,
      });

      await service.batch(calls(5));

      expect(
        sent.map((s) => (Array.isArray(s.body) ? s.body.length : 1)),
      ).toEqual([2, 2, 1]);
    });

    it('sends calls one by one to a provider without batches', async () => {
      const { service, sent } = await start({ [A]: { batch: false } });

      const results = await service.batch(calls(3));

      expect(sent).toHaveLength(3);
      expect(results.every((r) => r.ok)).toBe(true);
    });

    it('returns a request error in its own slot', async () => {
      const { service } = await start({
        [A]: {
          answer: (r) =>
            r.params[0] === '0x1' ? rpcError(-32602, 'bad block') : undefined,
        },
      });

      const results = await service.batch(calls(3));

      expect(results[0].ok).toBe(true);
      expect(results[1]).toMatchObject({ ok: false, error: { code: -32602 } });
      expect(results[2].ok).toBe(true);
    });

    it('sends items a provider rate-limited to another provider', async () => {
      const { service } = await start(
        {
          [A]: {
            answer: (r) =>
              r.params[0] === '0x2'
                ? rpcError(-32005, 'rate limit exceeded')
                : undefined,
            delayMs: 1,
          },
          [B]: { delayMs: 50 },
        },
        [A, B],
      );

      const results = await service.batch(calls(4));

      expect(results.every((r) => r.ok)).toBe(true);
      expect(provider(service, '0:a.example').lastError).toContain(
        'rate_limit',
      );
    });

    it('throws an error of the caller once the running chunks drain', async () => {
      const { service } = await start({ [A]: {} }, [A], { maxBatchSize: 1 });

      await expect(
        service.batch([
          { method: 'eth_getBlockByNumber', params: ['0x1', false] },
          { method: 'eth_getBlockByNumber', params: [1n, false] },
          { method: 'eth_getBlockByNumber', params: ['0x3', false] },
        ]),
      ).rejects.toBeInstanceOf(TypeError);
      expect(provider(service, '0:a.example').inFlight).toBe(0);
    });

    it('sends eth_getBlockReceipts only to a provider that has it', async () => {
      const { service, sent } = await start({
        [A]: {
          delayMs: 1,
          answer: (r) =>
            r.method === 'eth_getBlockReceipts'
              ? rpcError(-32601, 'method not found')
              : undefined,
        },
        [B]: { delayMs: 30 },
      });

      const results = await service.batch([
        { method: 'eth_getBlockByNumber', params: ['0x1', true] },
        { method: 'eth_getBlockReceipts', params: ['0x1'] },
      ]);

      expect(results.every((r) => r.ok)).toBe(true);
      const receiptsSentTo = sent
        .filter((s) =>
          (Array.isArray(s.body) ? s.body : [s.body]).some(
            (r) => (r as Request).method === 'eth_getBlockReceipts',
          ),
        )
        .map((s) => s.url);
      expect(receiptsSentTo).toEqual([B]);
    });

    it('fails a receipts call at once when no provider has the method', async () => {
      const { service, sent } = await start({
        [A]: {
          answer: (r) =>
            r.method === 'eth_getBlockReceipts'
              ? rpcError(-32601, 'method not found')
              : undefined,
        },
      });

      const [result] = await service.batch([
        { method: 'eth_getBlockReceipts', params: ['0x1'] },
      ]);

      expect(result).toMatchObject({
        ok: false,
        error: { name: 'RpcUnavailableError' },
      });
      expect(sent).toHaveLength(0);
    });

    it('sends a required call that found nothing to another provider, without a failure', async () => {
      const { service } = await start({
        [A]: {
          delayMs: 1,
          answer: (r) =>
            r.method === 'eth_getBlockByNumber' ? null : undefined,
        },
        [B]: { delayMs: 30 },
      });

      // As many as the failure threshold: a lagging node is no failing one.
      for (let i = 0; i < 3; i++) {
        const required = await service.batch([
          {
            method: 'eth_getBlockByNumber',
            params: ['0x5', true],
            required: true,
          },
        ]);
        expect(required[0]).toEqual({
          ok: true,
          result: 'eth_getBlockByNumber-ok',
        });
      }
      expect(provider(service, '0:a.example')).toMatchObject({
        lastError: expect.stringContaining('behind') as unknown,
        consecutiveFailures: 0,
        available: true,
      });

      const optional = await service.batch([
        { method: 'eth_getBlockByNumber', params: ['0x5', true] },
      ]);
      expect(optional[0]).toEqual({ ok: true, result: null });
    });

    it('sends a whole chunk to another provider when the first fails', async () => {
      const { service } = await start({
        [A]: { down: new RpcProviderError('http', 'HTTP 502') },
        [B]: { delayMs: 30 },
      });

      const results = await service.batch(calls(4));

      expect(results.every((r) => r.ok)).toBe(true);
    });
  });

  describe('hedged', () => {
    it('returns the faster answer and aborts the slower request', async () => {
      const { service } = await start({
        [A]: {
          delayMs: 200,
          answer: (r) => (r.method === 'eth_gasPrice' ? 'slow' : undefined),
        },
        [B]: {
          delayMs: 5,
          answer: (r) => (r.method === 'eth_gasPrice' ? 'fast' : undefined),
        },
      });

      await expect(service.hedged('eth_gasPrice')).resolves.toBe('fast');
      await new Promise((resolve) => setImmediate(resolve));
      expect(provider(service, '0:a.example').inFlight).toBe(0);
    });
  });

  describe('slots', () => {
    it('never sends a provider more than its limit and serves every waiter', async () => {
      const { service, peak } = await start({ [A]: { delayMs: 10 } }, [A], {
        maxConcurrency: 1,
      });

      const results = await Promise.all(
        Array.from({ length: 5 }, () => service.call('eth_blockNumber')),
      );

      expect(results).toEqual(Array(5).fill('0x10'));
      expect(peak.get(A)).toBe(1);
    });

    it('settles every waiter when the only provider cools down', async () => {
      const { service } = await start(
        {
          [A]: {
            down: new RpcProviderError('http', 'HTTP 502'),
            delayMs: 10,
          },
        },
        [A],
        { maxConcurrency: 1, failureThreshold: 1, maxAttempts: 1 },
      );

      const settled = await Promise.allSettled(
        Array.from({ length: 4 }, () => service.call('eth_blockNumber')),
      );

      expect(settled.every((s) => s.status === 'rejected')).toBe(true);
    });

    it('grows the limit after successes up to maxConcurrency', async () => {
      const { service } = await start({ [A]: {} }, [A], {
        maxConcurrency: 6,
      });

      for (let i = 0; i < 60; i += 1) {
        await service.call('eth_blockNumber');
      }

      expect(provider(service, '0:a.example').concurrencyLimit).toBe(6);
    });

    it('fills every result slot of a batch when the provider cools down mid-way', async () => {
      const { service } = await start(
        {
          [A]: {
            down: new RpcProviderError('timeout', 'timed out'),
            delayMs: 5,
          },
        },
        [A],
        { maxBatchSize: 1, maxConcurrency: 2, failureThreshold: 2 },
      );

      const results = await service.batch(
        Array.from({ length: 6 }, (_, i) => ({
          method: 'eth_getBlockByNumber',
          params: [`0x${i.toString(16)}`, false],
        })),
      );

      expect(results).toHaveLength(6);
      expect([...results].every((r) => r !== undefined && !r.ok)).toBe(true);
    });

    it('lets waiters go when the module is destroyed', async () => {
      const { service } = await start({ [A]: { delayMs: 50 } }, [A], {
        maxConcurrency: 1,
      });

      const first = service.call('eth_blockNumber');
      const waiting = service.call('eth_blockNumber');
      service.onModuleDestroy();

      await expect(waiting).rejects.toBeInstanceOf(RpcUnavailableError);
      await first.catch(() => undefined);
    });
  });

  describe('error classes', () => {
    async function firstAnswerFails(error: unknown) {
      let failed = false;
      const { service } = await start({
        [A]: {
          answer: (r) => {
            if (r.method !== 'eth_getBalance' || failed) {
              return undefined;
            }
            failed = true;
            return error;
          },
        },
        [B]: {
          delayMs: 20,
          answer: (r) => (r.method === 'eth_getBalance' ? '0x5' : undefined),
        },
      });
      return service;
    }

    it.each([
      ['method not found', rpcError(-32601, 'the method does not exist')],
      ['a node behind the head', rpcError(-32000, 'header not found')],
      [
        'a log range past a lagging node',
        rpcError(-32000, 'block range extends beyond current head block'),
      ],
      ['a pruned node', rpcError(-32000, 'missing trie node abc')],
      [
        'a rate limit under another code',
        rpcError(-32029, 'Too Many Requests'),
      ],
      ['-32005 worded as a plain limit', rpcError(-32005, 'limit exceeded')],
    ])('retries %s on another provider', async (_name, error) => {
      const service = await firstAnswerFails(error);

      await expect(service.call('eth_getBalance', ['x'])).resolves.toBe('0x5');
    });

    it('keeps a provider without the block yet healthy', async () => {
      const service = await firstAnswerFails(
        rpcError(-32000, 'header not found'),
      );

      await service.call('eth_getBalance', ['x']);

      expect(provider(service, '0:a.example')).toMatchObject({
        available: true,
        consecutiveFailures: 0,
      });
      expect(provider(service, '0:a.example').lastError).toContain('behind');
    });

    it('keeps a provider without a method healthy', async () => {
      const service = await firstAnswerFails(
        rpcError(-32601, 'the method does not exist'),
      );

      await service.call('eth_getBalance', ['x']);

      expect(provider(service, '0:a.example')).toMatchObject({
        available: true,
        consecutiveFailures: 0,
      });
    });

    it('reads a malformed error body as a provider failure', async () => {
      let failed = false;
      const { service } = await start({
        [A]: {},
        [B]: { delayMs: 20 },
      });
      const original = (service as unknown as { transport: RpcTransport })
        .transport;
      (service as unknown as { transport: RpcTransport }).transport = (
        url,
        body,
        timeout,
        signal,
      ) => {
        if (url === A && !failed) {
          failed = true;
          return Promise.resolve({ jsonrpc: '2.0', id: 1, error: 'busy' });
        }
        return original(url, body, timeout, signal);
      };

      await expect(service.call('eth_blockNumber')).resolves.toBe('0x10');
      expect(provider(service, '0:a.example').lastError).toContain(
        'invalid_response',
      );
    });

    it('returns a too-large result under -32005 as a request error', async () => {
      const { service } = await start({
        [A]: {
          answer: (r) =>
            r.method === 'eth_getLogs'
              ? rpcError(-32005, 'query returned more than 10000 results')
              : undefined,
        },
      });

      await expect(service.call('eth_getLogs', [{}])).rejects.toBeInstanceOf(
        RpcRequestError,
      );
      expect(provider(service, '0:a.example').concurrencyLimit).toBe(4);
    });
  });

  describe('capability probe', () => {
    it('probes traces on a recent block, not on block 1', async () => {
      const { service } = await start({
        [A]: {
          answer: (r) =>
            r.method === 'trace_block'
              ? r.params[0] === '0xf'
                ? []
                : rpcError(-32000, 'missing trie node')
              : undefined,
        },
      });

      expect(provider(service, '0:a.example').capabilities.traces).toBe(
        'trace',
      );
    });

    it('probes the batch size again when the first probe timed out', async () => {
      const nodes = { [A]: { batchTimesOut: true } as NodeOptions };
      const { service } = await start(nodes, [A]);
      expect(provider(service, '0:a.example')).toMatchObject({
        capabilities: { maxBatch: 1 },
        capabilitiesSettled: false,
      });

      nodes[A].batchTimesOut = false;
      await healthcheck(service);
      await settled(service, '0:a.example');

      expect(provider(service, '0:a.example')).toMatchObject({
        capabilities: { maxBatch: 100 },
        capabilitiesSettled: true,
      });
    });

    it('takes an HTTP refusal of batches as an answer and does not probe again', async () => {
      const { service, sent } = await start({ [A]: { batch: false } });
      expect(provider(service, '0:a.example')).toMatchObject({
        capabilities: { maxBatch: 1 },
        capabilitiesSettled: true,
      });

      await healthcheck(service);

      expect(sent.filter((s) => Array.isArray(s.body))).toHaveLength(0);
    });

    it('stops probing again after a few unanswered probes', async () => {
      const { service, sent } = await start({ [A]: { batchTimesOut: true } });

      for (let i = 0; i < 5; i += 1) {
        await healthcheck(service);
        await settled(service, '0:a.example', 50);
      }
      const batchesSent = sent.filter((s) => Array.isArray(s.body)).length;
      await healthcheck(service);

      expect(provider(service, '0:a.example').capabilitiesSettled).toBe(true);
      expect(sent.filter((s) => Array.isArray(s.body))).toHaveLength(
        batchesSent,
      );
    });
  });

  describe('hedged request errors', () => {
    it('throws a request error at once, without waiting for the slower provider', async () => {
      const { service } = await start({
        [A]: {
          answer: (r) =>
            r.method === 'eth_getBalance' ? rpcError(-32602, 'bad') : undefined,
        },
        [B]: { delayMs: 300 },
      });
      const startedAt = Date.now();

      await expect(
        service.hedged('eth_getBalance', ['x']),
      ).rejects.toBeInstanceOf(RpcRequestError);
      expect(Date.now() - startedAt).toBeLessThan(200);
    });
  });

  describe('stats', () => {
    it('registers its snapshot as the rpc section of /stats', async () => {
      const register = jest.fn();
      const fake = fakeTransport({ [A]: {} });
      const service = new RpcService(
        config([A]),
        fake.transport,
        new Registry(),
        { register } as unknown as StatsService,
      );
      services.push(service);
      service.onModuleInit();
      await allProbed(service);

      expect(register).toHaveBeenCalledWith('rpc', expect.any(Function));
      const section = (register.mock.calls[0] as [string, () => unknown])[1];
      expect(section()).toEqual(service.snapshot());
    });
  });

  describe('round 3', () => {
    it('serves every waiter across two busy providers', async () => {
      const { service } = await start(
        { [A]: { delayMs: 15 }, [B]: { delayMs: 10 } },
        [A, B],
        { maxConcurrency: 1 },
      );

      const results = await Promise.all(
        Array.from({ length: 8 }, () => service.call('eth_blockNumber')),
      );

      expect(results).toEqual(Array(8).fill('0x10'));
    });

    it('fails the probe of a provider whose head is not a block number', async () => {
      const fake = fakeTransport({
        [A]: {},
        [B]: {
          answer: (r) =>
            r.method === 'eth_blockNumber' ? 'latest' : undefined,
        },
      });
      const service = new RpcService(
        config([A, B]),
        fake.transport,
        new Registry(),
        { register: jest.fn() } as unknown as StatsService,
      );
      services.push(service);
      service.onModuleInit();
      // B never passes its probe, so wait for its failure, not for all probes.
      while (provider(service, '1:b.example').lastError === null) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await service.call('eth_chainId');

      expect(provider(service, '1:b.example')).toMatchObject({
        excludedReason: 'not probed yet',
        lastError: expect.stringContaining('invalid_response') as unknown,
      });
      expect(service.knownHead()).toBe(0x10);
    });

    it('moves the known head with every eth_blockNumber answer', async () => {
      let head = '0x10';
      const { service } = await start({
        [A]: {
          answer: (r) => (r.method === 'eth_blockNumber' ? head : undefined),
        },
      });

      head = '0x12';
      await expect(service.freshHead()).resolves.toBe(0x12);
    });

    it('keeps a confirmed batch size when a later probe gets no answer', async () => {
      const nodes = { [A]: { traceTimesOut: true } as NodeOptions };
      const { service } = await start(nodes);
      expect(provider(service, '0:a.example')).toMatchObject({
        capabilities: { maxBatch: 100 },
        capabilitiesSettled: false,
      });

      nodes[A].batchTimesOut = true;
      for (let i = 0; i < 3; i += 1) {
        await healthcheck(service);
        await settled(service, '0:a.example', 50);
      }

      expect(provider(service, '0:a.example')).toMatchObject({
        capabilities: { maxBatch: 100 },
        capabilitiesSettled: true,
      });
    });

    it('takes a rate limit inside a probe answer as no answer', async () => {
      const { service } = await start({
        [A]: {
          answer: (r) =>
            r.method === 'eth_getBlockReceipts'
              ? rpcError(-32005, 'limit exceeded')
              : undefined,
        },
      });

      expect(provider(service, '0:a.example')).toMatchObject({
        capabilities: { blockReceipts: false },
        capabilitiesSettled: false,
      });
    });
  });
});
