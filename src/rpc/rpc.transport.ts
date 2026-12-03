import { RpcProviderError } from './rpc.errors';

export const RPC_TRANSPORT = Symbol('RPC_TRANSPORT');

// Sends one JSON-RPC body (a call or a batch) and returns the parsed answer.
// Every failure of the provider it throws is an RpcProviderError.
export type RpcTransport = (
  url: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<unknown>;

// The error code only: the message of a fetch error can quote the URL.
function networkReason(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' ? cause.code : 'fetch failed';
}

export const fetchTransport: RpcTransport = async (
  url,
  body,
  timeoutMs,
  signal,
) => {
  // Outside the try: a body that cannot be serialised is the caller's fault.
  const payload = JSON.stringify(body);
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;

  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      signal: combined,
    });
    text = await response.text();
  } catch (error) {
    if (timeout.aborted) {
      throw new RpcProviderError('timeout', `timed out after ${timeoutMs} ms`);
    }
    if (signal?.aborted) {
      throw new RpcProviderError('network', 'aborted by the caller');
    }
    throw new RpcProviderError('network', networkReason(error));
  }

  if (response.status === 429) {
    throw new RpcProviderError('rate_limit', 'HTTP 429', 429);
  }
  if (!response.ok) {
    throw new RpcProviderError(
      'http',
      `HTTP ${response.status}`,
      response.status,
    );
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RpcProviderError('invalid_response', 'the body is not JSON');
  }
};
