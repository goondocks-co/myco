import type { SessionDeletionAction, TableDeclaration } from '../table-declaration.js';

/** What a deleted session's own row loses: its words, and the sessions it names. The row stays, so its id is not captured again. */
const DELETED_SESSION: SessionDeletionAction = { kind: 'redact', columns: { title: null, summary: null, titled_at: null, titled_by: null, parent_session_id: null, parent_reason: null, launch_parent_session_id: null }, at: 'acceptance' };

export const CAPTURE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'attachments', owner: 'db/capture', key: ['project_id', 'attachment_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } }],
    objects: [{ source: 'captureProjection', sinceSchema: 75, family: 'blob', held: 'row' }],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'attachment_id'] }] },
  },
  {
    table: 'context_delivery_anchors', owner: 'db/capture', key: ['project_id', 'session_id', 'kind', 'record_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'kind', 'record_id'] }] },
  },
  {
    table: 'events', owner: 'db/capture', key: ['project_id', 'event_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [
      { parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } },
      { parent: 'archive_bundles', join: { project_id: 'project_id', bundle_id: 'id' } },
    ],
    objects: [{ column: 'blob_key', source: 'captureLog', onMissing: 'report', sinceSchema: 75, family: 'blob', held: 'row', order: 3 }],
    recovery: { checks: ['archiveLocator'] },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'event_id'], before: ['eventOmissions', 'eventRawResources'] }] },
  },
  {
    table: 'knowledge_git_provenance', owner: 'db/capture', key: ['id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'id'] }] },
  },
  {
    table: 'prompt_identity_conflicts', owner: 'db/schema-v91.ts', key: ['project_id', 'session_id', 'prompt_id', 'source_key', 'source_thread', 'source_record'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'prompt_id', 'source_key', 'source_thread', 'source_record'] }] },
  },
  {
    table: 'sessions', owner: 'db/capture/event-write.ts', key: ['project_id', 'session_id'],
    nature: 'primary', scope: { kind: 'project' },
    sessionReferences: [
      { column: 'session_id', handled: DELETED_SESSION },
      // A child's start names the session that started it or that it continues. That is the child's own fact, and
      // the family projection answers a deleted lead with the same marker as one never captured, naming nothing.
      { column: 'parent_session_id', handled: { kind: 'keep', reason: "the child's own start fact; the family projection never names a deleted session" } },
      { column: 'launch_parent_session_id', handled: { kind: 'keep', reason: "the child's own start fact; the family projection never names a deleted session" } },
    ],
    projectRemoval: { kept: 'A Project goes only once no session holds anything.' },
    sessionDeletion: { kind: 'actions', actions: [DELETED_SESSION] },
  },
  {
    table: 'tags', owner: 'db/capture', key: ['project_id', 'entity_kind', 'entity_id', 'tag'],
    nature: 'primary', scope: { kind: 'project' },
    parents: [{ parent: 'plans', join: { project_id: 'project_id', entity_id: 'plan_key' }, where: { entity_kind: 'plan' } }],
    projectRemoval: { kept: 'It belongs to sessions, and a Project goes only once it holds none.' },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'withParent', parent: 'plans', join: { project_id: 'project_id', entity_id: 'plan_key' }, write: 'tagsOfPlans', where: { entity_kind: 'plan' } }] },
  },
  {
    table: 'tool_prompt_links', owner: 'db/capture', key: ['project_id', 'session_id', 'tool_call_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'session_id', 'tool_call_id'] }] },
  },
  {
    table: 'transcripts', owner: 'db/capture', key: ['project_id', 'transcript_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } }],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'transcript_id'] }] },
  },
];
