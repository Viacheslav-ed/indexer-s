import { StatsService } from './stats.service';

describe('StatsService', () => {
  it('adds each registered section under its name, read at snapshot time', () => {
    const stats = new StatsService({
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 3000,
      roles: ['api'],
    });
    let providers = 1;
    stats.register('rpc', () => ({ providers }));

    providers = 2;

    expect(stats.snapshot()).toMatchObject({
      roles: ['api'],
      rpc: { providers: 2 },
    });
  });
});
