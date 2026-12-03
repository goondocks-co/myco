import type { TableDeclaration } from '../table-declaration.js';

export const RECOVERY_TABLES: readonly TableDeclaration[] = [
  {
    table: 'archive_bundles', owner: 'db/recovery', key: ['id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' }, capture: 2 }],
    objects: [
      { column: 'archive_key', sinceSchema: 75, family: 'blob', held: 'row', order: 4 },
      { column: 'receipt_key', sinceSchema: 75, family: 'blob', held: 'row', order: 5 },
    ],
    recovery: { checks: ['archiveLocator'] },
    export: { kind: 'carry', apply: { write: 'insert', paced: true } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['id'] }] },
  },
  {
    table: 'backup_restore_progress', owner: 'db/recovery', key: ['table_name'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination owns the control state for work on its registered objects and artifacts.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'recovery_forget_commands', owner: 'db/recovery', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination owns the control state for work on its registered objects and artifacts.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'recovery_holds', owner: 'db/recovery', key: ['token'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'objectLifecycle', effect: 'clear', order: 1, statement: 'storage.resetRecoveryHolds',
      modes: ['replacement', 'fork'],
    }] },
    export: { kind: 'destination', reason: 'The destination owns the control state for work on its registered objects and artifacts.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'restore_jobs', owner: 'db/recovery', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination owns the control state for work on its registered objects and artifacts.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'restore_reference_guard', owner: 'db/recovery', key: [],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination owns the control state for work on its registered objects and artifacts.' },
    sessionDeletion: { kind: 'none' },
  },
];
