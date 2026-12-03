import type { TableDeclaration } from '../table-declaration.js';

export const LEARNING_TABLES: readonly TableDeclaration[] = [
  {
    table: 'extraction_acks', owner: 'db/learning', key: ['project_id', 'ack_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'carry', apply: { write: { owned: 'extractionAck' } } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'ack_id'] }] },
  },
  {
    table: 'learning_project_counts', owner: 'db/schema-steps-learning-window.ts', key: ['project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['learning_sessions'], by: { kind: 'catchup', projection: 'learning_counts' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'learning_quiet_policy', owner: 'db/learning', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination admits its own configuration through its validated writer.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'learning_ready_projects', owner: 'db/schema-vNEXT-s4b2.ts', key: ['stage', 'project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['learning_sessions'], by: { kind: 'catchup', projection: 'learning_counts' } },
    export: { kind: 'approximate', loss: null },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'learning_sessions', owner: 'db/learning', key: ['project_id', 'session_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    recovery: { transforms: [{ step: 'forkTenant', effect: 'reconcile', modes: ['fork'] }] },
    export: { kind: 'notCarried', loss: 'Learning handoffs, completion history, and pending or deferred work can change or disappear.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
];
