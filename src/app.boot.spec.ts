import { Test } from '@nestjs/testing';

type AppModuleFile = typeof import('./app.module');

describe('AppModule boot', () => {
  const previousRole = process.env.ROLE;

  afterEach(() => {
    if (previousRole === undefined) {
      delete process.env.ROLE;
    } else {
      process.env.ROLE = previousRole;
    }
  });

  it('stops on an invalid ROLE and names it', async () => {
    process.env.ROLE = 'indexer';

    const boot = async () => {
      let file: AppModuleFile | undefined;
      jest.isolateModules(() => {
        file = jest.requireActual<AppModuleFile>('./app.module');
      });
      await Test.createTestingModule({ imports: [file!.AppModule] }).compile();
    };

    await expect(boot()).rejects.toThrow(/Invalid value of ROLE/);
  });
});
