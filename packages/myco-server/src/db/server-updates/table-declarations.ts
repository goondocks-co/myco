import type { TableDeclaration } from '../table-declaration.js';

export const SERVER_UPDATE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'server_operator', owner: 'db/server-updates', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 7, modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'server_update_requests', owner: 'db/server-updates', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 8, modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'server_operator_changes', owner: 'db/server-updates', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'carriedState', effect: 'clear', order: 9, modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
];
