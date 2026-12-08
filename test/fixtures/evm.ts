// Runs initcode the way an eth_call without `to` does, for the opcodes the
// enricher's initcode uses, so a mistake in its bytes shows in the tests.
// Throws on any other opcode, a stack underflow or a bad jump.

const MASK = (1n << 256n) - 1n;
const STEPS = 1_000_000;

export function runInitcode(
  initcode: Buffer,
  codeAt: (address: string) => Buffer,
): Buffer {
  const stack: bigint[] = [];
  let memory = Buffer.alloc(0);
  const pop = () => {
    const value = stack.pop();
    if (value === undefined) {
      throw new Error('stack underflow');
    }
    return value;
  };
  const touch = (offset: number, size: number) => {
    if (size > 0 && offset + size > memory.length) {
      const grown = Buffer.alloc(Math.ceil((offset + size) / 32) * 32);
      memory.copy(grown);
      memory = grown;
    }
  };
  const copy = (source: Buffer, to: number, from: number, size: number) => {
    touch(to, size);
    for (let i = 0; i < size; i++) {
      memory[to + i] = from + i < source.length ? source[from + i] : 0;
    }
  };
  const address = (value: bigint) =>
    `0x${(value & ((1n << 160n) - 1n)).toString(16).padStart(40, '0')}`;
  const jump = (to: bigint) => {
    if (initcode[Number(to)] !== 0x5b) {
      throw new Error(`bad jump to ${to}`);
    }
    return Number(to);
  };

  let pc = 0;
  for (let step = 0; step < STEPS; step++) {
    const op = initcode[pc];
    pc += 1;
    if (op >= 0x60 && op <= 0x62) {
      const size = op - 0x5f;
      stack.push(
        BigInt(`0x${initcode.subarray(pc, pc + size).toString('hex')}`),
      );
      pc += size;
      continue;
    }
    if (op >= 0x80 && op <= 0x84) {
      const value = stack[stack.length - (op - 0x7f)];
      if (value === undefined) {
        throw new Error('stack underflow');
      }
      stack.push(value);
      continue;
    }
    switch (op) {
      case 0x01:
        stack.push((pop() + pop()) & MASK);
        break;
      case 0x02:
        stack.push((pop() * pop()) & MASK);
        break;
      case 0x03: {
        const a = pop();
        stack.push((a - pop()) & MASK);
        break;
      }
      case 0x04: {
        const a = pop();
        const b = pop();
        stack.push(b === 0n ? 0n : a / b);
        break;
      }
      case 0x14:
        stack.push(pop() === pop() ? 1n : 0n);
        break;
      case 0x15:
        stack.push(pop() === 0n ? 1n : 0n);
        break;
      case 0x1c: {
        const shift = pop();
        const value = pop();
        stack.push(shift >= 256n ? 0n : value >> shift);
        break;
      }
      case 0x38:
        stack.push(BigInt(initcode.length));
        break;
      case 0x39: {
        const to = Number(pop());
        const from = Number(pop());
        copy(initcode, to, from, Number(pop()));
        break;
      }
      case 0x3b:
        stack.push(BigInt(codeAt(address(pop())).length));
        break;
      case 0x3c: {
        const code = codeAt(address(pop()));
        const to = Number(pop());
        const from = Number(pop());
        copy(code, to, from, Number(pop()));
        break;
      }
      case 0x50:
        pop();
        break;
      case 0x51: {
        const offset = Number(pop());
        touch(offset, 32);
        stack.push(
          BigInt(`0x${memory.subarray(offset, offset + 32).toString('hex')}`),
        );
        break;
      }
      case 0x53: {
        const offset = Number(pop());
        touch(offset, 1);
        memory[offset] = Number(pop() & 0xffn);
        break;
      }
      case 0x56:
        pc = jump(pop());
        break;
      case 0x57: {
        const to = pop();
        if (pop() !== 0n) {
          pc = jump(to);
        }
        break;
      }
      case 0x5b:
        break;
      case 0x90: {
        const a = pop();
        const b = pop();
        stack.push(a, b);
        break;
      }
      case 0xf3: {
        const offset = Number(pop());
        const size = Number(pop());
        touch(offset, size);
        return Buffer.from(memory.subarray(offset, offset + size));
      }
      default:
        throw new Error(`opcode ${op} at ${pc - 1}`);
    }
  }
  throw new Error('too many steps');
}
