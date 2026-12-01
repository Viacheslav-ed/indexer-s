import { registerAs } from '@nestjs/config';
import { isIP } from 'node:net';
import {
  InvalidEnvError,
  readBool,
  readHost,
  readInt,
  readString,
} from './env';

// The port of the local stand in compose.yaml.
const DEFAULT_REDIS_PORT = 16379;

// The value is left out of the error, since it may hold a password.
function checkRedisUrl(url: string): string {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    protocol = '';
  }

  if (protocol !== 'redis:' && protocol !== 'rediss:') {
    throw new InvalidEnvError('REDIS_URL', 'a redis:// or rediss:// URL');
  }

  return url;
}

function buildRedisUrl(): string {
  const url = readString('REDIS_URL', '');
  if (url) {
    return checkRedisUrl(url);
  }

  const host = readHost('REDIS_HOST', '127.0.0.1');
  const port = readInt('REDIS_PORT', DEFAULT_REDIS_PORT, {
    min: 1,
    max: 65535,
  });
  const db = readInt('REDIS_DB', 0, { min: 0 });
  const password = readString('REDIS_PASSWORD', '');
  const tls = readBool('REDIS_TLS', false);
  const authority = isIP(host) === 6 ? `[${host}]` : host;

  return `${tls ? 'rediss' : 'redis'}://${password ? `:${encodeURIComponent(password)}@` : ''}${authority}:${port}/${db}`;
}

export default registerAs('redis', () => ({
  url: buildRedisUrl(),
}));
