import { InvalidEnvError } from './env';

export const ROLES = ['api'] as const;

export type Role = (typeof ROLES)[number];

const ALL_ROLES = 'all';

export function parseRoles(value: string | undefined): Role[] {
  const names = (value ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

  if (names.length === 0 || names.includes(ALL_ROLES)) {
    return [...ROLES];
  }

  const unknown = names.filter((name) => !ROLES.includes(name as Role));
  if (unknown.length > 0) {
    throw new InvalidEnvError(
      'ROLE',
      `a comma-separated list of ${[ALL_ROLES, ...ROLES].join(', ')}`,
    );
  }

  return [...new Set(names as Role[])];
}
