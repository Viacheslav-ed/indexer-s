import { readFileSync } from 'node:fs';
import { MAX_TIMER_MS } from './env';
import rpcConfig from './rpc.config';

jest.mock('node:fs', () => ({ readFileSync: jest.fn() }));

function useFile(content: string | NodeJS.ErrnoException) {
  jest.mocked(readFileSync).mockImplementation(() => {
    if (typeof content === 'string') {
      return content;
    }
    throw content;
  });
}

function missingFile(): NodeJS.ErrnoException {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

const VARIABLES = [
  'RPC_CHAIN_ID',
  'RPC_TIMEOUT_MS',
  'RPC_HEALTHCHECK_INTERVAL_MS',
  'RPC_FAILURE_THRESHOLD',
  'RPC_RECOVERY_COOLDOWN_MS',
  'RPC_MAX_ATTEMPTS',
  'RPC_MAX_BATCH_SIZE',
  'RPC_MAX_CONCURRENCY',
];

describe('rpc config', () => {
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

  it('takes the defaults when rpcconfig.json is missing', () => {
    useFile(missingFile());

    expect(rpcConfig()).toMatchObject({ timeoutMs: 5000, failureThreshold: 3 });
  });

  it('lets the env value win over the file value', () => {
    useFile(JSON.stringify({ timeoutMs: 2000 }));
    process.env.RPC_TIMEOUT_MS = '700';

    expect(rpcConfig().timeoutMs).toBe(700);
  });

  it.each([0, -1, '5s', 1.5, MAX_TIMER_MS + 1])(
    'stops on a file timeout of %p and names the key',
    (timeoutMs) => {
      useFile(JSON.stringify({ timeoutMs }));

      expect(() => rpcConfig()).toThrow(
        /Invalid value of rpcconfig.json timeoutMs/,
      );
    },
  );

  it('stops on an env timer past what Node can schedule', () => {
    useFile(missingFile());
    process.env.RPC_TIMEOUT_MS = String(MAX_TIMER_MS + 1);

    expect(() => rpcConfig()).toThrow(/Invalid value of RPC_TIMEOUT_MS/);
  });

  it('stops on a file that is not valid JSON', () => {
    useFile('{ "timeoutMs": ');

    expect(() => rpcConfig()).toThrow(/rpcconfig.json is not valid JSON/);
  });

  it.each([
    ['urls', 'https://one'],
    ['urls', []],
    ['allowedMethods', ['eth_blockNumber', 1]],
  ])('stops when %p is %p and names the key', (key, value) => {
    useFile(JSON.stringify({ [key]: value }));

    expect(() => rpcConfig()).toThrow(
      new RegExp(`Invalid value of rpcconfig.json ${key}`),
    );
  });

  it('reads the pool limits with their defaults', () => {
    useFile(missingFile());

    expect(rpcConfig()).toMatchObject({
      chainId: 1,
      maxAttempts: 3,
      maxBatchSize: 100,
      maxConcurrency: 16,
    });
  });

  it('stops on a key the file no longer knows', () => {
    useFile(JSON.stringify({ mode: 'single' }));

    expect(() => rpcConfig()).toThrow(/unknown keys: mode/);
  });

  it('stops on a URL with user:password@ without echoing it', () => {
    useFile(
      JSON.stringify({
        urls: ['https://a.example', 'https://u:secret@b.example'],
      }),
    );

    expect(() => rpcConfig()).toThrow(
      /Invalid value of rpcconfig.json urls #1/,
    );
    expect(() => rpcConfig()).not.toThrow(/secret/);
  });

  it('reads an optional WebSocket URL', () => {
    useFile(missingFile());
    expect(rpcConfig().wsUrl).toBeNull();

    useFile(JSON.stringify({ wsUrl: 'wss://a.example/key' }));
    expect(rpcConfig().wsUrl).toBe('wss://a.example/key');
  });

  it.each(['https://a.example', 'not a url', 7, 'wss://u:secret@a.example'])(
    'stops on a WebSocket URL of %p without echoing it',
    (wsUrl) => {
      useFile(JSON.stringify({ wsUrl }));

      expect(() => rpcConfig()).toThrow(
        /Invalid value of rpcconfig.json wsUrl/,
      );
      expect(() => rpcConfig()).not.toThrow(/secret/);
    },
  );

  it('stops on an allowed method that has no params check', () => {
    useFile(
      JSON.stringify({ allowedMethods: ['eth_blockNumber', 'eth_call'] }),
    );

    expect(() => rpcConfig()).toThrow(
      /Invalid value of rpcconfig.json allowedMethods/,
    );
  });
});
