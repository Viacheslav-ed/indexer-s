import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { Counter, Gauge, Histogram, Registry } from 'prom-client';
import rpcConfig from '../config/rpc.config';
import { StatsService } from '../metrics/stats.service';
import { ProviderCapabilities, RpcProvider } from './rpc-provider';
import {
  classifyJsonRpcError,
  RpcProviderError,
  RpcRequestError,
  RpcUnavailableError,
} from './rpc.errors';
import { RPC_TRANSPORT, type RpcTransport } from './rpc.transport';

export interface RpcCall {
  method: string;
  params: unknown[];
  // A null result is taken as a node that lacks the data yet, such as a
  // block it has not imported, and the call goes to another provider.
  required?: boolean;
}

export type RpcResult<T> =
  | { ok: true; result: T }
  | { ok: false; error: RpcRequestError | RpcUnavailableError };

interface JsonRpcResponse {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

interface Parsed<R> {
  value: R;
  // A provider-side error the answer carried next to good items, such as
  // a rate limit on part of a batch.
  failure?: RpcProviderError;
}

interface BatchItem {
  index: number;
  call: RpcCall;
  tried: Set<RpcProvider>;
  attempts: string[];
}

type Probed = { answered: true; body: unknown } | { answered: false };

const INITIAL_CONCURRENCY = 4;
const BATCH_PROBE_SIZES = [100, 50, 20, 10, 2];
const NOT_PROBED = 'not probed yet';
// Capability probes after which an unanswered probe is taken as a "no".
const MAX_CAPABILITY_PROBES = 3;

// A failure that leaves a capability unknown: the provider gave no answer.
// An HTTP 4xx or a body that is not JSON is an answer, and means "no".
function isUnanswered(error: unknown): boolean {
  if (!(error instanceof RpcProviderError)) {
    return false;
  }
  return (
    error.kind === 'timeout' ||
    error.kind === 'network' ||
    error.kind === 'rate_limit' ||
    (error.kind === 'http' && (error.status ?? 500) >= 500)
  );
}

function isResponse(value: unknown): value is JsonRpcResponse {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readSingle(body: unknown): unknown {
  if (!isResponse(body)) {
    throw new RpcProviderError('invalid_response', 'not a JSON-RPC response');
  }
  if (body.error !== undefined && body.error !== null) {
    throw classifyJsonRpcError(body.error);
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'result')) {
    throw new RpcProviderError('invalid_response', 'no result field');
  }
  return body.result;
}

function readResult(body: unknown, call: RpcCall): unknown {
  const value = readSingle(body);
  if (call.required && value === null) {
    throw new RpcProviderError('behind', `${call.method}: no data yet`);
  }
  return value;
}

// A provider takes a method only when its probe found the method there.
function serves(provider: RpcProvider, method: string | undefined): boolean {
  return (
    method !== 'eth_getBlockReceipts' || provider.capabilities.blockReceipts
  );
}

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/i;

// A head the provider reports, checked: a bad one would otherwise reach
// knownHead() and break or widen the block checks of /rpc/call.
function readHead(body: unknown): number {
  const value = readSingle(body);
  const head =
    typeof value === 'string' && QUANTITY.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(head)) {
    throw new RpcProviderError(
      'invalid_response',
      'eth_blockNumber is not a block number',
    );
  }
  return head;
}

function failureText(provider: RpcProvider, error: RpcProviderError): string {
  return `${provider.label}: ${error.kind}: ${error.message}`;
}

@Injectable()
export class RpcService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RpcService.name);
  private readonly providers: RpcProvider[] = [];
  private readonly waiters: Array<() => void> = [];
  private readonly probing = new Set<RpcProvider>();
  private readonly shutdown = new AbortController();
  private nextId = 1;
  private ready: Promise<void> = Promise.resolve();
  private healthcheckTimer: NodeJS.Timeout | null = null;
  private healthcheckRunning = false;
  private readonly duration: Histogram<'provider' | 'method' | 'outcome'>;
  private readonly providerErrors: Counter<'provider' | 'kind'>;
  private readonly retries: Counter<'method'>;

  constructor(
    @Inject(rpcConfig.KEY)
    private readonly config: ConfigType<typeof rpcConfig>,
    @Inject(RPC_TRANSPORT) private readonly transport: RpcTransport,
    registry: Registry,
    stats: StatsService,
  ) {
    this.duration = new Histogram({
      name: 'indexer_rpc_request_duration_seconds',
      help: 'Time of one HTTP exchange with an RPC provider',
      labelNames: ['provider', 'method', 'outcome'],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [registry],
    });
    this.providerErrors = new Counter({
      name: 'indexer_rpc_provider_errors_total',
      help: 'Provider failures by kind',
      labelNames: ['provider', 'kind'],
      registers: [registry],
    });
    this.retries = new Counter({
      name: 'indexer_rpc_retries_total',
      help: 'Requests sent again to another provider',
      labelNames: ['method'],
      registers: [registry],
    });
    this.providerGauge(
      registry,
      'indexer_rpc_in_flight',
      'Requests in flight per provider',
      (p) => p.inFlight,
    );
    this.providerGauge(
      registry,
      'indexer_rpc_concurrency_limit',
      'Adaptive concurrency limit per provider',
      (p) => p.concurrencyLimit,
    );
    this.providerGauge(
      registry,
      'indexer_rpc_provider_available',
      '1 when the provider takes requests',
      (p) => (p.isAvailable() ? 1 : 0),
    );
    stats.register('rpc', () => this.snapshot());
  }

  onModuleInit() {
    this.config.urls.forEach((url, index) => {
      try {
        new URL(url);
      } catch {
        this.logger.error(
          `RPC URL #${index} in the config is not a URL; skipped`,
        );
        return;
      }
      const provider = new RpcProvider(url, index, {
        initialConcurrency: Math.min(
          INITIAL_CONCURRENCY,
          this.config.maxConcurrency,
        ),
        maxConcurrency: this.config.maxConcurrency,
        failureThreshold: this.config.failureThreshold,
        recoveryCooldownMs: this.config.recoveryCooldownMs,
      });
      provider.excludedReason = NOT_PROBED;
      this.providers.push(provider);
    });

    if (this.providers.length === 0) {
      throw new Error('rpcconfig.json urls holds no valid RPC URL');
    }

    // Ready once one provider passes its probe: a dead provider would
    // otherwise hold every first call until its timeout.
    this.ready = new Promise<void>((resolve) => {
      const probes = this.providers.map((provider) =>
        this.probe(provider).then(() => {
          if (provider.excludedReason === null) {
            resolve();
          }
        }),
      );
      void Promise.all(probes).then(() => {
        if (this.providers.every((p) => p.excludedReason !== null)) {
          this.logger.error(
            'No RPC provider passed its probe; calls fail until one does',
          );
        }
        resolve();
      });
    });
    this.healthcheckTimer = setInterval(() => {
      void this.runHealthcheck();
    }, this.config.healthcheckIntervalMs);
    this.healthcheckTimer.unref();
  }

  onModuleDestroy() {
    if (this.healthcheckTimer) {
      clearInterval(this.healthcheckTimer);
      this.healthcheckTimer = null;
    }
    this.shutdown.abort();
    this.wakeAll();
  }

  getAllowedMethods(): string[] {
    return [...this.config.allowedMethods];
  }

  knownHead(): number | null {
    const heads = this.providers
      .filter((p) => p.excludedReason === null && p.head !== null)
      .map((p) => p.head as number);
    return heads.length > 0 ? Math.max(...heads) : null;
  }

  // Asks the pool for the head now, for a caller that saw a newer block than
  // the last healthcheck did.
  async freshHead(): Promise<number | null> {
    await this.call('eth_blockNumber').catch(() => undefined);
    return this.knownHead();
  }

  snapshot() {
    const now = Date.now();
    return {
      chainId: this.config.chainId,
      providers: this.providers.map((p) => p.snapshot(now)),
    };
  }

  // Sends one call to the best provider, and to the next one on a provider
  // failure, at most maxAttempts times. A JSON-RPC error about the request
  // itself is thrown at once.
  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    await this.ready;
    const tried = new Set<RpcProvider>();
    const attempts: string[] = [];

    while (tried.size < this.config.maxAttempts) {
      const provider = await this.acquire(tried, method);
      if (!provider) {
        break;
      }
      if (tried.size > 0) {
        this.retries.inc({ method });
      }
      tried.add(provider);

      try {
        return (await this.exchange(
          provider,
          method,
          this.request(method, params),
          (body) => {
            const value = readSingle(body);
            if (method === 'eth_blockNumber') {
              provider.head = readHead(body);
            }
            return { value };
          },
        )) as T;
      } catch (error) {
        if (!(error instanceof RpcProviderError)) {
          throw error;
        }
        attempts.push(failureText(provider, error));
      } finally {
        this.release(provider);
      }
    }

    throw this.unavailable(method, attempts);
  }

  // Sends the calls in JSON-RPC batches sized for each provider, spread over
  // the providers with free slots. Each result keeps the index of its call.
  async batch<T = unknown>(calls: RpcCall[]): Promise<RpcResult<T>[]> {
    await this.ready;
    const results = new Array<RpcResult<T>>(calls.length);
    const pending: BatchItem[] = calls.map((call, index) => ({
      index,
      call,
      tried: new Set(),
      attempts: [],
    }));
    const running = new Set<Promise<void>>();
    // An error that is neither the provider's nor the request's, such as
    // params that cannot be serialised: no more chunks go out, the running
    // ones drain, and the batch throws it.
    let fatal: Error | undefined;
    const giveUp = (item: BatchItem) => {
      pending.splice(pending.indexOf(item), 1);
      results[item.index] = {
        ok: false,
        error: this.unavailable(item.call.method, item.attempts),
      };
    };

    while ((pending.length > 0 && fatal === undefined) || running.size > 0) {
      const first = pending[0];
      if (!first || fatal !== undefined) {
        await Promise.race(running);
        continue;
      }
      if (first.tried.size >= this.config.maxAttempts) {
        giveUp(first);
        continue;
      }

      const provider = await this.acquire(first.tried, first.call.method);
      if (provider && fatal !== undefined) {
        this.release(provider);
        continue;
      }
      // Running chunks may have put items back while this waited, so the
      // head of `pending` is read again rather than trusted.
      if (!provider) {
        giveUp(first);
        continue;
      }

      const size = Math.min(
        provider.capabilities.maxBatch,
        this.config.maxBatchSize,
      );
      const chunk: BatchItem[] = [];
      for (let i = 0; i < pending.length && chunk.length < size; ) {
        const item = pending[i];
        if (
          item.tried.has(provider) ||
          item.tried.size >= this.config.maxAttempts ||
          !serves(provider, item.call.method)
        ) {
          i += 1;
          continue;
        }
        chunk.push(...pending.splice(i, 1));
      }
      if (chunk.length === 0) {
        this.release(provider);
        continue;
      }
      for (const item of chunk) {
        if (item.tried.size > 0) {
          this.retries.inc({ method: item.call.method });
        }
        item.tried.add(provider);
      }

      const task: Promise<void> = this.sendChunk(
        provider,
        chunk,
        results,
        pending,
      )
        .catch((error: unknown) => {
          fatal ??= error instanceof Error ? error : new Error('batch failed');
        })
        .finally(() => {
          this.release(provider);
          running.delete(task);
        });
      running.add(task);
    }

    if (fatal !== undefined) {
      throw fatal;
    }
    return results;
  }

  // Sends the call to the two best providers with free slots and returns the
  // first good answer; the slower request is aborted. A request error ends
  // the race at once, since the other provider would answer the same.
  async hedged<T = unknown>(
    method: string,
    params: unknown[] = [],
  ): Promise<T> {
    await this.ready;
    const first = await this.acquire(new Set(), method);
    if (!first) {
      throw this.unavailable(method, []);
    }
    const second = this.pick(new Set([first]), method);
    if (second) {
      second.inFlight += 1;
    }
    const contenders = second ? [first, second] : [first];
    const controller = new AbortController();
    const failures: string[] = [];

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let left = contenders.length;
      const finish = (done: () => void) => {
        if (!settled) {
          settled = true;
          controller.abort();
          done();
        }
      };

      for (const provider of contenders) {
        this.exchange(
          provider,
          method,
          this.request(method, params),
          (body) => ({ value: readSingle(body) }),
          controller.signal,
        )
          .then((value) => finish(() => resolve(value as T)))
          .catch((error: unknown) => {
            if (error instanceof RpcProviderError) {
              failures.push(failureText(provider, error));
            } else {
              finish(() =>
                reject(
                  error instanceof Error ? error : new Error(String(error)),
                ),
              );
            }
          })
          .finally(() => {
            this.release(provider);
            left -= 1;
            if (left === 0) {
              finish(() => reject(this.unavailable(method, failures)));
            }
          });
      }
    });
  }

  private request(method: string, params: unknown[]) {
    return { jsonrpc: '2.0', id: this.nextId++, method, params };
  }

  private unavailable(method: string, attempts: string[]): RpcUnavailableError {
    return new RpcUnavailableError(
      attempts.length > 0
        ? `${method} failed on every provider tried`
        : `${method}: no provider is available`,
      attempts,
    );
  }

  private async sendChunk<T>(
    provider: RpcProvider,
    chunk: BatchItem[],
    results: RpcResult<T>[],
    pending: BatchItem[],
  ): Promise<void> {
    const requests = chunk.map((item) =>
      this.request(item.call.method, item.call.params),
    );
    const byId = new Map(requests.map((request, i) => [request.id, chunk[i]]));
    const methods = new Set(chunk.map((item) => item.call.method));
    const label = methods.size === 1 ? chunk[0].call.method : 'batch';
    const retry: BatchItem[] = [];

    try {
      if (chunk.length === 1) {
        const item = chunk[0];
        try {
          const value = await this.exchange(
            provider,
            label,
            requests[0],
            (body) => ({ value: readResult(body, item.call) }),
          );
          results[item.index] = { ok: true, result: value as T };
        } catch (error) {
          if (!(error instanceof RpcRequestError)) {
            throw error;
          }
          results[item.index] = { ok: false, error };
        }
        return;
      }

      await this.exchange(provider, label, requests, (body) => {
        if (!Array.isArray(body)) {
          throw new RpcProviderError(
            'invalid_response',
            'a batch answer is not a list',
          );
        }
        let failure: RpcProviderError | undefined;
        const answered = new Set<BatchItem>();
        for (const response of body) {
          const item = isResponse(response)
            ? byId.get(response.id as number)
            : undefined;
          if (!item || answered.has(item)) {
            continue;
          }
          answered.add(item);
          try {
            results[item.index] = {
              ok: true,
              result: readResult(response, item.call) as T,
            };
          } catch (error) {
            if (error instanceof RpcRequestError) {
              results[item.index] = { ok: false, error };
            } else {
              failure = error as RpcProviderError;
              item.attempts.push(failureText(provider, failure));
              retry.push(item);
            }
          }
        }
        for (const item of chunk) {
          if (!answered.has(item)) {
            item.attempts.push(`${provider.label}: no answer in the batch`);
            retry.push(item);
          }
        }
        if (!failure && retry.length > 0) {
          failure = new RpcProviderError(
            'invalid_response',
            'the batch answer missed items',
          );
        }
        return { value: undefined, failure };
      });
    } catch (error) {
      if (!(error instanceof RpcProviderError)) {
        throw error;
      }
      for (const item of chunk) {
        if (results[item.index] === undefined && !retry.includes(item)) {
          item.attempts.push(failureText(provider, error));
          retry.push(item);
        }
      }
    }

    pending.unshift(...retry);
  }

  // One HTTP exchange with health, latency and metrics recorded. A request
  // aborted by the caller or by shutdown says nothing about the provider and
  // records nothing.
  private async exchange<R>(
    provider: RpcProvider,
    method: string,
    body: unknown,
    parse: (body: unknown) => Parsed<R>,
    signal?: AbortSignal,
  ): Promise<R> {
    // A listener removed after the request, not AbortSignal.any on the
    // long-lived shutdown signal, which some Node releases leak per call.
    const local = new AbortController();
    const abort = () => local.abort();
    const sources = signal
      ? [signal, this.shutdown.signal]
      : [this.shutdown.signal];
    sources.forEach((s) => s.addEventListener('abort', abort, { once: true }));
    if (sources.some((s) => s.aborted)) {
      local.abort();
    }
    const combined = local.signal;
    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;

    try {
      const parsed = parse(
        await this.transport(
          provider.url,
          body,
          this.config.timeoutMs,
          combined,
        ),
      );
      if (parsed.failure) {
        this.fail(provider, method, parsed.failure, startedAt, elapsed());
      } else {
        this.succeed(provider, method, 'ok', startedAt, elapsed());
      }
      return parsed.value;
    } catch (error) {
      if (combined.aborted) {
        throw error;
      }
      if (error instanceof RpcRequestError) {
        this.succeed(provider, method, 'request_error', startedAt, elapsed());
      } else if (error instanceof RpcProviderError) {
        this.fail(provider, method, error, startedAt, elapsed());
      }
      throw error;
    } finally {
      sources.forEach((s) => s.removeEventListener('abort', abort));
    }
  }

  private succeed(
    provider: RpcProvider,
    method: string,
    outcome: string,
    startedAt: number,
    ms: number,
  ) {
    this.observe(provider, method, outcome, ms);
    if (provider.recordSuccess(ms, startedAt)) {
      this.logger.log(`${provider.label} is back after its cooldown`);
      this.wakeAll();
    }
  }

  private fail(
    provider: RpcProvider,
    method: string,
    error: RpcProviderError,
    startedAt: number,
    ms: number,
  ) {
    this.observe(provider, method, 'provider_error', ms);
    this.providerErrors.inc({ provider: provider.label, kind: error.kind });
    if (provider.recordFailure(error, startedAt)) {
      this.logger.warn(
        `${provider.label} cools down for ${this.config.recoveryCooldownMs} ms after: ${provider.lastError}`,
      );
      // Waiters that counted on this provider must look again, or fail.
      this.wakeAll();
    }
  }

  private observe(
    provider: RpcProvider,
    method: string,
    outcome: string,
    ms: number,
  ) {
    this.duration.observe(
      { provider: provider.label, method, outcome },
      ms / 1000,
    );
  }

  private pick(
    exclude: ReadonlySet<RpcProvider>,
    method?: string,
  ): RpcProvider | null {
    const now = Date.now();
    let best: RpcProvider | null = null;
    for (const provider of this.providers) {
      if (
        !provider.isAvailable(now) ||
        exclude.has(provider) ||
        !serves(provider, method) ||
        !provider.hasFreeSlot()
      ) {
        continue;
      }
      if (!best || provider.score() < best.score()) {
        best = provider;
      }
    }
    return best;
  }

  // Waits for a free slot on an available provider outside `exclude` that
  // serves the method; null when no such provider is available at all. A
  // wait ends because a busy provider releases a slot, and each release is
  // bounded by timeoutMs.
  private async acquire(
    exclude: ReadonlySet<RpcProvider>,
    method?: string,
  ): Promise<RpcProvider | null> {
    for (;;) {
      const now = Date.now();
      if (
        this.shutdown.signal.aborted ||
        !this.providers.some(
          (p) => p.isAvailable(now) && !exclude.has(p) && serves(p, method),
        )
      ) {
        return null;
      }
      const provider = this.pick(exclude, method);
      if (provider) {
        provider.inFlight += 1;
        return provider;
      }
      await new Promise<void>((wake) => this.waiters.push(wake));
    }
  }

  // Every waiter looks again. Waking only one lets a waiter that cannot use
  // the freed slot, or that takes another provider, strand the rest: two
  // reviews found such hangs, so the cost of O(waiters) per release stays.
  private release(provider: RpcProvider) {
    provider.inFlight -= 1;
    this.wakeAll();
  }

  private wakeAll() {
    this.waiters.splice(0).forEach((wake) => wake());
  }

  private async probe(provider: RpcProvider): Promise<void> {
    if (this.probing.has(provider)) {
      return;
    }
    this.probing.add(provider);
    try {
      await this.probeChain(provider);
    } finally {
      this.probing.delete(provider);
    }
  }

  private async probeChain(provider: RpcProvider): Promise<void> {
    const ask = (method: string) =>
      this.exchange(provider, method, this.request(method, []), (body) => ({
        value: readSingle(body),
      }));

    let chainId: number;
    try {
      chainId = Number(await ask('eth_chainId'));
      provider.head = await this.exchange(
        provider,
        'eth_blockNumber',
        this.request('eth_blockNumber', []),
        (body) => ({ value: readHead(body) }),
      );
    } catch (error) {
      if (this.shutdown.signal.aborted) {
        return;
      }
      const reason =
        error instanceof RpcProviderError
          ? `${error.kind}: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      if (reason !== provider.lastProbeFailure) {
        this.logger.warn(`${provider.label} failed its probe: ${reason}`);
      }
      provider.lastProbeFailure = reason;
      provider.lastError = reason;
      return;
    }
    provider.lastProbeFailure = null;

    if (chainId !== this.config.chainId) {
      provider.excludedReason = `serves chain ${chainId}, not ${this.config.chainId}`;
      this.logger.error(
        `${provider.label} ${provider.excludedReason}; excluded`,
      );
      return;
    }

    await this.probeCapabilities(provider);
    provider.excludedReason = null;
    this.logger.log(
      `${provider.label} ready: ${JSON.stringify(provider.capabilities)}`,
    );
    this.wakeAll();
  }

  private async probeCapabilities(provider: RpcProvider): Promise<void> {
    // A recent block: a pruned node traces it, block 1 needs an archive.
    const recent = `0x${Math.max(1, (provider.head ?? 2) - 1).toString(16)}`;
    const probes = await Promise.all([
      this.probeBatch(provider),
      this.supports(provider, 'eth_getBlockReceipts', ['latest']),
      this.supports(provider, 'trace_block', [recent]),
      this.supports(provider, 'debug_traceBlockByNumber', [
        recent,
        { tracer: 'callTracer' },
      ]),
    ]);
    if (this.shutdown.signal.aborted) {
      return;
    }
    const [batch, receipts, trace, debug] = probes;
    const traces = {
      value: trace.value ? 'trace' : debug.value ? 'debug' : null,
      settled: trace.value || (trace.settled && (debug.value || debug.settled)),
    } as const;
    // A field keeps its earlier value until its own probe is answered, so a
    // short outage cannot turn a confirmed batch size back into 1.
    const current = provider.capabilities;
    const capabilities: ProviderCapabilities = {
      maxBatch: batch.settled ? batch.value : current.maxBatch,
      blockReceipts: receipts.settled ? receipts.value : current.blockReceipts,
      traces: traces.settled ? traces.value : current.traces,
    };
    const unanswered = [
      batch.settled ? null : 'maxBatch',
      receipts.settled ? null : 'blockReceipts',
      traces.settled ? null : 'traces',
    ].filter((name) => name !== null);

    if (
      JSON.stringify(capabilities) !== JSON.stringify(provider.capabilities)
    ) {
      provider.capabilities = capabilities;
      if (provider.excludedReason === null) {
        this.logger.log(
          `${provider.label} capabilities: ${JSON.stringify(capabilities)}`,
        );
      }
    }
    provider.capabilityProbes += 1;
    provider.capabilitiesSettled =
      unanswered.length === 0 ||
      provider.capabilityProbes >= MAX_CAPABILITY_PROBES;
    if (unanswered.length > 0 && provider.capabilitiesSettled) {
      this.logger.warn(
        `${provider.label} left ${unanswered.join(', ')} unanswered ${MAX_CAPABILITY_PROBES} times; kept as ${JSON.stringify(capabilities)}`,
      );
    }
  }

  // Probes of optional features bypass health: a provider that lacks one
  // answers with an error, and that must not put it into cooldown. Only a
  // probe the provider left unanswered keeps the capability unknown.
  private async quietly(provider: RpcProvider, body: unknown): Promise<Probed> {
    try {
      const answer = await this.transport(
        provider.url,
        body,
        this.config.timeoutMs,
        this.shutdown.signal,
      );
      // A rate limit or a lagging node inside a 200 answer is no answer yet.
      const errors = (Array.isArray(answer) ? answer : [answer])
        .filter(isResponse)
        .map((item) => item.error)
        .filter((error) => error !== undefined && error !== null);
      const busy = errors.some((error) => {
        const classified = classifyJsonRpcError(error);
        return (
          classified instanceof RpcProviderError &&
          (classified.kind === 'rate_limit' ||
            classified.kind === 'node_error' ||
            classified.kind === 'behind')
        );
      });
      return busy ? { answered: false } : { answered: true, body: answer };
    } catch (error) {
      return isUnanswered(error)
        ? { answered: false }
        : { answered: true, body: null };
    }
  }

  private async supports(
    provider: RpcProvider,
    method: string,
    params: unknown[],
  ): Promise<{ value: boolean; settled: boolean }> {
    const probed = await this.quietly(provider, this.request(method, params));
    return {
      value:
        probed.answered &&
        isResponse(probed.body) &&
        Array.isArray(probed.body.result),
      settled: probed.answered,
    };
  }

  private async probeBatch(
    provider: RpcProvider,
  ): Promise<{ value: number; settled: boolean }> {
    let settled = true;
    for (const size of BATCH_PROBE_SIZES.filter(
      (s) => s <= this.config.maxBatchSize,
    )) {
      const requests = Array.from({ length: size }, () =>
        this.request('eth_blockNumber', []),
      );
      const probed = await this.quietly(provider, requests);
      settled &&= probed.answered;
      if (
        probed.answered &&
        Array.isArray(probed.body) &&
        probed.body.length === size &&
        probed.body.every((r) => isResponse(r) && r.result !== undefined)
      ) {
        return { value: size, settled: true };
      }
    }
    return { value: 1, settled };
  }

  private async runHealthcheck(): Promise<void> {
    if (this.healthcheckRunning) {
      return;
    }
    this.healthcheckRunning = true;
    try {
      await Promise.all(
        this.providers.map(async (provider) => {
          if (provider.excludedReason === NOT_PROBED) {
            return this.probe(provider);
          }
          if (provider.excludedReason !== null) {
            return;
          }
          // A success here ends a cooldown: the provider has proved it is up.
          const head = await this.exchange(
            provider,
            'eth_blockNumber',
            this.request('eth_blockNumber', []),
            (body) => ({ value: readHead(body) }),
          ).catch(() => null);
          if (head === null) {
            return;
          }
          provider.head = head;
          // Not awaited: a slow re-probe must not hold back the next tick.
          if (!provider.capabilitiesSettled && !this.probing.has(provider)) {
            this.probing.add(provider);
            void this.probeCapabilities(provider).finally(() =>
              this.probing.delete(provider),
            );
          }
        }),
      );
    } finally {
      this.healthcheckRunning = false;
    }
  }

  private providerGauge(
    registry: Registry,
    name: string,
    help: string,
    read: (provider: RpcProvider) => number,
  ) {
    const providers = this.providers;
    new Gauge({
      name,
      help,
      labelNames: ['provider'],
      registers: [registry],
      collect() {
        this.reset();
        for (const provider of providers) {
          this.set({ provider: provider.label }, read(provider));
        }
      },
    });
  }
}
