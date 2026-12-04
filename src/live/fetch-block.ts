import { type RpcResult, type RpcService } from '../rpc/rpc.service';
import {
  type Block,
  ChainDataError,
  parseBlock,
  parseReceipts,
  type Receipt,
  receiptsMatch,
} from './chain-data';

export interface FetchedBlock {
  block: Block;
  receipts: Receipt[];
}

function unwrap(result: RpcResult<unknown>): unknown {
  if (!result.ok) {
    throw result.error;
  }
  return result.result;
}

async function receiptsByHash(rpc: RpcService, block: Block) {
  const [result] = await rpc.batch([
    { method: 'eth_getBlockReceipts', params: [block.hash], required: true },
  ]);
  const receipts = parseReceipts(unwrap(result));
  if (!receiptsMatch(block, receipts)) {
    throw new ChainDataError(
      `the receipts of block ${block.number} ${block.hash} do not match it`,
    );
  }
  return receipts;
}

// One batch for the block and its receipts. The pool may answer the two from
// providers on different forks; the receipts are then fetched again by the
// block's hash.
export async function fetchByNumber(
  rpc: RpcService,
  number: number,
): Promise<FetchedBlock> {
  const tag = `0x${number.toString(16)}`;
  const [block, receipts] = await rpc.batch([
    { method: 'eth_getBlockByNumber', params: [tag, true], required: true },
    { method: 'eth_getBlockReceipts', params: [tag], required: true },
  ]);
  const parsed = parseBlock(unwrap(block));
  if (parsed.number !== number) {
    throw new ChainDataError(
      `asked for block ${number}, got block ${parsed.number}`,
    );
  }
  const first = parseReceipts(unwrap(receipts));
  return {
    block: parsed,
    receipts: receiptsMatch(parsed, first)
      ? first
      : await receiptsByHash(rpc, parsed),
  };
}

export async function fetchByHash(
  rpc: RpcService,
  hash: string,
): Promise<FetchedBlock> {
  const [block, receipts] = await rpc.batch([
    { method: 'eth_getBlockByHash', params: [hash, true], required: true },
    { method: 'eth_getBlockReceipts', params: [hash], required: true },
  ]);
  const parsed = parseBlock(unwrap(block));
  if (parsed.hash !== hash) {
    throw new ChainDataError(`asked for block ${hash}, got ${parsed.hash}`);
  }
  const fetched = parseReceipts(unwrap(receipts));
  if (!receiptsMatch(parsed, fetched)) {
    throw new ChainDataError(`the receipts of block ${hash} do not match it`);
  }
  return { block: parsed, receipts: fetched };
}
