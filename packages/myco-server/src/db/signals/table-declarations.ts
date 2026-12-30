import type { TableDeclaration } from '../table-declaration.js';

export const SIGNALS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'signal_decisions', owner: 'db/signals', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
];
