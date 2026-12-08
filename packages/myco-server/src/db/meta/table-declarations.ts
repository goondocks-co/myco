import type { TableDeclaration } from '../table-declaration.js';

export const META_TABLES: readonly TableDeclaration[] = [
  {
    table: 'member_naming_failures', owner: 'db/meta', key: ['member_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'notCarried', loss: 'Prior member naming failures and their retry history are omitted.' },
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
    export: { kind: 'destination', reason: 'The destination writes its schema, lineage, and maintenance state.' },
    sessionDeletion: { kind: 'none' },
  },
];
