import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { Pool, type PoolClient } from 'pg';
import databaseConfig from '../config/database.config';
import { MIGRATIONS } from './migrations';

const CONNECT_TIMEOUT_MS = 10_000;
// A stalled server or a held lock fails the statement instead of hanging the
// writer and its shutdown; the writer retries the batch. The migration lock
// waits under the same bound.
const STATEMENT_TIMEOUT_MS = 30_000;
const QUERY_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + 5_000;
// Any fixed number: processes that migrate at the same time take turns on it.
const MIGRATION_LOCK = 7_340_021;

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private pool: Pool | null = null;

  constructor(
    @Inject(databaseConfig.KEY)
    private readonly config: ConfigType<typeof databaseConfig>,
  ) {}

  async onModuleInit() {
    if (!this.config.url) {
      throw new Error(
        'DATABASE_URL is required by the writer role and the measure script',
      );
    }

    const pool = new Pool({
      connectionString: this.config.url,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      keepAlive: true,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      idle_in_transaction_session_timeout: STATEMENT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
    });
    // Without a listener, an idle client that loses its connection throws
    // from an event and stops the process.
    pool.on('error', (error) => {
      this.logger.error(`PostgreSQL idle client: ${error.message}`);
    });
    this.pool = pool;

    await this.migrate();
  }

  async onModuleDestroy() {
    const pool = this.pool;
    this.pool = null;
    await pool?.end();
  }

  // Runs the work in one transaction on one connection.
  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.connect();
    // A connection whose rollback failed is in an unknown state: it is
    // closed, not returned to the pool.
    let broken: Error | undefined;
    try {
      await client.query('begin');
      const result = await work(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch((rollbackError: Error) => {
        broken = rollbackError;
      });
      throw error;
    } finally {
      client.release(broken);
    }
  }

  private connect(): Promise<PoolClient> {
    if (!this.pool) {
      return Promise.reject(new Error('The database pool is closed'));
    }
    return this.pool.connect();
  }

  private async migrate() {
    const client = await this.connect();
    try {
      await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK]);
      await client.query(
        `create table if not exists schema_migrations (
           name text primary key,
           applied_at timestamptz not null default now()
         )`,
      );
      const { rows } = await client.query<{ name: string }>(
        'select name from schema_migrations',
      );
      const applied = new Set(rows.map((row) => row.name));

      for (const migration of MIGRATIONS) {
        if (applied.has(migration.name)) {
          continue;
        }
        await client.query('begin');
        try {
          await client.query(migration.sql);
          await client.query(
            'insert into schema_migrations (name) values ($1)',
            [migration.name],
          );
          await client.query('commit');
        } catch (error) {
          await client.query('rollback').catch(() => undefined);
          throw error;
        }
        this.logger.log(`Applied migration ${migration.name}`);
      }
    } finally {
      // A session that failed to unlock is closed, which drops the lock.
      const unlockError = await client
        .query('select pg_advisory_unlock($1)', [MIGRATION_LOCK])
        .then(
          () => undefined,
          (error: Error) => error,
        );
      client.release(unlockError);
    }
  }
}
