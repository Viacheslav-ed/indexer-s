import { Logger } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import rpcConfig from './config/rpc.config';
import writerConfig from './config/writer.config';
import { DatabaseService } from './database/database.service';
import { measure, parseOptions, UsageError } from './measure/measure';
import { MeasureModule } from './measure/measure.module';
import { RpcService } from './rpc/rpc.service';
import { writeBatch } from './writer/write-batch';

const logger = new Logger('Measure');

async function run() {
  const options = parseOptions(process.argv.slice(2));
  const app = await NestFactory.createApplicationContext(MeasureModule, {
    logger: ['error', 'warn', 'log'],
  });
  try {
    const rpcSettings = app.get<ConfigType<typeof rpcConfig>>(rpcConfig.KEY);
    const writerSettings = app.get<ConfigType<typeof writerConfig>>(
      writerConfig.KEY,
    );
    const rpc = app.get(RpcService);
    const database = app.get(DatabaseService);
    const report = await measure(
      {
        rpc,
        batchRecords: writerSettings.batchRecords,
        log: (message) => logger.log(message),
        write: (batch) =>
          database.transaction((client) =>
            writeBatch(client, rpcSettings.chainId, batch),
          ),
      },
      options,
    );
    const result = {
      ...report,
      settings: {
        ...report.settings,
        rpcMaxConcurrency: rpcSettings.maxConcurrency,
        rpcMaxBatchSize: rpcSettings.maxBatchSize,
      },
      providers: rpc.snapshot().providers,
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await app.close();
  }
}

run().catch((error: unknown) => {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  logger.error(
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exitCode = 1;
});
