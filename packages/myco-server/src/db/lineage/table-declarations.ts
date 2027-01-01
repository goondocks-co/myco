import type { TableDeclaration } from '../table-declaration.js';

export const LINEAGE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'session_evidence', owner: 'db/lineage', key: ['project_id', 'session_id', 'kind', 'source', 'exchange', 'other_session'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } }],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'kind', 'source', 'exchange', 'other_session'] }] },
  },
];
