import { ACTIVITY_TABLES } from './activity/table-declarations.js';
import { CANOPY_TABLES } from './canopy/table-declarations.js';
import { CAPTURE_TABLES } from './capture/table-declarations.js';
import { CONTEXT_TABLES } from './context/table-declarations.js';
import { DOCUMENTS_TABLES } from './documents/table-declarations.js';
import { EMBEDDINGS_TABLES } from './embeddings/table-declarations.js';
import { EVENTS_TABLES } from './events/table-declarations.js';
import { GITHUB_APP_TABLES } from './github-app/table-declarations.js';
import { IDENTITY_TABLES } from './identity/table-declarations.js';
import { INSIGHTS_TABLES } from './insights/table-declarations.js';
import { LEARNING_TABLES } from './learning/table-declarations.js';
import { META_TABLES } from './meta/table-declarations.js';
import { PLANS_TABLES } from './plans/table-declarations.js';
import { PROJECTIONS_TABLES } from './projections/table-declarations.js';
import { RAW_TABLES } from './raw/table-declarations.js';
import { RECOVERY_TABLES } from './recovery/table-declarations.js';
import { RELEASE_TABLES } from './release/table-declarations.js';
import { RUNNERS_TABLES } from './runners/table-declarations.js';
import { RUNS_TABLES } from './runs/table-declarations.js';
import { SEARCH_TABLES } from './search/table-declarations.js';
import { SESSIONS_TABLES } from './sessions/table-declarations.js';
import { SETTINGS_TABLES } from './settings/table-declarations.js';
import { SPORES_TABLES } from './spores/table-declarations.js';
import { STORAGE_TABLES } from './storage/table-declarations.js';
import { TELEMETRY_TABLES } from './telemetry/table-declarations.js';
import type { ObjectFamily, RetiredTableName, TableDeclaration } from './table-declaration.js';

export const TABLE_DECLARATIONS: readonly TableDeclaration[] = [
  ...ACTIVITY_TABLES,
  ...CANOPY_TABLES,
  ...CAPTURE_TABLES,
  ...CONTEXT_TABLES,
  ...DOCUMENTS_TABLES,
  ...EMBEDDINGS_TABLES,
  ...EVENTS_TABLES,
  ...GITHUB_APP_TABLES,
  ...IDENTITY_TABLES,
  ...INSIGHTS_TABLES,
  ...LEARNING_TABLES,
  ...META_TABLES,
  ...PLANS_TABLES,
  ...PROJECTIONS_TABLES,
  ...RAW_TABLES,
  ...RECOVERY_TABLES,
  ...RELEASE_TABLES,
  ...RUNNERS_TABLES,
  ...RUNS_TABLES,
  ...SEARCH_TABLES,
  ...SESSIONS_TABLES,
  ...SETTINGS_TABLES,
  ...SPORES_TABLES,
  ...STORAGE_TABLES,
  ...TELEMETRY_TABLES,
];

/** An additive restore persists its cursor as an index into this order. */
export const EXPORT_ORDER: readonly string[] = [
  'projects', 'project_remotes', 'members', 'runners', 'device_decision_audit', 'device_requests', 'machine_claims', 'uncaptured_roots', 'enrollment_authorities', 'identity_link_authorities',
  'member_credentials', 'runner_credentials', 'runner_audit', 'runner_metadata_audit', 'runner_signin_audit', 'runner_key_removals', 'legacy_worker_audit', 'runner_update_audit', 'deployment_ownership', 'deployment_ownership_audit', 'member_role_audit', 'raw_provenance_state', 'raw_provenance_backfill', 'raw_claims', 'raw_credentials', 'agents',
  'sessions', 'session_tombstones', 'blobs', 'archive_bundles', 'registered_content_proofs', 'prepared_archive_bundles', 'events', 'event_refs', 'processed_resources', 'plans',
  'attachments', 'transcripts', 'transcript_segments', 'raw_resources', 'raw_archive_refs', 'tags',
  'spore_curation_work', 'spore_curation_receipts', 'spore_curation_owners',
  'agent_tasks', 'agent_runs', 'run_served_material', 'run_subject_interruptions', 'extraction_acks', 'agent_run_attempts', 'agent_run_steps', 'run_reads', 'agent_state', 'spores', 'spore_curation_units', 'spore_curation_unit_members', 'spore_curation_considerations', 'spore_curation_answers', 'resolution_events', 'spore_injections', 'session_injections', 'prompt_context_answers', 'prompt_identity_conflicts', 'context_delivery_anchors', 'tool_prompt_links',
  'injection_served_items', 'canopy_maps', 'knowledge_release_state', 'release_state_unresolved', 'external_grants',
  'agent_run_events', 'agent_run_write_intents', 'agent_turns', 'agent_reports', 'run_bodies',
  'knowledge_git_provenance', 'session_artifacts', 'turn_cards', 'session_documents', 'session_chunks', 'transcript_publication',
  'session_temperature', 'session_packs', 'session_pack_parts',
];

export const SESSION_DELETION_ORDER: readonly string[] = [
  'plans', 'turn_cards', 'attachments', 'session_artifacts',
  'spore_injections', 'session_served_items', 'prompt_context_answers', 'context_delivery_anchors',
  'tool_prompt_links', 'session_injections', 'prompt_identity_conflicts', 'extraction_acks',
  'run_reads', 'run_served_material', 'learning_sessions', 'session_title_work',
  'release_work_due', 'release_propagation_due', 'session_pack_parts', 'session_packs',
  'session_temperature', 'session_pack_rechecks', 'session_pack_failures', 'session_documents',
  'session_prompts', 'session_chunks', 'retired_objects', 'session_pages',
  'session_sealed_records', 'transcript_publication', 'publish_queue', 'session_paths',
  'session_edit_paths', 'session_turn_entries', 'session_turn_totals', 'session_path_build',
  'myco_tool_calls', 'document_owners', 'document_continuations', 'document_plan_keys',
  'document_metadata_ready', 'document_metadata_progress', 'document_group_pins', 'document_failure_contributions',
  'document_rebuild_receipts', 'publication_dependencies', 'session_lifecycle_facts', 'session_user_prompt_firsts',
  'document_locator_repair', 'archive_bundles', 'raw_archive_refs', 'registered_content_proofs',
  'storage_cleanup_queue', 'content_scan_checkpoints', 'transcript_segments', 'transcripts',
  'document_transcript_pins', 'event_refs', 'events', 'session_statistics',
  'session_attachment_counts', 'context_placements', 'document_pin_totals',
];

export const RUN_RETIREMENT_ORDER: readonly string[] = [
  'agent_run_steps', 'agent_turns', 'agent_run_events', 'agent_run_write_intents',
  'run_reads', 'run_served_material', 'spore_curation_candidates', 'spore_curation_answers',
  'agent_reports', 'agent_run_attempts',
];

export const RETIRED_TABLE_NAMES: readonly RetiredTableName[] = [
  { table: '_v2_guard_project_id_grammar', retiredAt: 2, artifact: 'skip' },
  { table: '_v2_guard_session_machine_id', retiredAt: 2, artifact: 'skip' },
  { table: '_v48_credential_rows', retiredAt: 48, artifact: 'skip' },
  { table: '_v48_guard_rows_kept', retiredAt: 48, artifact: 'skip' },
  { table: '_v5_guard_backfill_complete', retiredAt: 5, artifact: 'skip' },
  { table: '_v5_guard_credential_backfillable', retiredAt: 5, artifact: 'skip' },
  { table: '_v68_guard_retired_settings', retiredAt: 68, artifact: 'skip' },
  { table: 'step_up_authorities', retiredAt: 759, artifact: 'skip' },
];

export const EXCLUDED_TABLES: ReadonlySet<string> = new Set([
  ...TABLE_DECLARATIONS.flatMap(({ table, storage, export: disposition }) => [
    ...(disposition.kind === 'carry' ? [] : [table]),
    ...(storage?.kind === 'fts5' ? storage.shadows : []),
  ]),
  ...RETIRED_TABLE_NAMES.filter(({ artifact }) => artifact === 'skip').map(({ table }) => table),
]);

export const OBJECT_FAMILIES: readonly ObjectFamily[] = [
  {
    family: 'blob', owner: 'db/storage', prefix: '<projectId>/',
    registry: { table: 'blobs', key: ['project_id', 'key'], digest: 'key', size: 'size' }, heldBy: 'references',
    recovery: { kind: 'carry', verify: 'sha256' }, export: { kind: 'requiresRegistered' }, rewind: { kind: 'journaled' },
  },
  {
    family: 'backup', owner: 'db/storage', prefix: 'backups/',
    registry: { table: 'backups', key: ['key'], digest: 'sha256', size: 'size_bytes' }, heldBy: 'registry',
    recovery: { kind: 'carry', verify: 'sha256WhenPresent' }, export: { kind: 'notCarried', reason: 'The destination maintains its own export catalogue.' },
    rewind: { kind: 'journaled' },
  },
  {
    family: 'vectorPage', owner: 'core/embedding/vector-pages.ts', prefix: 'vector-pages/',
    registry: { table: 'embedding_vector_pages', key: ['object_key'], size: 'size' }, heldBy: 'registry',
    recovery: { kind: 'rebuild', by: 'embeddingReset', reason: 'Recovery omits vector page bytes. Native discards copied page rows, and hosted advances the embedding epoch.' },
    export: { kind: 'notCarried', reason: 'Embedding calibration on the destination writes its own vector pages.' },
    rewind: { kind: 'journaled' },
  },
  {
    family: 'restoreUpload', owner: 'core/restore-job.ts', prefix: 'restores/',
    registry: { table: 'restore_jobs', key: ['upload_key'] }, heldBy: 'registry',
    recovery: { kind: 'discard', reason: 'Recovery inventory omits in-progress restore uploads.', resets: [] },
    export: { kind: 'notCarried', reason: 'An upload belongs to the restore job that admitted it.' },
    rewind: { kind: 'journaled' },
  },
  {
    family: 'contactExport', owner: 'db/runners/contacts.ts', prefix: 'exports/legacy-worker-contacts/',
    registry: { table: 'legacy_contact_exports', key: ['object_key'], digest: 'sha256' }, heldBy: 'registry',
    recovery: { kind: 'discard', reason: 'Recovery inventory omits legacy runner contact export bytes.', resets: [] },
    export: { kind: 'notCarried', reason: 'The export registry and downloads stay with the source Deployment.' },
    rewind: { kind: 'unheld', reason: 'Legacy contact downloads lack rewind retention.' },
  },
  {
    family: 'recoveryStaging', owner: 'core/recovery-producer.ts', prefix: 'staging/',
    registry: null, heldBy: 'producer',
    recovery: { kind: 'discard', reason: 'The recovery producer owns its staging separately from the snapshot.', resets: [] },
    export: { kind: 'notCarried', reason: 'Staging files belong to their producer attempt.' },
    rewind: { kind: 'unheld', reason: 'The producer prunes staging independently of database rewind.' },
  },
];
