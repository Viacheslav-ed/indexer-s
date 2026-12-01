import { registerAs } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkInt, IntBounds, MAX_TIMER_MS, readInt } from './env';

const RPC_CONFIG_FILE = 'rpcconfig.json';

interface RpcConfigFile {
  mode?: 'single' | 'multi';
  urls?: string[];
  allowedMethods?: string[];
  timeoutMs?: unknown;
  healthcheckIntervalMs?: unknown;
  slowThresholdMs?: unknown;
  failureThreshold?: unknown;
  recoveryCooldownMs?: unknown;
}

type NumericKey =
  | 'timeoutMs'
  | 'healthcheckIntervalMs'
  | 'slowThresholdMs'
  | 'failureThreshold'
  | 'recoveryCooldownMs';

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

  try {
    return (JSON.parse(raw) as RpcConfigFile | null) ?? {};
  } catch {
    throw new Error(`${RPC_CONFIG_FILE} is not valid JSON`);
  }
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
  const fileConfig = loadRpcConfigFile();
  const urls = fileConfig.urls?.length
    ? fileConfig.urls
    : ['https://ethereum-rpc.publicnode.com'];
  const mode =
    fileConfig.mode?.trim().toLowerCase() ||
    (urls.length > 1 ? 'multi' : 'single');
  const allowedMethods = fileConfig.allowedMethods?.length
    ? fileConfig.allowedMethods
    : ['eth_blockNumber'];
  const timer = { min: 1, max: MAX_TIMER_MS };

  return {
    mode,
    urls,
    allowedMethods,
    timeoutMs: readSetting(
      fileConfig,
      'RPC_TIMEOUT_MS',
      'timeoutMs',
      5000,
      timer,
    ),
    healthcheckIntervalMs: readSetting(
      fileConfig,
      'RPC_HEALTHCHECK_INTERVAL_MS',
      'healthcheckIntervalMs',
      15000,
      timer,
    ),
    slowThresholdMs: readSetting(
      fileConfig,
      'RPC_SLOW_THRESHOLD_MS',
      'slowThresholdMs',
      1200,
      timer,
    ),
    failureThreshold: readSetting(
      fileConfig,
      'RPC_FAILURE_THRESHOLD',
      'failureThreshold',
      3,
      { min: 1 },
    ),
    recoveryCooldownMs: readSetting(
      fileConfig,
      'RPC_RECOVERY_COOLDOWN_MS',
      'recoveryCooldownMs',
      30000,
      { min: 0, max: MAX_TIMER_MS },
    ),
  };
});
