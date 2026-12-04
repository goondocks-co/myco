import type { TableDeclaration } from '../table-declaration.js';

export const RELEASE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'knowledge_release_state', owner: 'db/release', key: ['project_id', 'id'],
    nature: 'primary', scope: { kind: 'project' },
    sessionReferences: [{ column: 'source_session_id', handled: { kind: 'redactReferences', reference: { column: 'source_session_id' } } }],
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', source_session_id: 'session_id' } }],
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'actions', actions: [
      { kind: 'removeReferences', references: [{ column: 'record_id', where: { namespace: ['sessions', 'session'] } }] },
      { kind: 'keep', reason: 'Release history for other records stands on its stored release evidence.' },
    ] },
  },
  {
    table: 'project_release_provenance', owner: 'db/release', key: ['project_id'],
    nature: 'local', scope: { kind: 'project' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'release_check_due', owner: 'db/release', key: ['project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['knowledge_git_provenance', 'knowledge_release_state', 'project_release_provenance'], by: { kind: 'catchup', projection: 'release_provenance' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'release_propagation_due', owner: 'db/release', key: ['project_id', 'session_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['knowledge_git_provenance', 'knowledge_release_state', 'project_release_provenance'], by: { kind: 'catchup', projection: 'release_provenance' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
  {
    table: 'release_state_unresolved', owner: 'db/release', key: ['project_id', 'row_id'],
    nature: 'primary', scope: { kind: 'project' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'release_work_due', owner: 'db/release', key: ['project_id', 'session_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['knowledge_git_provenance', 'knowledge_release_state', 'project_release_provenance'], by: { kind: 'catchup', projection: 'release_provenance' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
];
