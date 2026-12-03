import type { TableDeclaration } from '../table-declaration.js';

export const RAW_TABLES: readonly TableDeclaration[] = [
  {
    table: 'raw_claims', owner: 'db/raw', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'raw_credentials', owner: 'db/raw', key: ['token_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'raw_provenance_backfill', owner: 'db/raw', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert', uncounted: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'raw_provenance_state', owner: 'db/raw', key: ['id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'carry', apply: { write: 'insert', uncounted: true } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'raw_restore_revisions', owner: 'db/raw', key: ['artifact_hash'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination owns the control state for work on its registered objects and artifacts.' },
    sessionDeletion: { kind: 'none' },
  },
];
