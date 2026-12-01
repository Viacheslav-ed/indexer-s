import redisConfig from './redis.config';

const VARIABLES = [
  'REDIS_URL',
  'REDIS_HOST',
  'REDIS_PORT',
  'REDIS_DB',
  'REDIS_PASSWORD',
  'REDIS_TLS',
];

describe('redis config', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of VARIABLES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of VARIABLES) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
  });

  it('defaults to the port of the local stand', () => {
    expect(redisConfig().url).toBe('redis://127.0.0.1:16379/0');
  });

  it('refuses a REDIS_URL that is not a redis URL, without echoing it', () => {
    process.env.REDIS_URL = 'redis//user:secret@host:6379';

    expect(() => redisConfig()).toThrow(/Invalid value of REDIS_URL/);
    expect(() => redisConfig()).not.toThrow(/secret/);
  });

  it('accepts a rediss URL', () => {
    process.env.REDIS_URL = 'rediss://cache.internal:6380/1';

    expect(redisConfig().url).toBe('rediss://cache.internal:6380/1');
  });

  it('brackets an IPv6 REDIS_HOST', () => {
    process.env.REDIS_HOST = '::1';

    expect(redisConfig().url).toBe('redis://[::1]:16379/0');
  });

  it.each(['bad host', 'redis://cache.internal', 'cache/1', 'user@cache'])(
    'refuses REDIS_HOST %p and names the variable',
    (host) => {
      process.env.REDIS_HOST = host;

      expect(() => redisConfig()).toThrow(/Invalid value of REDIS_HOST/);
    },
  );
});
