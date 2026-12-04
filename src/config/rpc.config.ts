import { registerAs } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkInt,
  IntBounds,
  InvalidEnvError,
  MAX_TIMER_MS,
  readInt,
} from './env';
import { PARAM_CHECKS } from '../rpc/rpc-params';

const RPC_CONFIG_FILE = 'rpcconfig.json';

interface RpcConfigFile {
  urls?: unknown;
  wsUrl?: unknown;
  allowedMethods?: unknown;
  chainId?: unknown;
  timeoutMs?: unknown;
  healthcheckIntervalMs?: unknown;
  failureThreshold?: unknown;
  recoveryCooldownMs?: unknown;
  maxAttempts?: unknown;
  maxBatchSize?: unknown;
  maxConcurrency?: unknown;
}

const KNOWN_KEYS = new Set([
  'urls',
  'wsUrl',
  'allowedMethods',
  'chainId',
  'timeoutMs',
  'healthcheckIntervalMs',
  'failureThreshold',
  'recoveryCooldownMs',
  'maxAttempts',
  'maxBatchSize',
  'maxConcurrency',
]);

type NumericKey =
  | 'chainId'
  | 'timeoutMs'
  | 'healthcheckIntervalMs'
  | 'failureThreshold'
  | 'recoveryCooldownMs'
  | 'maxAttempts'
  | 'maxBatchSize'
  | 'maxConcurrency';

function loadRpcConfigFile(): RpcConfigFile {
  let raw: string;
  try {
    raw = readFileSync(join(process.cwd(), RPC_CONFIG_FILE), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }

  let file: RpcConfigFile;
  try {
    file = (JSON.parse(raw) as RpcConfigFile | null) ?? {};
  } catch {
    throw new Error(`${RPC_CONFIG_FILE} is not valid JSON`);
  }

  // A key this file no longer knows, such as an old `mode`, would otherwise
  // be ignored without a word.
  const unknown = Object.keys(file).filter((key) => !KNOWN_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `${RPC_CONFIG_FILE} has unknown keys: ${unknown.join(', ')}`,
    );
  }
  return file;
}

// fetch refuses a URL with user info, and its error quotes the URL whole.
function checkUrls(urls: string[]): string[] {
  urls.forEach((url, index) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (parsed.username || parsed.password) {
      throw new InvalidEnvError(
        `${RPC_CONFIG_FILE} urls #${index}`,
        'a URL without user:password@ (put the key in the path)',
      );
    }
  });
  return urls;
}

function readWsUrl(file: RpcConfigFile): string | null {
  const value = file.wsUrl;
  if (value === undefined) {
    return null;
  }
  const name = `${RPC_CONFIG_FILE} wsUrl`;
  let parsed: URL;
  try {
    parsed = new URL(typeof value === 'string' ? value : '');
  } catch {
    throw new InvalidEnvError(name, 'a ws:// or wss:// URL');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new InvalidEnvError(name, 'a ws:// or wss:// URL');
  }
  if (parsed.username || parsed.password) {
    throw new InvalidEnvError(
      name,
      'a URL without user:password@ (put the key in the path)',
    );
  }
  return parsed.href;
}

function checkAllowedMethods(methods: string[]): string[] {
  const unchecked = methods.filter((method) => !(method in PARAM_CHECKS));
  if (unchecked.length > 0) {
    throw new InvalidEnvError(
      `${RPC_CONFIG_FILE} allowedMethods`,
      `methods with a params check only (${Object.keys(PARAM_CHECKS).join(', ')}); not ${unchecked.join(', ')}`,
    );
  }
  return methods;
}

function readStringList(
  file: RpcConfigFile,
  key: 'urls' | 'allowedMethods',
  fallback: string[],
): string[] {
  const value = file[key];
  if (value === undefined) {
    return fallback;
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item) => typeof item === 'string')
  ) {
    throw new InvalidEnvError(
      `${RPC_CONFIG_FILE} ${key}`,
      'a non-empty list of strings',
    );
  }

  return value;
}

// The env variable wins; the file value and the default must pass the same bounds.
function readSetting(
  file: RpcConfigFile,
  env: string,
  key: NumericKey,
  fallback: number,
  bounds: IntBounds,
): number {
  const fileValue =
    file[key] === undefined
      ? fallback
      : checkInt(`${RPC_CONFIG_FILE} ${key}`, file[key], bounds);

  return readInt(env, fileValue, bounds);
}

export default registerAs('rpc', () => {
  const file = loadRpcConfigFile();
  const timer = { min: 1, max: MAX_TIMER_MS };

  return {
    urls: checkUrls(
      readStringList(file, 'urls', ['https://ethereum-rpc.publicnode.com']),
    ),
    // Optional: new heads arrive at once over it; polling covers its gaps.
    wsUrl: readWsUrl(file),
    allowedMethods: checkAllowedMethods(
      readStringList(file, 'allowedMethods', ['eth_blockNumber']),
    ),
    chainId: readSetting(file, 'RPC_CHAIN_ID', 'chainId', 1, { min: 1 }),
    timeoutMs: readSetting(file, 'RPC_TIMEOUT_MS', 'timeoutMs', 5000, timer),
    healthcheckIntervalMs: readSetting(
      file,
      'RPC_HEALTHCHECK_INTERVAL_MS',
      'healthcheckIntervalMs',
      15000,
      timer,
    ),
    failureThreshold: readSetting(
      file,
      'RPC_FAILURE_THRESHOLD',
      'failureThreshold',
      3,
      { min: 1 },
    ),
    recoveryCooldownMs: readSetting(
      file,
      'RPC_RECOVERY_COOLDOWN_MS',
      'recoveryCooldownMs',
      30000,
      { min: 0, max: MAX_TIMER_MS },
    ),
    maxAttempts: readSetting(file, 'RPC_MAX_ATTEMPTS', 'maxAttempts', 3, {
      min: 1,
      max: 10,
    }),
    maxBatchSize: readSetting(file, 'RPC_MAX_BATCH_SIZE', 'maxBatchSize', 100, {
      min: 1,
      max: 1000,
    }),
    maxConcurrency: readSetting(
      file,
      'RPC_MAX_CONCURRENCY',
      'maxConcurrency',
      16,
      { min: 1, max: 256 },
    ),
  };
});
