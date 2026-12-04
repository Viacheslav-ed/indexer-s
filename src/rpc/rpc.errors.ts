export type ProviderFailureKind =
  | 'timeout'
  | 'network'
  | 'rate_limit'
  | 'http'
  | 'invalid_response'
  | 'node_error'
  // The node lacks the method: another provider may have it, and the
  // provider stays healthy for every other method.
  | 'unsupported'
  // The node has not imported the data yet, such as a block just past its
  // head: another provider may have it, and a lag of a block or two near the
  // head is no fault.
  | 'behind';

const MAX_TEXT = 200;

// Provider text reaches logs, /stats and HTTP answers: keep it short and
// free of control characters that could forge log lines.
export function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT)}…` : flat;
}

// The provider failed: the same request may succeed on another provider.
export class RpcProviderError extends Error {
  constructor(
    readonly kind: ProviderFailureKind,
    message: string,
    // The HTTP status, for a failure the provider answered with one.
    readonly status?: number,
  ) {
    super(cleanText(message));
    this.name = 'RpcProviderError';
  }
}

// The node answered with a JSON-RPC error about the request itself: another
// provider would answer the same, so it is returned, never retried.
export class RpcRequestError extends Error {
  // Provider-made: kept only as short plain text.
  readonly data?: string;

  constructor(
    readonly code: number,
    message: string,
    data?: unknown,
  ) {
    super(cleanText(message));
    this.name = 'RpcRequestError';
    this.data = typeof data === 'string' ? cleanText(data) : undefined;
  }
}

export class RpcUnavailableError extends Error {
  constructor(
    message: string,
    readonly attempts: string[],
  ) {
    super(message);
    this.name = 'RpcUnavailableError';
  }
}

// Codes and texts that say the node, not the request, is at fault. Public
// providers send rate limits and lagging-node errors under many codes, so the
// text decides as well. -32005 is a limit by EIP-1474, except when its text
// says the request asked for too much, which another provider refuses too.
const UNSUPPORTED_CODES = new Set([-32601, -32004]);
const NODE_ERROR_CODES = new Set([-32002, -32603]);
const RATE_LIMIT_TEXT =
  /rate limit|rate exceeded|too many requests|quota|capacity|throttl|requests? per/i;
const TOO_MUCH_TEXT =
  /more than \d+ results|too many results|response size|block range (is )?too (large|wide)|exceeds? .*block range|range (is )?too (large|wide)/i;
// Checked before the "too much" texts: "block range extends beyond current
// head block" is a lagging node, which another provider may answer.
const BEHIND_TEXT =
  /header not found|beyond (the )?current head|extends beyond/i;
const NODE_STATE_TEXT = /missing trie node|unknown ancestor/i;

export function classifyJsonRpcError(
  error: unknown,
): RpcProviderError | RpcRequestError {
  if (
    typeof error !== 'object' ||
    error === null ||
    !Number.isInteger((error as { code?: unknown }).code) ||
    typeof (error as { message?: unknown }).message !== 'string'
  ) {
    return new RpcProviderError('invalid_response', 'a malformed error body');
  }

  const { code, message, data } = error as {
    code: number;
    message: string;
    data?: unknown;
  };
  const text = `RPC ${code}: ${message}`;

  if (BEHIND_TEXT.test(message)) {
    return new RpcProviderError('behind', text);
  }
  if (NODE_STATE_TEXT.test(message)) {
    return new RpcProviderError('node_error', text);
  }
  if (TOO_MUCH_TEXT.test(message)) {
    return new RpcRequestError(code, message, data);
  }
  if (code === 429 || code === -32005 || RATE_LIMIT_TEXT.test(message)) {
    return new RpcProviderError('rate_limit', text);
  }
  if (UNSUPPORTED_CODES.has(code)) {
    return new RpcProviderError('unsupported', text);
  }
  if (NODE_ERROR_CODES.has(code)) {
    return new RpcProviderError('node_error', text);
  }

  return new RpcRequestError(code, message, data);
}
