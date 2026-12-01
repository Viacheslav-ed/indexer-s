import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
type AppModuleFile = typeof import('./app.module');
type RpcServiceFile = typeof import('./rpc/rpc.service');

describe('AppModule', () => {
  const previousRole = process.env.ROLE;
  let app: INestApplication<App>;

  beforeAll(async () => {
    // Set before the module loads, so a ROLE in a local .env cannot change the test.
    process.env.ROLE = 'api';
    let file: AppModuleFile | undefined;
    let rpc: RpcServiceFile | undefined;
    jest.isolateModules(() => {
      file = jest.requireActual<AppModuleFile>('./app.module');
      rpc = jest.requireActual<RpcServiceFile>('./rpc/rpc.service');
    });

    const moduleRef = await Test.createTestingModule({
      imports: [file!.AppModule],
    })
      .overrideProvider(rpc!.RpcService)
      .useValue({ getAllowedMethods: () => ['eth_blockNumber'] })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (previousRole === undefined) {
      delete process.env.ROLE;
    } else {
      process.env.ROLE = previousRole;
    }
  });

  it('serves the stats of the process', async () => {
    const response = await request(app.getHttpServer())
      .get('/stats')
      .expect(200);

    const body = response.body as {
      roles: string[];
      uptimeSeconds: number;
      memory: { rssBytes: number };
    };
    expect(body.roles).toEqual(['api']);
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(body.memory.rssBytes).toBeGreaterThan(0);
  });

  it('serves Prometheus metrics with the indexer prefix', async () => {
    const response = await request(app.getHttpServer())
      .get('/metrics')
      .expect(200)
      .expect('Content-Type', /^text\/plain/);

    expect(response.text).toContain('indexer_process_cpu_user_seconds_total');
  });

  it('mounts the controllers of the api role', async () => {
    await request(app.getHttpServer())
      .get('/rpc/allowed-methods')
      .expect(200, { methods: ['eth_blockNumber'] });
  });
});
