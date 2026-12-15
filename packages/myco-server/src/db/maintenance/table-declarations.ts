import type { TableDeclaration } from '../table-declaration.js';

export const MAINTENANCE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'store_size_days', owner: 'db/maintenance', key: ['day'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 6, modes: ['replacement', 'fork'] }] },
    export: { kind: 'destination', reason: 'A day\'s size is a fact about one database; the destination records its own.' },
    sessionDeletion: { kind: 'none' },
  },
];
