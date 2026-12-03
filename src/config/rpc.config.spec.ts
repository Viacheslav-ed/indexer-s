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
  'RPC_TIMEOUT_MS',
  'RPC_HEALTHCHECK_INTERVAL_MS',
  'RPC_SLOW_THRESHOLD_MS',
  'RPC_FAILURE_THRESHOLD',
  'RPC_RECOVERY_COOLDOWN_MS',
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
});
