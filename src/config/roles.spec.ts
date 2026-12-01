import { InvalidEnvError } from './env';
import { parseRoles, ROLES } from './roles';

describe('parseRoles', () => {
  it.each([undefined, '', 'all', 'ALL', 'api,all'])(
    'takes every role for %p',
    (value) => {
      expect(parseRoles(value)).toEqual([...ROLES]);
    },
  );

  it('trims, lower-cases and drops duplicates', () => {
    expect(parseRoles(' API , api ')).toEqual(['api']);
  });

  it('refuses an unknown role and names ROLE', () => {
    expect(() => parseRoles('api,indexer')).toThrow(InvalidEnvError);
    expect(() => parseRoles('indexer')).toThrow(/Invalid value of ROLE/);
  });
});
