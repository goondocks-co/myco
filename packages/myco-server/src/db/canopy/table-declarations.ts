import type { TableDeclaration } from '../table-declaration.js';

export const CANOPY_TABLES: readonly TableDeclaration[] = [
  {
    table: 'canopy_maps', owner: 'db/canopy', key: ['project_id'],
    nature: 'primary', scope: { kind: 'project' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
];
