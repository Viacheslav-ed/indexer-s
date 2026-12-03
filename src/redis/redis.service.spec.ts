import { createClient } from 'redis';
import { RedisService } from './redis.service';

jest.mock('redis', () => ({ createClient: jest.fn() }));

type ReconnectStrategy = (retries: number, cause: Error) => number | Error;

interface ClientStub {
  isOpen: boolean;
  on: jest.Mock;
  connect: jest.Mock;
  quit: jest.Mock;
  disconnect: jest.Mock;
}

function stubClient(): ClientStub {
  const client: ClientStub = {
    isOpen: false,
    on: jest.fn(),
    connect: jest.fn(() => {
      client.isOpen = true;
      return Promise.resolve();
    }),
    // A server that never answers QUIT.
    quit: jest.fn(() => new Promise(() => undefined)),
    disconnect: jest.fn(() => {
      client.isOpen = false;
      return Promise.resolve();
    }),
  };
  return client;
}

function reconnectStrategy(): ReconnectStrategy {
  const options = jest.mocked(createClient).mock.lastCall?.[0] as {
    socket: { reconnectStrategy: ReconnectStrategy };
  };
  return options.socket.reconnectStrategy;
}

describe('RedisService', () => {
  let client: ClientStub;
  let service: RedisService;

  beforeEach(() => {
    jest.mocked(createClient).mockReset();
    client = stubClient();
    jest.mocked(createClient).mockReturnValue(client as never);
    service = new RedisService({ url: 'redis://127.0.0.1:16379/0' });
  });

  it('connects on module init and hands out the client', async () => {
    await service.onModuleInit();

    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(service.client).toBe(client);
  });

  it('gives up on a server that is down at start, and retries one lost later', async () => {
    const down = new Error('ECONNREFUSED');
    client.connect.mockImplementation(() => {
      const strategy = reconnectStrategy();
      const retry = strategy(0, down);
      return retry instanceof Error ? Promise.reject(retry) : Promise.resolve();
    });

    await expect(service.onModuleInit()).rejects.toBe(down);
    expect(() => service.client).toThrow(/closed/);

    client.connect.mockImplementation(() => Promise.resolve());
    await service.onModuleInit();
    expect(reconnectStrategy()(3, down)).toBe(150);
  });

  it('drops the client on module destroy without waiting for QUIT', async () => {
    await service.onModuleInit();

    await service.onModuleDestroy();

    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(client.quit).not.toHaveBeenCalled();
    expect(() => service.client).toThrow(/closed/);
  });

  it('does nothing on module destroy when the client never opened', async () => {
    await expect(service.onModuleDestroy()).resolves.toBeUndefined();
    expect(client.disconnect).not.toHaveBeenCalled();
  });
  it('opens a connection of its own for the caller', async () => {
    await service.onModuleInit();
    const own = stubClient();
    jest.mocked(createClient).mockReturnValue(own as never);

    await expect(service.openConnection()).resolves.toBe(own);
    expect(service.client).toBe(client);
    expect(reconnectStrategy()(2, new Error('x'))).toBe(100);
  });
});
