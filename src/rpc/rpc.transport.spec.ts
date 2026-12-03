import { RpcProviderError } from './rpc.errors';
import { fetchTransport } from './rpc.transport';

describe('fetchTransport', () => {
  const fetchMock = jest.spyOn(global, 'fetch');

  afterEach(() => {
    fetchMock.mockReset();
  });

  afterAll(() => {
    fetchMock.mockRestore();
  });

  function answer(status: number, text: string) {
    fetchMock.mockResolvedValue(new Response(text, { status }));
  }

  async function kindOf(promise: Promise<unknown>) {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcProviderError);
    return (error as RpcProviderError).kind;
  }

  it('returns the parsed body', async () => {
    answer(200, '{"jsonrpc":"2.0","id":1,"result":"0x1"}');

    await expect(fetchTransport('https://n', {}, 1000)).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: '0x1',
    });
  });

  it.each([
    [429, 'rate_limit'],
    [503, 'http'],
    [400, 'http'],
  ])('reads HTTP %p as %p', async (status, kind) => {
    answer(status, 'nope');

    await expect(kindOf(fetchTransport('https://n', {}, 1000))).resolves.toBe(
      kind,
    );
  });

  it('reads a body that is not JSON as invalid_response', async () => {
    answer(200, '<html>');

    await expect(kindOf(fetchTransport('https://n', {}, 1000))).resolves.toBe(
      'invalid_response',
    );
  });

  it('reads a refused connection as network', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(kindOf(fetchTransport('https://n', {}, 1000))).resolves.toBe(
      'network',
    );
  });

  it('aborts the request at the timeout and says so', async () => {
    let seen: AbortSignal | undefined;
    fetchMock.mockImplementation((_url, init) => {
      seen = init?.signal ?? undefined;
      return new Promise((_, reject) =>
        seen?.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    });

    await expect(kindOf(fetchTransport('https://n', {}, 20))).resolves.toBe(
      'timeout',
    );
    expect(seen?.aborted).toBe(true);
  });

  it('names a network failure by its code, never by a message that may quote the URL', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed for https://u:secret@node'), {
        cause: { code: 'ECONNREFUSED' },
      }),
    );

    const error = await fetchTransport('https://n', {}, 1000).catch(
      (e: unknown) => e,
    );

    expect((error as Error).message).toBe('ECONNREFUSED');
  });

  it("lets a body that cannot be serialised fail as the caller's error", async () => {
    const error = await fetchTransport('https://n', { n: 1n }, 1000).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
