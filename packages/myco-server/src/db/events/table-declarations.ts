import type { TableDeclaration } from '../table-declaration.js';

export const EVENTS_TABLES: readonly TableDeclaration[] = [
  {
    table: 'content_scan_checkpoints', owner: 'db/events', key: ['project_id', 'source_kind', 'resource_id'],
    nature: 'local', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'destination', reason: 'Scans of the destination event log keep their own checkpoints.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'source_kind', 'resource_id'] }] },
  },
  {
    table: 'event_refs', owner: 'db/event-references.ts', key: ['project_id', 'event_id'],
    nature: 'primary', scope: { kind: 'session', route: {
      kind: 'through', parent: 'events', join: { project_id: 'project_id', event_id: 'event_id' }, storedSessionId: true,
      pageBy: ['created_at', 'rowid'],
    } },
    objects: [
      { column: 'blob', onMissing: 'report', sinceSchema: 117, family: 'blob', held: 'row', order: 1 },
      { column: 'output_blob', onMissing: 'report', sinceSchema: 117, family: 'blob', held: 'row', order: 2 },
    ],
    export: { kind: 'carry', apply: { write: 'insert', paced: true } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'event_id'], before: 'eventRefPromptsLeaveSpores' }] },
  },
];
