import { RedisService } from './redis.service';
import { SeenFilter } from './seen-filter';

describe('SeenFilter', () => {
  const sendCommand = jest.fn();
  const filter = new SeenFilter(
    { client: { sendCommand } } as unknown as RedisService,
    { chainId: 1 } as never,
  );

  beforeEach(() => sendCommand.mockReset());

  it('inserts the raw addresses into the chain filter and reports the new ones', async () => {
    const a = Buffer.alloc(20, 1);
    const b = Buffer.alloc(20, 2);
    sendCommand.mockResolvedValue([1, 0]);

    await expect(filter.add([a, b])).resolves.toEqual([true, false]);
    expect(sendCommand).toHaveBeenCalledWith([
      'BF.INSERT',
      '{1}:seen',
      'CAPACITY',
      '10000000',
      'ERROR',
      '0.01',
      'ITEMS',
      a,
      b,
    ]);
  });

  it('sends nothing for no addresses', async () => {
    await expect(filter.add([])).resolves.toEqual([]);
    expect(sendCommand).not.toHaveBeenCalled();
  });
});
