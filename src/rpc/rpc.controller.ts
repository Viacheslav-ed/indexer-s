import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { checkParams } from './rpc-params';
import { RpcRequestError, RpcUnavailableError } from './rpc.errors';
import { RpcService } from './rpc.service';

interface CallBody {
  method?: unknown;
  params?: unknown;
}

@Controller('rpc')
export class RpcController {
  constructor(private readonly rpcService: RpcService) {}

  @Get('providers')
  providers() {
    return this.rpcService.snapshot();
  }

  @Get('allowed-methods')
  allowedMethods() {
    return {
      methods: this.rpcService.getAllowedMethods(),
    };
  }

  @Post('call')
  async call(@Body() body: CallBody) {
    const allowed = this.rpcService.getAllowedMethods();
    const { method, params = [] } = body ?? {};

    if (typeof method !== 'string' || !allowed.includes(method)) {
      throw new BadRequestException({
        message: 'method must be one of the allowed methods',
        allowedMethods: allowed,
      });
    }
    let checked = checkParams(method, params, this.rpcService.knownHead());
    // The cached head trails the chain by up to one healthcheck interval.
    if ('pastHead' in checked) {
      checked = checkParams(method, params, await this.rpcService.freshHead());
    }
    if ('error' in checked) {
      throw new BadRequestException(`${method} ${checked.error}`);
    }

    try {
      return {
        method,
        result: await this.rpcService.call(method, checked.params),
      };
    } catch (error) {
      if (error instanceof RpcRequestError) {
        throw new BadRequestException({
          message: error.message,
          code: error.code,
          data: error.data,
        });
      }
      if (error instanceof RpcUnavailableError) {
        throw new ServiceUnavailableException({
          message: error.message,
          attempts: error.attempts,
        });
      }
      throw error;
    }
  }
}
