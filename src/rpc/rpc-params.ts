// Checks the params of each method /rpc/call may proxy and rebuilds them from
// the checked fields only. A method without a check here cannot be allowed:
// an unchecked call can make every provider time out, or answer "header not
// found", either of which puts the whole pool into cooldown.

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const BLOCK_TAGS = new Set([
  'latest',
  'earliest',
  'pending',
  'safe',
  'finalized',
]);

// The widest eth_getLogs range a caller may ask for with an address or a
// topic; without either, one block's logs already run to megabytes.
export const MAX_LOG_RANGE = 100;
const MAX_LOG_ADDRESSES = 20;
const MAX_TOPIC_POSITIONS = 4;
const MAX_TOPIC_ALTERNATIVES = 16;

// `pastHead` marks a refusal that a fresher head may lift.
export type Checked =
  | { params: unknown[] }
  | { error: string; pastHead?: true };

// The highest head a provider reported, or null before any did.
type Check = (params: unknown[], head: number | null) => Checked;

const PAST_HEAD = 'a block is past the known head';

function beyond(block: string, head: number | null): boolean {
  return head !== null && BigInt(block) > BigInt(head);
}

function checkBlock(value: unknown, head: number | null): string | null {
  if (typeof value !== 'string') {
    return 'a block must be a hex number or a tag';
  }
  if (BLOCK_TAGS.has(value)) {
    return null;
  }
  if (!QUANTITY.test(value)) {
    return 'a block must be a hex number or a tag';
  }
  return beyond(value, head) ? PAST_HEAD : null;
}

function noParams(params: unknown[]): Checked {
  return params.length === 0 ? { params: [] } : { error: 'takes no params' };
}

function checkTopics(topics: unknown): string | null {
  if (!Array.isArray(topics) || topics.length > MAX_TOPIC_POSITIONS) {
    return `topics must be a list of at most ${MAX_TOPIC_POSITIONS}`;
  }
  const valid = topics.every(
    (topic) =>
      topic === null ||
      (typeof topic === 'string' && HASH.test(topic)) ||
      (Array.isArray(topic) &&
        topic.length > 0 &&
        topic.length <= MAX_TOPIC_ALTERNATIVES &&
        topic.every((t) => typeof t === 'string' && HASH.test(t))),
  );
  return valid
    ? null
    : 'each topic must be null, a hash or a non-empty list of hashes';
}

function checkLogFilter(params: unknown[], head: number | null): Checked {
  const [filter] = params;
  if (
    params.length !== 1 ||
    typeof filter !== 'object' ||
    filter === null ||
    Array.isArray(filter)
  ) {
    return { error: 'takes one filter object' };
  }
  const { address, topics, blockHash, fromBlock, toBlock } = filter as Record<
    string,
    unknown
  >;
  const rebuilt: Record<string, unknown> = {};

  if (address !== undefined) {
    const addresses = Array.isArray(address) ? address : [address];
    // An empty list means "every address" to a node.
    if (
      addresses.length === 0 ||
      addresses.length > MAX_LOG_ADDRESSES ||
      !addresses.every((a) => typeof a === 'string' && ADDRESS.test(a))
    ) {
      return {
        error: `address must be an address or a list of 1 to ${MAX_LOG_ADDRESSES}`,
      };
    }
    rebuilt.address = address;
  }

  if (topics !== undefined) {
    const topicError = checkTopics(topics);
    if (topicError) {
      return { error: topicError };
    }
    rebuilt.topics = topics;
  }

  if (blockHash !== undefined) {
    if (fromBlock !== undefined || toBlock !== undefined) {
      return { error: 'blockHash excludes fromBlock and toBlock' };
    }
    if (typeof blockHash !== 'string' || !HASH.test(blockHash)) {
      return { error: 'blockHash must be a hash' };
    }
    return { params: [{ ...rebuilt, blockHash }] };
  }

  // Block numbers only: a tag cannot be bounded without the head.
  if (
    typeof fromBlock !== 'string' ||
    typeof toBlock !== 'string' ||
    !QUANTITY.test(fromBlock) ||
    !QUANTITY.test(toBlock)
  ) {
    return {
      error:
        'fromBlock and toBlock must be hex block numbers, or use blockHash',
    };
  }
  // Only an address narrows enough: a common topic such as Transfer still
  // matches hundreds of logs a block.
  const narrowed = rebuilt.address !== undefined;
  const widest = narrowed ? MAX_LOG_RANGE : 1;
  const range = BigInt(toBlock) - BigInt(fromBlock);
  if (range < 0n || range >= BigInt(widest)) {
    return {
      error: narrowed
        ? `the block range must hold 1 to ${MAX_LOG_RANGE} blocks`
        : 'without an address, the range must be one block',
    };
  }
  if (beyond(toBlock, head)) {
    return { error: 'toBlock is past the known head', pastHead: true };
  }
  return { params: [{ ...rebuilt, fromBlock, toBlock }] };
}

export const PARAM_CHECKS: Readonly<Record<string, Check>> = {
  eth_blockNumber: noParams,
  eth_chainId: noParams,
  eth_getBlockByNumber: (params, head) => {
    if (params.length !== 2 || typeof params[1] !== 'boolean') {
      return { error: 'takes [block number or tag, boolean]' };
    }
    const error = checkBlock(params[0], head);
    if (!error) {
      return { params: [params[0], params[1]] };
    }
    return error === PAST_HEAD ? { error, pastHead: true } : { error };
  },
  eth_getTransactionByHash: (params) =>
    params.length === 1 && typeof params[0] === 'string' && HASH.test(params[0])
      ? { params: [params[0]] }
      : { error: 'takes [transaction hash]' },
  eth_getLogs: checkLogFilter,
};

export function checkParams(
  method: string,
  params: unknown,
  head: number | null,
): Checked {
  if (!Array.isArray(params)) {
    return { error: 'params must be a list' };
  }
  const check = PARAM_CHECKS[method];
  return check
    ? check(params, head)
    : { error: 'no params check exists for this method' };
}
