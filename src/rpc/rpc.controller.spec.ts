import {
  BadRequestException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RpcController } from './rpc.controller';
import { RpcRequestError, RpcUnavailableError } from './rpc.errors';
import { RpcService } from './rpc.service';

describe('RpcController', () => {
  const call = jest.fn();
  const freshHead = jest.fn();
  const controller = new RpcController({
    getAllowedMethods: () => ['eth_blockNumber', 'eth_getLogs'],
    knownHead: () => 0x100,
    freshHead,
    call,
  } as unknown as RpcService);

  beforeEach(() => {
    call.mockReset();
    freshHead.mockReset().mockResolvedValue(0x100);
  });

  it('asks for a fresh head before it refuses a block past the cached one', async () => {
    freshHead.mockResolvedValue(0x101);
    call.mockResolvedValue(null);

    await controller.call({
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x101', toBlock: '0x101' }],
    });

    expect(freshHead).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('eth_getLogs', [
      { fromBlock: '0x101', toBlock: '0x101' },
    ]);
  });

  async function refusal(body: unknown) {
    const error = await controller
      .call(body as { method?: unknown })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    return error as HttpException;
  }

  it('proxies an allowed method with valid params', async () => {
    call.mockResolvedValue('0x10');

    await expect(
      controller.call({ method: 'eth_blockNumber' }),
    ).resolves.toEqual({ method: 'eth_blockNumber', result: '0x10' });
    expect(call).toHaveBeenCalledWith('eth_blockNumber', []);
  });

  it('sends the rebuilt filter, not the caller object', async () => {
    call.mockResolvedValue([]);

    await controller.call({
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x10', toBlock: '0x10', junk: 'x' }],
    });

    expect(call).toHaveBeenCalledWith('eth_getLogs', [
      { fromBlock: '0x10', toBlock: '0x10' },
    ]);
  });

  it.each([{}, { method: 'eth_sendRawTransaction' }, { method: 42 }])(
    'refuses %p and lists the allowed methods',
    async (body) => {
      const error = await refusal(body);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.getResponse()).toMatchObject({
        allowedMethods: ['eth_blockNumber', 'eth_getLogs'],
      });
      expect(call).not.toHaveBeenCalled();
    },
  );

  it.each([
    { method: 'eth_blockNumber', params: 'x' },
    { method: 'eth_blockNumber', params: [1] },
    {
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x0', toBlock: 'latest' }],
    },
    {
      method: 'eth_getLogs',
      params: [{ fromBlock: '0x200', toBlock: '0x200' }],
    },
  ])('refuses bad params of %p before any provider is asked', async (body) => {
    expect(await refusal(body)).toBeInstanceOf(BadRequestException);
    expect(call).not.toHaveBeenCalled();
  });

  it('answers a request error with 400, its code and short text data', async () => {
    call.mockRejectedValue(new RpcRequestError(-32602, 'invalid params', 'x'));

    const error = await refusal({ method: 'eth_blockNumber' });

    expect(error).toBeInstanceOf(BadRequestException);
    expect(error.getResponse()).toEqual({
      message: 'invalid params',
      code: -32602,
      data: 'x',
    });
  });

  it('drops error data that is not text', async () => {
    call.mockRejectedValue(
      new RpcRequestError(-32602, 'invalid params', {
        big: 'x'.repeat(10_000),
      }),
    );

    const error = await refusal({ method: 'eth_blockNumber' });

    expect(error.getResponse()).toEqual({
      message: 'invalid params',
      code: -32602,
      data: undefined,
    });
  });

  it('answers an unavailable pool with 503 and the attempts', async () => {
    call.mockRejectedValue(
      new RpcUnavailableError('failed', ['0:a: timeout: timed out']),
    );

    const error = await refusal({ method: 'eth_blockNumber' });

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.getResponse()).toEqual({
      message: 'failed',
      attempts: ['0:a: timeout: timed out'],
    });
  });
});
