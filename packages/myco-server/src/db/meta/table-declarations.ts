import type { TableDeclaration } from '../table-declaration.js';

export const META_TABLES: readonly TableDeclaration[] = [
  {
    table: 'member_naming_failures', owner: 'db/meta', key: ['member_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'schema_meta', owner: 'db/meta', key: ['key'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [
      { step: 'carriedState', effect: 'release', modes: ['replacement', 'fork'] },
      { step: 'forkTenant', effect: 'rotate', modes: ['fork'] },
      { step: 'newCredentials', effect: 'reconcile', modes: ['replacement', 'fork'], when: 'newCredentials' },
    ] },
    sessionDeletion: { kind: 'none' },
  },
];
