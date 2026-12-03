import databaseConfig from './database.config';

describe('database config', () => {
  const saved = process.env.DATABASE_URL;

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = saved;
    }
  });

  it('leaves the URL empty when it is not set', () => {
    delete process.env.DATABASE_URL;

    expect(databaseConfig().url).toBe('');
  });

  it.each(['postgres://u:p@127.0.0.1:15432/indexer', 'postgresql://db/x'])(
    'accepts %p',
    (url) => {
      process.env.DATABASE_URL = url;

      expect(databaseConfig().url).toBe(url);
    },
  );

  it('refuses a URL of another scheme without echoing it', () => {
    process.env.DATABASE_URL = 'mysql://user:secret@db/indexer';

    expect(() => databaseConfig()).toThrow(/Invalid value of DATABASE_URL/);
    expect(() => databaseConfig()).not.toThrow(/secret/);
  });
});
