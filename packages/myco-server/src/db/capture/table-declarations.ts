import type { TableDeclaration } from '../table-declaration.js';

export const CAPTURE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'attachments', owner: 'db/capture', key: ['project_id', 'attachment_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' }, capture: true }],
    objects: [{ column: 'blob_key', sinceSchema: 75, family: 'blob', held: 'row' }],
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'attachment_id'] }] },
  },
  {
    table: 'context_delivery_anchors', owner: 'db/capture', key: ['project_id', 'session_id', 'kind', 'record_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'kind', 'record_id'] }] },
  },
  {
    table: 'events', owner: 'db/capture', key: ['project_id', 'event_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [
      { parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' }, capture: true },
      { parent: 'archive_bundles', join: { project_id: 'project_id', bundle_id: 'id' } },
    ],
    objects: [{ column: 'blob_key', kinds: ['prompt', 'tool.use', 'tool.failure', 'response', 'plan', 'attachment', 'transcript.segment', 'compaction.pre', 'compaction.post'], onMissing: 'report', sinceSchema: 75, family: 'blob', held: 'row' }],
    recovery: { checks: ['archiveLocator'] },
    export: { kind: 'carry', apply: { write: 'insert', paced: true } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'event_id'], before: 'eventOmissions' }] },
  },
  {
    table: 'knowledge_git_provenance', owner: 'db/capture', key: ['id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'carry', apply: { write: 'emptyOnly' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'unresolved', today: 'keep', question: 'Delete raw Git observations with the session, or keep them as independent evidence?' }] },
  },
  {
    table: 'prompt_identity_conflicts', owner: 'db/schema-v91.ts', key: ['project_id', 'session_id', 'prompt_id', 'source_key', 'source_thread', 'source_record'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'prompt_id', 'source_key', 'source_thread', 'source_record'] }] },
  },
  {
    table: 'sessions', owner: 'db/capture/event-write.ts', key: ['project_id', 'session_id'],
    nature: 'primary', scope: { kind: 'project' },
    sessionReferences: [
      { column: 'session_id', handled: { kind: 'redact', columns: { title: null, summary: null, titled_at: null, titled_by: null, parent_session_id: null, parent_reason: null, launch_parent_session_id: null }, at: 'acceptance' } },
      { column: 'parent_session_id', handled: { kind: 'keep', reason: 'Other sessions retain their recorded parent.' } },
      { column: 'launch_parent_session_id', handled: { kind: 'keep', reason: 'Other sessions retain their recorded launch parent.' } },
    ],
    export: { kind: 'carry', apply: { write: 'session' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'redact', columns: { title: null, summary: null, titled_at: null, titled_by: null, parent_session_id: null, parent_reason: null, launch_parent_session_id: null }, at: 'acceptance' }] },
  },
  {
    table: 'tags', owner: 'db/capture', key: ['project_id', 'entity_kind', 'entity_id', 'tag'],
    nature: 'primary', scope: { kind: 'project' },
    parents: [{ parent: 'plans', join: { project_id: 'project_id', entity_id: 'plan_key' }, where: { entity_kind: 'plan' } }],
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'withParent', parent: 'plans', join: { project_id: 'project_id', entity_id: 'plan_key' }, write: 'tagsOfPlans', where: { entity_kind: 'plan' } }] },
  },
  {
    table: 'tool_prompt_links', owner: 'db/capture', key: ['project_id', 'session_id', 'tool_call_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    export: { kind: 'carry', apply: { write: 'insert' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'tool_call_id'] }] },
  },
  {
    table: 'transcripts', owner: 'db/capture', key: ['project_id', 'transcript_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' }, capture: true }],
    export: { kind: 'carry', apply: { write: { owned: 'transcript' } } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'transcript_id'] }] },
  },
];
