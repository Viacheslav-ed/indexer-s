import { Logger } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { type RpcService } from '../rpc/rpc.service';

export interface HeadSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export type SocketFactory = (url: string) => HeadSocket;

const QUANTITY = /^0x[0-9a-f]+$/i;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

function headOf(data: unknown): number | null {
  if (typeof data !== 'string') {
    return null;
  }
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  const number = (
    message as { params?: { result?: { number?: unknown } } } | null
  )?.params?.result?.number;
  if (typeof number !== 'string' || !QUANTITY.test(number)) {
    return null;
  }
  const head = Number(number);
  return Number.isSafeInteger(head) ? head : null;
}

// The newest block number the chain has, learnt from the pool: by polling,
// and at once when a newHeads subscription, if a WebSocket URL is set,
// reports a block. The head only grows: after a reorganisation to a shorter
// chain, live waits for the new chain to pass it.
export class HeadWatcher {
  private readonly logger = new Logger(HeadWatcher.name);
  private head: number | null = null;
  private wake: (() => void) | null = null;
  private socket: HeadSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private failedConnects = 0;
  private stopped = false;
  private readonly label: string | null;

  constructor(
    private readonly rpc: RpcService,
    private readonly wsUrl: string | null,
    private readonly pollMs: number,
    private readonly createSocket: SocketFactory = (url) =>
      new WebSocket(url) as unknown as HeadSocket,
  ) {
    // Host only: the path may carry an API key.
    this.label = wsUrl === null ? null : new URL(wsUrl).host;
  }

  get latest(): number | null {
    return this.head;
  }

  start() {
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.close();
    this.socket = null;
    this.wake?.();
  }

  // Resolves with a head above `after`, or any head when `after` is null.
  // Rejects when the signal aborts.
  async above(after: number | null, signal: AbortSignal): Promise<number> {
    for (;;) {
      signal.throwIfAborted();
      if (this.head !== null && (after === null || this.head > after)) {
        return this.head;
      }
      await this.poll();
      if (this.head !== null && (after === null || this.head > after)) {
        return this.head;
      }
      await this.waitForNews(signal);
    }
  }

  private update(head: number) {
    if (this.head === null || head > this.head) {
      this.head = head;
      this.wake?.();
    }
  }

  private async poll() {
    const head = await this.rpc.freshHead();
    if (head !== null) {
      this.update(head);
    }
  }

  private async waitForNews(signal: AbortSignal) {
    const woken = new Promise<void>((resolve) => {
      this.wake = resolve;
    });
    try {
      await Promise.race([
        woken,
        sleep(this.pollMs, undefined, { signal }).catch(() => undefined),
      ]);
    } finally {
      this.wake = null;
    }
  }

  private connect() {
    if (this.wsUrl === null || this.stopped) {
      return;
    }
    let socket: HeadSocket;
    try {
      socket = this.createSocket(this.wsUrl);
    } catch {
      this.reconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_subscribe',
          params: ['newHeads'],
        }),
      );
    };
    // A new head only wakes the waiter, which asks the pool: one socket's
    // number is not trusted on its own, since the head never goes back.
    socket.onmessage = (event) => {
      if (headOf(event.data) !== null) {
        this.failedConnects = 0;
        this.wake?.();
      }
    };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (this.socket === socket) {
        this.socket = null;
        this.reconnect();
      }
    };
  }

  private reconnect() {
    if (this.stopped) {
      return;
    }
    const delay = Math.min(
      RECONNECT_MIN_MS * 2 ** this.failedConnects,
      RECONNECT_MAX_MS,
    );
    if (this.failedConnects === 0) {
      this.logger.warn(
        `newHeads over ${this.label} is down; polling until it is back`,
      );
    }
    this.failedConnects += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }
}
