import type { TableDeclaration } from '../table-declaration.js';

export const STORAGE_TABLES: readonly TableDeclaration[] = [
  {
    table: 'active_project_count', owner: 'db/schema-vNEXT-s6b.ts', key: ['slot'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['projects'], by: { kind: 'trigger' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'backup_publications', owner: 'db/storage', key: ['key'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'objectLifecycle', effect: 'clear', order: 4, statement: 'storage.resetBackupPublications',
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'backup_release_candidates', owner: 'db/storage', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'objectLifecycle', effect: 'clear', order: 5, statement: 'storage.resetBackupCandidates',
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'backup_retention_state', owner: 'db/storage', key: ['slot'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'backup_week_heads', owner: 'db/storage', key: ['week'],
    nature: 'derived', scope: { kind: 'deployment' },
    derivation: { inputs: ['backups'], by: { kind: 'catchup', projection: 'backup_week_heads' } },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'backups', owner: 'db/storage', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'blob_release_candidates', owner: 'db/storage', key: ['project_id', 'key'],
    objects: [{ column: 'key', family: 'blob', held: 'none', reason: 'A candidate names the registration to check for release.' }],
    nature: 'local', scope: { kind: 'project' },
    recovery: { transforms: [{ step: 'restoreGeneration', effect: 'rename', modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'blob_reservations', owner: 'db/storage', key: ['reservation_id'],
    objects: [{ column: 'key', family: 'blob', held: 'none', reason: 'The logical key identifies a proposed registration. The reservation owns only its unpublished generation.' }],
    nature: 'local', scope: { kind: 'project' },
    sessionReferences: [{ column: 'source_session_id', handled: { kind: 'keep', reason: 'The upload reservation expires through the storage lifecycle.' } }],
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', source_session_id: 'session_id' } }],
    recovery: { transforms: [{
      step: 'objectLifecycle', effect: 'clear', order: 3, statement: 'storage.resetUploadAuthorities',
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'keep', reason: 'The upload reservation expires through the storage lifecycle.' }] },
  },
  {
    table: 'blobs', owner: 'db/storage', key: ['project_id', 'key'],
    nature: 'primary', scope: { kind: 'project' },
    recovery: { transforms: [{ step: 'restoreGeneration', effect: 'rename', modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'event_page_rewrite_state', owner: 'db/storage/event-page-rewrite.ts', key: ['slot'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'object_reconciliation_cursor', owner: 'db/storage', key: ['slot'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'objectLifecycle', effect: 'reset', modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'object_releases', owner: 'db/storage', key: ['physical'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{
      step: 'objectLifecycle', effect: 'clear', order: 2, statement: 'storage.resetObjectReleases',
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'object_settlement_intents', owner: 'db/storage', key: ['physical'],
    objects: [{ column: 'key', family: 'blob', held: 'none', reason: 'The logical key identifies a registration when checking settlement of a physical generation.' }],
    nature: 'local', scope: { kind: 'project' },
    recovery: { transforms: [{
      step: 'objectLifecycle', effect: 'clear', order: 6, statement: 'storage.resetObjectIntents',
      modes: ['replacement', 'fork'],
    }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'object_store_reconciliation', owner: 'db/storage', key: ['slot'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'objectLifecycle', effect: 'reset', modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'orphan_sweep_state', owner: 'db/storage', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    recovery: { transforms: [{ step: 'orphanAudit', effect: 'reset', modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'prepared_archive_bundles', owner: 'db/storage', key: ['preparation_id'],
    nature: 'primary', scope: { kind: 'project' },
    parents: [{ parent: 'registered_content_proofs', join: { project_id: 'project_id', archive_key: 'key' } }],
    objects: [
      { column: 'archive_key', family: 'blob', held: 'proof', sinceSchema: 75 },
      { column: 'receipt_key', family: 'blob', held: 'proof', sinceSchema: 75 },
    ],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'keep', reason: 'The prepared archive expires through the storage lifecycle.' }] },
  },
  {
    table: 'project_remotes', owner: 'db/storage', key: ['remote'],
    nature: 'primary', scope: { kind: 'project' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_repositories', owner: 'db/storage', key: ['project_id'],
    nature: 'local', scope: { kind: 'project' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'project_repository_disconnects', owner: 'db/storage', key: ['project_id'],
    nature: 'primary', scope: { kind: 'project' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'projects', owner: 'db/storage', key: ['project_id'],
    nature: 'primary', scope: { kind: 'project' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'raw_archive_refs', owner: 'db/storage', key: ['project_id', 'source_kind', 'source_id'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    parents: [{ parent: 'sessions', join: { project_id: 'project_id', session_id: 'session_id' } }],
    objects: [
      { column: 'archive_key', sinceSchema: 75, family: 'blob', held: 'row', order: 6 },
      { column: 'receipt_key', sinceSchema: 75, family: 'blob', held: 'row', order: 7 },
      { column: 'source_blob_key', family: 'blob', held: 'none', reason: 'The locator identifies the source generation used to build the archive.' },
    ],
    recovery: { transforms: [{ step: 'restoreGeneration', effect: 'rename', modes: ['replacement', 'fork'] }], checks: ['archiveLocator'] },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'source_kind', 'source_id'] }] },
  },
  {
    table: 'raw_archive_state', owner: 'db/storage', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'raw_event_archive_state', owner: 'db/storage', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'raw_resources', owner: 'db/storage', key: ['project_id', 'kind', 'resource_id', 'reference_id'],
    nature: 'primary', scope: { kind: 'project' },
    parents: [
      { parent: 'transcripts', join: { project_id: 'project_id', resource_id: 'transcript_id' }, where: { kind: 'transcript' }, tombstoneFilter: true },
      { parent: 'events', join: { project_id: 'project_id', resource_id: 'event_id' }, where: { kind: 'event' }, tombstoneFilter: true },
    ],
    sessionDeletion: { kind: 'actions', actions: [
      { kind: 'trigger', follows: ['transcripts', 'transcript_segments', 'blobs'] },
      { kind: 'withParent', parent: 'events', join: { project_id: 'project_id', resource_id: 'event_id' }, where: { kind: 'event' }, write: 'eventRawResources' },
      { kind: 'keep', reason: 'Blob provenance belongs to the Project registration until release. Each transcript and event deletion batch proves its raw provenance is absent before committing.' },
    ] },
  },
  {
    table: 'registered_content_proofs', owner: 'db/storage', key: ['project_id', 'source_kind', 'source_id', 'key'],
    nature: 'primary', scope: { kind: 'session', route: { kind: 'column' } },
    objects: [{ column: 'key', sinceSchema: 75, family: 'blob', held: 'row', order: 8 }],
    recovery: { transforms: [{ step: 'restoreGeneration', effect: 'rename', modes: ['replacement', 'fork'] }], checks: ['contentProof', 'packClosure'] },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'source_kind', 'source_id', 'key'], generation: 'generation' }] },
  },
  {
    table: 'storage_cleanup_omissions', owner: 'db/storage', key: ['project_id', 'resource_kind', 'resource_id'],
    nature: 'primary', scope: { kind: 'project' },
    parents: [{ parent: 'events', join: { project_id: 'project_id', resource_id: 'event_id' }, where: { resource_kind: 'event' } }],
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'withParent', parent: 'events', join: { project_id: 'project_id', resource_id: 'event_id' }, write: 'eventOmissions', where: { resource_kind: 'event' } }] },
  },
  {
    table: 'storage_cleanup_queue', owner: 'db/storage', key: ['project_id', 'resource_kind', 'resource_id'],
    nature: 'local', scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'phase', key: ['project_id', 'resource_kind', 'resource_id'] }] },
  },
  {
    table: 'storage_cleanup_state', owner: 'db/storage', key: ['id'],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'storage_content_guard', owner: 'db/storage', key: [],
    nature: 'local', scope: { kind: 'deployment' },
    sessionDeletion: { kind: 'none' },
  },
  {
    table: 'storage_usage', owner: 'db/storage', key: ['project_id'],
    nature: 'derived', scope: { kind: 'project' },
    derivation: { inputs: ['blobs', 'backups'], by: { kind: 'catchup', projection: 'storage_usage' } },
    recovery: { transforms: [{ step: 'objectLifecycle', effect: 'reset', modes: ['replacement', 'fork'] }] },
    sessionDeletion: { kind: 'none' },
  },
];
