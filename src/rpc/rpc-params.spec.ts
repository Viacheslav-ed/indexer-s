import { checkParams, MAX_LOG_RANGE } from './rpc-params';

const HASH = `0x${'ab'.repeat(32)}`;
const ADDRESS = `0x${'cd'.repeat(20)}`;
const HEAD = 0x1000;

describe('checkParams', () => {
  it.each([
    ['eth_blockNumber', []],
    ['eth_chainId', []],
    ['eth_getBlockByNumber', ['0x10', false]],
    ['eth_getBlockByNumber', ['latest', true]],
    ['eth_getTransactionByHash', [HASH]],
    ['eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x10' }]],
    [
      'eth_getLogs',
      [
        {
          fromBlock: '0x0',
          toBlock: `0x${(MAX_LOG_RANGE - 1).toString(16)}`,
          address: [ADDRESS],
          topics: [HASH, null, Array(16).fill(HASH)],
        },
      ],
    ],
    ['eth_getLogs', [{ blockHash: HASH, address: ADDRESS }]],
  ])('accepts %p %j and passes the same params on', (method, params) => {
    expect(checkParams(method, params, HEAD)).toEqual({ params });
  });

  it.each([
    ['eth_blockNumber', 'not a list'],
    ['eth_blockNumber', [1]],
    ['eth_getBlockByNumber', ['0x10']],
    ['eth_getBlockByNumber', ['0x010', false]],
    ['eth_getBlockByNumber', ['newest', false]],
    ['eth_getBlockByNumber', ['0x1001', false]],
    ['eth_getTransactionByHash', ['0x12']],
    ['eth_getLogs', []],
    ['eth_getLogs', [{ fromBlock: '0x0', toBlock: 'latest' }]],
    ['eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x11' }]],
    [
      'eth_getLogs',
      [
        {
          fromBlock: '0x0',
          toBlock: `0x${MAX_LOG_RANGE.toString(16)}`,
          address: ADDRESS,
        },
      ],
    ],
    ['eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x0', address: ADDRESS }]],
    ['eth_getLogs', [{ fromBlock: '0x2000', toBlock: '0x2000' }]],
    ['eth_getLogs', [{ blockHash: HASH, fromBlock: '0x0' }]],
    ['eth_getLogs', [{ blockHash: HASH, topics: [1] }]],
    [
      'eth_getLogs',
      [{ blockHash: HASH, topics: [null, null, null, null, null] }],
    ],
    ['eth_getLogs', [{ blockHash: HASH, topics: [Array(17).fill(HASH)] }]],
    ['eth_getLogs', [{ blockHash: HASH, address: Array(21).fill(ADDRESS) }]],
    ['eth_call', [{}, 'latest']],
    ['eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x11', address: [] }]],
    ['eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x10', topics: [[]] }]],
    ['eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x11', topics: [HASH] }]],
  ])('refuses %p %j', (method, params) => {
    expect(checkParams(method, params, HEAD)).toHaveProperty('error');
  });

  it('drops filter keys it did not check', () => {
    const checked = checkParams(
      'eth_getLogs',
      [{ fromBlock: '0x10', toBlock: '0x10', extra: 'x'.repeat(1000) }],
      HEAD,
    );

    expect(checked).toEqual({
      params: [{ fromBlock: '0x10', toBlock: '0x10' }],
    });
  });

  it('accepts any block while no head is known yet', () => {
    expect(
      checkParams('eth_getBlockByNumber', ['0x9999', false], null),
    ).toEqual({ params: ['0x9999', false] });
  });
});
