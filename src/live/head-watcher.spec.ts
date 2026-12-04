import { RpcService } from '../rpc/rpc.service';
import { HeadWatcher, type HeadSocket } from './head-watcher';

class FakeSocket implements HeadSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closed = false;

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
  }

  head(number: number) {
    this.onmessage?.({
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: {
          subscription: '0x1',
          result: { number: `0x${number.toString(16)}` },
        },
      }),
    });
  }
}

function fakeRpc(heads: (number | null)[]) {
  const freshHead = jest.fn(() => Promise.resolve(heads.shift() ?? null));
  return { rpc: { freshHead } as unknown as RpcService, freshHead };
}

describe('HeadWatcher', () => {
  const signal = new AbortController().signal;
  let watcher: HeadWatcher | undefined;

  afterEach(() => watcher?.stop());

  it('polls until the head passes the given block', async () => {
    const { rpc, freshHead } = fakeRpc([10, 10, 11]);
    watcher = new HeadWatcher(rpc, null, 5);

    await expect(watcher.above(10, signal)).resolves.toBe(11);
    expect(freshHead).toHaveBeenCalledTimes(3);
  });

  it('takes any head before the first block', async () => {
    const { rpc } = fakeRpc([42]);
    watcher = new HeadWatcher(rpc, null, 5);

    await expect(watcher.above(null, signal)).resolves.toBe(42);
  });

  it('never moves the head back', async () => {
    const { rpc } = fakeRpc([12, 9, 13]);
    watcher = new HeadWatcher(rpc, null, 5);

    await watcher.above(null, signal);
    await expect(watcher.above(12, signal)).resolves.toBe(13);
  });

  it('asks the pool at once when the subscription reports a head', async () => {
    const { rpc, freshHead } = fakeRpc([10, 11]);
    const sockets: FakeSocket[] = [];
    watcher = new HeadWatcher(rpc, 'wss://ws.example/key', 60_000, () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    watcher.start();
    sockets[0].onopen?.();
    expect(JSON.parse(sockets[0].sent[0])).toMatchObject({
      method: 'eth_subscribe',
      params: ['newHeads'],
    });

    const waiting = watcher.above(10, signal);
    // The socket's own number is no head: the pool's answer is.
    setTimeout(() => sockets[0].head(999), 5);

    await expect(waiting).resolves.toBe(11);
    expect(freshHead).toHaveBeenCalledTimes(2);
    expect(watcher.latest).toBe(11);
  });

  it('reconnects after the socket closes, and closes it on stop', () => {
    jest.useFakeTimers();
    try {
      const { rpc } = fakeRpc([]);
      const sockets: FakeSocket[] = [];
      watcher = new HeadWatcher(rpc, 'wss://ws.example/key', 1000, () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      });
      watcher.start();
      sockets[0].onclose?.();
      jest.advanceTimersByTime(1000);
      expect(sockets).toHaveLength(2);

      watcher.stop();
      expect(sockets[1].closed).toBe(true);
      sockets[1].onclose?.();
      jest.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops waiting when the signal aborts', async () => {
    const { rpc } = fakeRpc([]);
    watcher = new HeadWatcher(rpc, null, 60_000);
    const controller = new AbortController();

    const waiting = watcher.above(null, controller.signal);
    setTimeout(() => controller.abort(), 5);

    await expect(waiting).rejects.toThrow();
  });
});
