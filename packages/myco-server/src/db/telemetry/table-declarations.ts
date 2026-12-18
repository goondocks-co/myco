import type { TableDeclaration } from '../table-declaration.js';

export const TELEMETRY_TABLES: readonly TableDeclaration[] = [
  {
    table: 'telemetry_counts', owner: 'db/telemetry', key: ['key_id', 'hour'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination collects and reconciles its own telemetry.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'telemetry_dependency_ids', owner: 'db/telemetry', key: ['trace_id', 'key_id', 'session_id'],
    nature: 'local', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'destination', reason: 'The destination collects and reconciles its own telemetry.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'async', job: 'telemetry-reconcile' }] },
  },
  {
    table: 'telemetry_keys', owner: 'db/telemetry', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'forkTenant', effect: 'expire', modes: ['fork'] }] },
    export: { kind: 'destination', reason: 'The destination collects and reconciles its own telemetry.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'telemetry_lineage_reports', owner: 'db/schema-telemetry-reports.ts', key: ['project_id', 'session_id', 'key_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionReferences: [{ column: 'parent_session_id', handled: { kind: 'async', job: 'telemetry-reconcile' } }],
    export: { kind: 'notCarried', loss: 'Prior telemetry lineage reports are omitted.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'async', job: 'telemetry-reconcile' }] },
  },
  {
    table: 'telemetry_requeue', owner: 'db/telemetry', key: ['key_id', 'project_id'],
    nature: 'local', scope: { kind: 'deployment' },
    export: { kind: 'destination', reason: 'The destination collects and reconciles its own telemetry.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'telemetry_resolutions', owner: 'db/telemetry', key: ['key_id', 'trace_id', 'span_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionReferences: [{ column: 'parent_session_id', handled: { kind: 'async', job: 'telemetry-reconcile' } }],
    export: { kind: 'notCarried', loss: 'Prior telemetry resolutions are omitted.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'async', job: 'telemetry-reconcile' }] },
  },
  {
    table: 'telemetry_session_changes', owner: 'db/telemetry', key: ['project_id', 'session_id'],
    nature: 'local', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'destination', reason: 'The destination collects and reconciles its own telemetry.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'async', job: 'telemetry-reconcile' }] },
  },
  {
    table: 'telemetry_spans', owner: 'db/telemetry', key: ['key_id', 'trace_id', 'span_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'notCarried', loss: 'Prior telemetry spans are omitted.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'telemetry_totals', owner: 'db/telemetry', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'forkTenant', effect: 'reconcile', modes: ['fork'] }] },
    export: { kind: 'destination', reason: 'The destination collects and reconciles its own telemetry.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'telemetry_trace_keys', owner: 'db/telemetry', key: ['trace_id', 'key_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'notCarried', loss: 'Prior telemetry trace identities are omitted.' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'telemetry_traces', owner: 'db/schema-steps-telemetry.ts', key: ['key_id', 'trace_id'],
    nature: 'primary', scope: { kind: 'deployment' },
    export: { kind: 'notCarried', loss: 'Prior telemetry traces are omitted.' },
    sessionDeletion: { kind: 'none' },
  },
];
