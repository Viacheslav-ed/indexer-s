import { createClient } from 'redis';
import { RedisService } from './redis.service';

jest.mock('redis', () => ({ createClient: jest.fn() }));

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

describe('RedisService shutdown', () => {
  let client: ClientStub;
  let service: RedisService;

  beforeEach(async () => {
    client = stubClient();
    jest.mocked(createClient).mockReturnValue(client as never);
    service = new RedisService({ url: 'redis://127.0.0.1:16379/0' });
    await service.connect();
  });

  it('drops an open client on module destroy without waiting for QUIT', async () => {
    await service.onModuleDestroy();

    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(client.quit).not.toHaveBeenCalled();
    await expect(service.disconnect()).resolves.toEqual({
      status: 'already_disconnected',
      connected: false,
    });
  });

  it('forgets a client that has already closed', async () => {
    client.isOpen = false;

    await service.onModuleDestroy();

    expect(client.disconnect).not.toHaveBeenCalled();
    await expect(service.disconnect()).resolves.toEqual({
      status: 'already_disconnected',
      connected: false,
    });
  });

  it('does nothing on module destroy when no client was opened', async () => {
    const idle = new RedisService({ url: 'redis://127.0.0.1:16379/0' });

    await expect(idle.onModuleDestroy()).resolves.toBeUndefined();
  });
});
