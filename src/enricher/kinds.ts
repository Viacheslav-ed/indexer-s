import { RpcRequestError } from '../rpc/rpc.errors';
import { batchWithRetries } from '../rpc/retry';
import { type RpcService } from '../rpc/rpc.service';
import { ADDRESS_KINDS, type AddressKind } from '../writer/write-records';
import { AbiError } from './abi';
import { blockTag } from './multicall';

// Run by an eth_call without `to`, it returns a byte for each 20-byte address
// appended to it: 0 for no code, 1 for code starting 0xef0100, 2 for other
// code. Contracts cannot start with 0xef (EIP-3541), so 0xef0100 is an
// EIP-7702 delegation. Its assembly, stack top last:
//   PUSH2 80 CODESIZE SUB PUSH1 20 SWAP1 DIV PUSH1 0          n i
//   loop: DUP2 DUP2 EQ PUSH2 end JUMPI
//   PUSH1 20 DUP2 PUSH1 20 MUL PUSH2 80 ADD DUP4 PUSH1 12 ADD CODECOPY
//   DUP2 MLOAD                                                n i addr
//   PUSH1 3 PUSH1 0 DUP5 PUSH1 32 ADD DUP4 EXTCODECOPY
//   EXTCODESIZE ISZERO ISZERO                                 n i nz
//   DUP3 PUSH1 32 ADD MLOAD PUSH1 232 SHR PUSH3 0xef0100 EQ   n i nz eq
//   PUSH1 2 SUB MUL DUP2 MSTORE8 PUSH1 1 ADD PUSH2 loop JUMP
//   end: POP PUSH1 0 RETURN
export const KINDS_INITCODE =
  '61005038036014900460005b81811461004b576014816014026100500183600c013981516003600084602001833c3b1515826020015160e81c62ef01001460020302815360010161000b565b506000f3';

// Nodes refuse initcode over 49152 bytes (EIP-3860), 2453 addresses. On
// 2026-12-07 publicnode, Pocket and stakely answered 2400 in under 0.5 s.
// A refused call is not sent to another provider and leaves its addresses
// without a kind, so a call stays far below the gas and time caps of nodes.
export const ADDRESSES_PER_KIND_CALL = 500;

const KINDS = [
  ADDRESS_KINDS.eoa,
  ADDRESS_KINDS.delegated,
  ADDRESS_KINDS.contract,
] as const;

export interface KindJob {
  block: number;
  addresses: string[];
}

export function encodeKindsCall(addresses: string[]): string {
  return `0x${KINDS_INITCODE}${addresses.map((a) => a.slice(2)).join('')}`;
}

export function decodeKinds(hex: unknown, expected: number): AddressKind[] {
  if (typeof hex !== 'string' || hex.length !== 2 + 2 * expected) {
    throw new AbiError(`not ${expected} address kinds`);
  }
  const bytes = Buffer.from(hex.slice(2), 'hex');
  if (bytes.length !== expected) {
    throw new AbiError(`not ${expected} address kinds`);
  }
  return [...bytes].map((byte) => {
    const kind = KINDS[byte];
    if (kind === undefined) {
      throw new AbiError(`no address kind ${byte}`);
    }
    return kind;
  });
}

// Reads the kind of every job's addresses at the job's block, at most
// ADDRESSES_PER_KIND_CALL an eth_call and an eth_call a pool batch, the
// batches at once. An address of a call that a node refused has the kind
// null. A call no provider served is sent again after the waits of
// batchWithRetries, then throws, as does an answer the initcode cannot have
// given.
export async function readKinds(
  rpc: RpcService,
  jobs: KindJob[],
  signal: AbortSignal,
): Promise<(AddressKind | null)[][]> {
  const parts = jobs.flatMap((job, index) => {
    const out: { job: number; addresses: string[] }[] = [];
    for (let i = 0; i < job.addresses.length; i += ADDRESSES_PER_KIND_CALL) {
      out.push({
        job: index,
        addresses: job.addresses.slice(i, i + ADDRESSES_PER_KIND_CALL),
      });
    }
    return out;
  });
  const answers = await Promise.all(
    parts.map((part) =>
      batchWithRetries(
        rpc,
        [
          {
            method: 'eth_call',
            params: [
              { data: encodeKindsCall(part.addresses) },
              blockTag(jobs[part.job].block),
            ],
          },
        ],
        signal,
      ),
    ),
  );
  const kinds = jobs.map((): (AddressKind | null)[] => []);
  parts.forEach((part, i) => {
    const [answer] = answers[i];
    if (!answer.ok) {
      if (!(answer.error instanceof RpcRequestError)) {
        throw answer.error;
      }
      kinds[part.job].push(...part.addresses.map(() => null));
      return;
    }
    kinds[part.job].push(...decodeKinds(answer.result, part.addresses.length));
  });
  return kinds;
}
