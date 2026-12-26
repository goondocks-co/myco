import type { TableDeclaration } from '../table-declaration.js';

export const SESSIONS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'context_placement_days', owner: 'db/sessions', key: ['day', 'state', 'project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['context_placements'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'context_placements', owner: 'db/sessions', key: ['project_id', 'session_id', 'kind', 'record_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['context_delivery_anchors', 'event_refs', 'plans'], by: { kind: 'catchup', projection: 'context_placements' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'kind', 'record_id'] }] },
  },
  {
    table: 'project_session_counts', owner: 'db/read-budget-session-statements.ts', key: ['project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['sessions', 'session_tombstones', 'session_attachment_counts', 'session_statistics'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_session_days', owner: 'db/sessions', key: ['project_id', 'day'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['sessions', 'attachments', 'session_tombstones'], by: { kind: 'catchup', projection: 'project_statistics' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'session_artifacts', owner: 'db/sessions', key: ['project_id', 'id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } }],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'id'] }] },
  },
  {
    table: 'session_attachment_counts', owner: 'db/sessions', key: ['project_id', 'session_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions', 'attachments', 'session_tombstones'], by: { kind: 'catchup', projection: 'project_statistics' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
  {
    table: 'session_deletion_jobs', owner: 'db/sessions', key: ['project_id', 'session_id'],
    nature: 'local', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'keep', reason: 'The job holds the deletion’s progress and receipt.' }] },
  },
  {
    table: 'session_pack_failures', owner: 'db/sessions/session-pack-recheck-schema.ts', key: ['project_id', 'session_id'],
    nature: 'local', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
  {
    table: 'session_pack_parts', owner: 'db/sessions', key: ['project_id', 'pack_id', 'part_no'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'session_packs', join: { project_id: 'project_id', pack_id: 'pack_id' } }],
    objects: [{ column: 'blob_key', family: 'blob', held: 'proof', sinceSchema: 850 }],
    recovery: { checks: ['packClosure'] },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'pack_id', 'part_no'] }] },
  },
  {
    table: 'session_pack_rechecks', owner: 'db/sessions/session-pack-recheck-schema.ts', key: ['project_id', 'session_id'],
    nature: 'local', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
  {
    table: 'session_pack_state', owner: 'db/sessions', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'session_pack_totals', owner: 'db/sessions/session-pack-schema.ts', key: ['state'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['session_packs'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'session_packs', owner: 'db/sessions', key: ['project_id', 'pack_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    recovery: { checks: ['packClosure'] },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'pack_id'] }] },
  },
  {
    table: 'session_read_facts', owner: 'db/read-budget-session-statements.ts', key: ['project_id', 'session_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions', 'session_tombstones'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'actions', actions: [
      { kind: 'trigger', follows: ['session_tombstones', 'sessions'] },
      { kind: 'keep', reason: 'A read fact can represent a tombstoned session.' },
    ] },
  },
  {
    table: 'session_statistics', owner: 'db/sessions', key: ['project_id', 'session_id'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions', 'attachments', 'session_tombstones'], by: { kind: 'catchup', projection: 'project_statistics' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
  {
    table: 'session_temperature', owner: 'db/sessions', key: ['project_id', 'session_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    recovery: { checks: ['packClosure'] },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id'] }] },
  },
  {
    table: 'session_temperature_totals', owner: 'db/sessions/session-pack-schema.ts', key: ['temperature'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['session_temperature'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'session_title_work', owner: 'db/sessions', key: ['project_id', 'session_id', 'mode'],
    nature: 'derived', scope: { kind: 'session', route: { kind: 'column' } },
    derivation: { inputs: ['sessions', 'session_documents', 'turn_cards', 'project_settings', 'projects'], by: { kind: 'catchup', projection: 'session_title_work' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'mode'] }] },
  },
  {
    table: 'session_title_work_counts', owner: 'db/sessions', key: ['cohort'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['session_title_work'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'session_tombstones', owner: 'db/sessions', key: ['project_id', 'session_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } }],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'keep', reason: 'The tombstone permanently refuses new capture for the deleted session.' }] },
  },
  {
    table: 'uncaptured_roots', owner: 'db/sessions', key: ['machine_id', 'root_key'],
    nature: 'primary', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
];
