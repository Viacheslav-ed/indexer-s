import { registerAs } from '@nestjs/config';
import { InvalidEnvError, readString } from './env';

// Empty is allowed here, since a process without the writer never connects;
// DatabaseService refuses to start without it. The value stays out of every
// error, since it holds a password.
function checkDatabaseUrl(url: string): string {
  if (!url) {
    return url;
  }

  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    protocol = '';
  }

  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new InvalidEnvError(
      'DATABASE_URL',
      'a postgres:// or postgresql:// URL',
    );
  }

  return url;
}

export default registerAs('database', () => ({
  url: checkDatabaseUrl(readString('DATABASE_URL', '')),
}));
