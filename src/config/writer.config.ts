import { registerAs } from '@nestjs/config';
import { readInt } from './env';

export default registerAs('writer', () => ({
  batchRecords: readInt('WRITER_BATCH_RECORDS', 5000, {
    min: 1,
    max: 100_000,
  }),
  batchMs: readInt('WRITER_BATCH_MS', 200, { min: 1, max: 10_000 }),
}));
