import { InvalidEnvError, readBool, readInt, readString } from './env';

describe('env readers', () => {
  const name = 'INDEXER_TEST_VALUE';

  afterEach(() => {
    delete process.env[name];
  });

  it.each([undefined, '', '   '])(
    'falls back when the value is %p',
    (value) => {
      if (value !== undefined) {
        process.env[name] = value;
      }

      expect(readString(name, 'fallback')).toBe('fallback');
      expect(readInt(name, 42)).toBe(42);
      expect(readBool(name, true)).toBe(true);
    },
  );

  it('reads an integer within bounds', () => {
    process.env[name] = '8080';
    expect(readInt(name, 1, { min: 1, max: 65535 })).toBe(8080);
  });

  it.each(['12abc', '1.5', '0x10', '70000'])(
    'refuses %p as a port and names the variable',
    (value) => {
      process.env[name] = value;
      expect(() => readInt(name, 1, { min: 1, max: 65535 })).toThrow(
        new InvalidEnvError(name, 'an integer from 1 to 65535'),
      );
    },
  );

  it('reads booleans in any case and refuses anything else', () => {
    process.env[name] = 'TRUE';
    expect(readBool(name, false)).toBe(true);

    process.env[name] = 'yes';
    expect(() => readBool(name, false)).toThrow(InvalidEnvError);
  });
});
