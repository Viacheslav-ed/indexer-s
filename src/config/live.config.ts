import { registerAs } from '@nestjs/config';
import { readInt } from './env';

export default registerAs('live', () => ({
  pollMs: readInt('LIVE_POLL_MS', 1000, { min: 100, max: 60_000 }),
  // Entries are blocks: live waits while either of its streams holds this
  // many, so a stopped consumer cannot fill Redis.
  maxQueueEntries: readInt('LIVE_MAX_QUEUE_ENTRIES', 1000, {
    min: 1,
    max: 1_000_000,
  }),
}));
