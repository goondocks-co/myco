import type { TableDeclaration } from '../table-declaration.js';

export const PLUGIN_TABLES: readonly TableDeclaration[] = [
  {
    table: 'plugins', owner: 'db/plugins', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
];
