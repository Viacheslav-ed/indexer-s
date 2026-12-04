import { InvalidEnvError } from './env';
import { hasRole, parseRoles, ROLES } from './roles';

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

describe('hasRole', () => {
  it('tells whether the roles include one', () => {
    expect(hasRole('api', 'api')).toBe(true);
    expect(hasRole('api', 'writer')).toBe(false);
    expect(hasRole(undefined, 'writer')).toBe(true);
    expect(hasRole('live', 'live')).toBe(true);
    expect(hasRole('enricher', 'enricher')).toBe(true);
    expect(hasRole('backfill', 'backfill')).toBe(true);
  });

  it('answers false for an invalid ROLE instead of throwing', () => {
    expect(hasRole('indexer', 'api')).toBe(false);
  });
});
