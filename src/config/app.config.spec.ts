import appConfig from './app.config';

describe('app config', () => {
  const previous = process.env.HTTP_HOST;

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.HTTP_HOST;
    } else {
      process.env.HTTP_HOST = previous;
    }
  });

  it.each([undefined, ''])(
    'binds to loopback when HTTP_HOST is %p',
    (value) => {
      if (value === undefined) {
        delete process.env.HTTP_HOST;
      } else {
        process.env.HTTP_HOST = value;
      }

      expect(appConfig().host).toBe('127.0.0.1');
    },
  );

  it.each(['0.0.0.0', '::1', 'indexer.internal'])(
    'passes HTTP_HOST %p through',
    (value) => {
      process.env.HTTP_HOST = value;

      expect(appConfig().host).toBe(value);
    },
  );

  it.each(['bad host', 'http://x', 'a..b', '300.1.1.1', '127.0.0.256'])(
    'refuses HTTP_HOST %p and names the variable',
    (value) => {
      process.env.HTTP_HOST = value;

      expect(() => appConfig()).toThrow(/Invalid value of HTTP_HOST/);
    },
  );
});
