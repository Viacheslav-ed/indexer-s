import { RpcProviderError } from './rpc.errors';

export interface ProviderCapabilities {
  // 1 when the provider refuses JSON-RPC batches.
  maxBatch: number;
  blockReceipts: boolean;
  traces: 'trace' | 'debug' | null;
}

export interface ProviderLimits {
  initialConcurrency: number;
  maxConcurrency: number;
  failureThreshold: number;
  recoveryCooldownMs: number;
}

// Latency assumed for a provider not yet measured, so it gets tried.
const UNMEASURED_LATENCY_MS = 500;
const LATENCY_SMOOTHING = 0.3;

export class RpcProvider {
  // Host only: the path may carry an API key and must not reach a label.
  readonly label: string;
  capabilities: ProviderCapabilities = {
    maxBatch: 1,
    blockReceipts: false,
    traces: null,
  };
  // False while a capability probe got no answer (a timeout, a network error,
  // a rate limit or a 5xx), so the healthcheck probes again, a few times at
  // most, instead of keeping a too-small batch for good.
  capabilitiesSettled = false;
  capabilityProbes = 0;
  lastProbeFailure: string | null = null;
  excludedReason: string | null = null;
  inFlight = 0;
  head: number | null = null;
  lastError: string | null = null;
  private concurrency: number;
  private ewmaLatencyMs: number | null = null;
  private consecutiveFailures = 0;
  private cooldownStartedAt = 0;
  private cooldownUntil = 0;
  private lastDecreaseAt = 0;

  constructor(
    readonly url: string,
    index: number,
    private readonly limits: ProviderLimits,
  ) {
    this.label = `${index}:${new URL(url).host}`;
    this.concurrency = limits.initialConcurrency;
  }

  get concurrencyLimit(): number {
    return Math.max(1, Math.floor(this.concurrency));
  }

  isAvailable(now = Date.now()): boolean {
    return this.excludedReason === null && this.cooldownUntil <= now;
  }

  hasFreeSlot(): boolean {
    return this.inFlight < this.concurrencyLimit;
  }

  // Lower is better: a fast provider with spare slots wins, and recent
  // failures push a provider back.
  score(): number {
    const latency = this.ewmaLatencyMs ?? UNMEASURED_LATENCY_MS;
    return (
      latency *
      (1 + this.inFlight / this.concurrencyLimit) *
      (1 + this.consecutiveFailures)
    );
  }

  // Returns true when the success ended a cooldown.
  recordSuccess(latencyMs: number, startedAt: number): boolean {
    this.ewmaLatencyMs =
      this.ewmaLatencyMs === null
        ? latencyMs
        : this.ewmaLatencyMs * (1 - LATENCY_SMOOTHING) +
          latencyMs * LATENCY_SMOOTHING;

    // A late answer to a request sent before the cooldown proves nothing.
    if (startedAt < this.cooldownStartedAt) {
      return false;
    }

    const endedCooldown = this.cooldownUntil > 0;
    this.consecutiveFailures = 0;
    this.cooldownUntil = 0;
    this.lastError = null;
    // Additive increase: about one more slot per full window of successes.
    this.concurrency = Math.min(
      this.limits.maxConcurrency,
      this.concurrency + 1 / this.concurrencyLimit,
    );
    return endedCooldown;
  }

  // Returns true when the failure put the provider into cooldown.
  // `startedAt` and `mark` come from performance.now(), so requests sent in
  // the same millisecond still order before or after a decrease.
  recordFailure(
    error: RpcProviderError,
    startedAt: number,
    mark = performance.now(),
    now = Date.now(),
  ): boolean {
    this.lastError = `${error.kind}: ${error.message}`;

    if (error.kind === 'unsupported' || error.kind === 'behind') {
      return false;
    }

    // One halving and one failure per window: the 429s of requests sent
    // before the last decrease answer the old limit. A provider that keeps
    // throttling still reaches the cooldown, one window at a time.
    if (error.kind === 'rate_limit') {
      if (startedAt < this.lastDecreaseAt) {
        return false;
      }
      this.concurrency = Math.max(1, this.concurrency / 2);
      this.lastDecreaseAt = mark;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures < this.limits.failureThreshold) {
      return false;
    }

    const wasAvailable = this.cooldownUntil <= now;
    this.cooldownStartedAt = mark;
    this.cooldownUntil = now + this.limits.recoveryCooldownMs;
    return wasAvailable;
  }

  snapshot(now = Date.now()) {
    return {
      label: this.label,
      available: this.isAvailable(now),
      excludedReason: this.excludedReason,
      cooldownMs: Math.max(0, this.cooldownUntil - now),
      inFlight: this.inFlight,
      concurrencyLimit: this.concurrencyLimit,
      latencyMs:
        this.ewmaLatencyMs === null ? null : Math.round(this.ewmaLatencyMs),
      consecutiveFailures: this.consecutiveFailures,
      head: this.head,
      capabilities: this.capabilities,
      capabilitiesSettled: this.capabilitiesSettled,
      lastError: this.lastError,
    };
  }
}
