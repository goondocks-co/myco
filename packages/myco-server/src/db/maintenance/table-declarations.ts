import type { TableDeclaration } from '../table-declaration.js';

export const MAINTENANCE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'job_failures', owner: 'db/maintenance', key: ['job'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 7, modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'store_size_days', owner: 'db/maintenance', key: ['day'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 6, modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
];
