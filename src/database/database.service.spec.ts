import { Pool } from 'pg';
import { DatabaseService } from './database.service';
import { MIGRATIONS } from './migrations';

jest.mock('pg', () => ({ Pool: jest.fn() }));

interface ClientStub {
  queries: string[];
  query: jest.Mock;
  release: jest.Mock;
}

function stubClient(
  applied: string[] = [],
  fail?: (sql: string) => Error | undefined,
): ClientStub {
  const client: ClientStub = {
    queries: [],
    query: jest.fn((sql: string) => {
      client.queries.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
      const error = fail?.(sql);
      if (error) {
        return Promise.reject(error);
      }
      return Promise.resolve(
        sql.startsWith('select name from schema_migrations')
          ? { rows: applied.map((name) => ({ name })) }
          : { rows: [], rowCount: 0 },
      );
    }),
    release: jest.fn(),
  };
  return client;
}

function usePool(client: ClientStub) {
  const pool = {
    on: jest.fn(),
    connect: jest.fn(() => Promise.resolve(client)),
    end: jest.fn(() => Promise.resolve()),
  };
  jest.mocked(Pool).mockImplementation(() => pool as never);
  return pool;
}

const URL = 'postgres://indexer:secret@127.0.0.1:15432/indexer';

describe('DatabaseService', () => {
  it('refuses to start without DATABASE_URL', async () => {
    await expect(
      new DatabaseService({ url: '' }).onModuleInit(),
    ).rejects.toThrow(/DATABASE_URL/);
  });

  it('applies each missing migration in its own transaction under the lock', async () => {
    const client = stubClient();
    usePool(client);

    await new DatabaseService({ url: URL }).onModuleInit();

    expect(client.queries).toEqual([
      'select pg_advisory_lock($1)',
      'create table if',
      'select name from',
      ...MIGRATIONS.flatMap((): unknown[] => [
        'begin',
        expect.stringMatching(/^create table/),
        'insert into schema_migrations',
        'commit',
      ]),
      'select pg_advisory_unlock($1)',
    ]);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it('skips the migrations already applied', async () => {
    const client = stubClient(MIGRATIONS.map((migration) => migration.name));
    usePool(client);

    await new DatabaseService({ url: URL }).onModuleInit();

    expect(client.queries).not.toContain('begin');
  });

  it('rolls a failed migration back, unlocks and stops the start', async () => {
    const client = stubClient([], (sql) =>
      sql.trim().startsWith('create table chains')
        ? new Error('syntax error')
        : undefined,
    );
    usePool(client);

    await expect(
      new DatabaseService({ url: URL }).onModuleInit(),
    ).rejects.toThrow('syntax error');
    expect(client.queries.slice(-2)).toEqual([
      'rollback',
      'select pg_advisory_unlock($1)',
    ]);
  });

  it('closes a session that failed to unlock instead of pooling it', async () => {
    const lost = new Error('connection lost');
    const client = stubClient(
      MIGRATIONS.map((migration) => migration.name),
      (sql) => (sql.includes('pg_advisory_unlock') ? lost : undefined),
    );
    usePool(client);

    await new DatabaseService({ url: URL }).onModuleInit();

    expect(client.release).toHaveBeenCalledWith(lost);
  });

  it('commits a transaction, or rolls it back and closes a broken connection', async () => {
    const client = stubClient(MIGRATIONS.map((migration) => migration.name));
    const pool = usePool(client);
    const service = new DatabaseService({ url: URL });
    await service.onModuleInit();
    client.queries.length = 0;

    await expect(service.transaction(() => Promise.resolve(5))).resolves.toBe(
      5,
    );
    expect(client.queries).toEqual(['begin', 'commit']);

    const rollbackLost = new Error('gone');
    client.query.mockImplementation((sql: string) =>
      sql === 'rollback' ? Promise.reject(rollbackLost) : Promise.resolve({}),
    );
    await expect(
      service.transaction(() => Promise.reject(new Error('bad row'))),
    ).rejects.toThrow('bad row');
    expect(client.release).toHaveBeenLastCalledWith(rollbackLost);

    await service.onModuleDestroy();
    expect(pool.end).toHaveBeenCalledTimes(1);
    await expect(service.transaction(() => Promise.resolve(1))).rejects.toThrow(
      /closed/,
    );
  });
});
