import { isIP } from 'node:net';

export class InvalidEnvError extends Error {
  constructor(name: string, expected: string) {
    super(`Invalid value of ${name}: expected ${expected}`);
    this.name = 'InvalidEnvError';
  }
}

export interface IntBounds {
  min?: number;
  max?: number;
}

// Node turns a larger timer delay into 1 ms instead of failing.
export const MAX_TIMER_MS = 2_147_483_647;

// An empty value counts as unset: a template line such as `PORT=` must not
// become 0.
function rawValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function readString(name: string, fallback: string): string {
  return rawValue(name) ?? fallback;
}

const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})*$/;
// A name whose last label is all digits is a malformed IPv4 address.
const NUMERIC_LAST_LABEL = /(^|\.)\d+$/;

export function readHost(name: string, fallback: string): string {
  const host = readString(name, fallback);
  const isName = HOST_NAME.test(host) && !NUMERIC_LAST_LABEL.test(host);
  if (isIP(host) === 0 && !isName) {
    throw new InvalidEnvError(name, 'an IP address or a host name');
  }

  return host;
}

export function checkInt(
  name: string,
  value: unknown,
  {
    min = Number.MIN_SAFE_INTEGER,
    max = Number.MAX_SAFE_INTEGER,
  }: IntBounds = {},
): number {
  if (
    !Number.isInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  ) {
    throw new InvalidEnvError(name, `an integer from ${min} to ${max}`);
  }

  return value as number;
}

export function readInt(
  name: string,
  fallback: number,
  bounds: IntBounds = {},
): number {
  const value = rawValue(name);
  if (value === undefined) {
    return fallback;
  }

  return checkInt(name, /^-?\d+$/.test(value) ? Number(value) : NaN, bounds);
}

export function readBool(name: string, fallback: boolean): boolean {
  const value = rawValue(name)?.toLowerCase();
  if (value === undefined) {
    return fallback;
  }

  if (value !== 'true' && value !== 'false') {
    throw new InvalidEnvError(name, 'true or false');
  }

  return value === 'true';
}
