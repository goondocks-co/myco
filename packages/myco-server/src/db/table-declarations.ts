import { RETIRED_BACKUP_TABLES } from '@goondocks/myco-shared/backup-words';
import { NEXT_RETIRE_WORKER_TABLES } from './schema-vNEXT-retire-worker-tables.js';
import { NEXT_RETIRE_TELEMETRY_REPORTS } from './schema-vNEXT-retire-telemetry-reports.js';
import { ACTIVITY_TABLES } from './activity/table-declarations.js';
import { AGENTS_TABLES } from './agents/table-declarations.js';
import { CANOPY_TABLES } from './canopy/table-declarations.js';
import { CAPTURE_TABLES } from './capture/table-declarations.js';
import { CONTEXT_TABLES } from './context/table-declarations.js';
import { DECISION_TABLES } from './decision/table-declarations.js';
import { DOCUMENTS_TABLES } from './documents/table-declarations.js';
import { EMBEDDINGS_TABLES } from './embeddings/table-declarations.js';
import { EVENTS_TABLES } from './events/table-declarations.js';
import { GITHUB_APP_TABLES } from './github-app/table-declarations.js';
import { IDENTITY_TABLES } from './identity/table-declarations.js';
import { INSIGHTS_TABLES } from './insights/table-declarations.js';
import { LEARNING_TABLES } from './learning/table-declarations.js';
import { MAINTENANCE_TABLES } from './maintenance/table-declarations.js';
import { META_TABLES } from './meta/table-declarations.js';
import { PLANS_TABLES } from './plans/table-declarations.js';
import { PROJECTIONS_TABLES } from './projections/table-declarations.js';
import { RAW_TABLES } from './raw/table-declarations.js';
import { RECOVERY_TABLES } from './recovery/table-declarations.js';
import { RELEASE_TABLES } from './release/table-declarations.js';
import { RUNNERS_TABLES } from './runners/table-declarations.js';
import { RUNS_TABLES } from './runs/table-declarations.js';
import { RETIRED_SEARCH_TABLES, SEARCH_RETIREMENT_STEPS } from './schema-steps-search-retirement.js';
import { DROPPED_CONTENT_TABLES, DROP_CONTENT_SCHEMA_STEPS } from './schema-v265.js';
import { SEARCH_TABLES } from './search/table-declarations.js';
import { SESSIONS_TABLES } from './sessions/table-declarations.js';
import { SERVER_UPDATE_TABLES } from './server-updates/table-declarations.js';
import { SETTINGS_TABLES } from './settings/table-declarations.js';
import { SPORES_TABLES } from './spores/table-declarations.js';
import { STORAGE_TABLES } from './storage/table-declarations.js';
import { TELEMETRY_TABLES } from './telemetry/table-declarations.js';
import type { ExportApply, OrderedRecoveryWrite, RecoveryTransform, RetiredTableName, TableDeclaration } from './table-declaration.js';

export const TABLE_DECLARATIONS: readonly TableDeclaration[] = [
  ...ACTIVITY_TABLES,
  ...AGENTS_TABLES,
  ...CANOPY_TABLES,
  ...CAPTURE_TABLES,
  ...CONTEXT_TABLES,
  ...DECISION_TABLES,
  ...DOCUMENTS_TABLES,
  ...EMBEDDINGS_TABLES,
  ...EVENTS_TABLES,
  ...GITHUB_APP_TABLES,
  ...IDENTITY_TABLES,
  ...INSIGHTS_TABLES,
  ...LEARNING_TABLES,
  ...MAINTENANCE_TABLES,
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
  ...SERVER_UPDATE_TABLES,
  ...SETTINGS_TABLES,
  ...SPORES_TABLES,
  ...STORAGE_TABLES,
  ...TELEMETRY_TABLES,
];

export const EXPORT_APPLY: ReadonlyMap<string, ExportApply> = new Map<string, ExportApply>(TABLE_DECLARATIONS.flatMap(({ table, export: disposition }) =>
  disposition.kind === 'carry' ? [[table, disposition.apply]] : []));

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
  'run_retirements', 'project_repository_disconnects',
  'project_membership_history', 'project_memberships',
];

const sessionDeletionOrder = [
  'plans', 'turn_cards', 'attachments', 'session_artifacts',
  'spore_injections', 'session_served_items', 'prompt_context_answers', 'context_delivery_anchors',
  'tool_prompt_links', 'session_injections', 'prompt_identity_conflicts', 'extraction_acks',
  'run_reads', 'run_served_material', 'learning_sessions', 'session_title_work',
  'release_work_due', 'release_propagation_due', 'knowledge_git_provenance', 'transcript_reread_jobs', 'session_pack_parts', 'session_packs',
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
] as const;
export type SessionDeletionTable = typeof sessionDeletionOrder[number];
export const SESSION_DELETION_ORDER: readonly string[] = [
  'agent_reports', 'agent_runs', 'run_subject_interruptions', 'knowledge_release_state',
  ...sessionDeletionOrder, 'work_run_contribution',
];

const conversionClears = new Set(TABLE_DECLARATIONS.filter(({ export: disposition }) => disposition.conversion === 'clear').map(({ table }) => table));
export const CONVERSION_CLEAR_TABLES: readonly string[] = SESSION_DELETION_ORDER.filter(table => conversionClears.has(table));

export const RUN_RETIREMENT_ORDER: readonly string[] = [
  'agent_run_steps', 'agent_turns', 'agent_run_events', 'agent_run_write_intents',
  'run_reads', 'run_served_material', 'spore_curation_candidates', 'spore_curation_answers',
  'agent_reports', 'agent_run_attempts',
];

type DroppedContentTable = (typeof DROPPED_CONTENT_TABLES)[number];
const RETIRED_CONTENT_DISPOSITIONS: Readonly<Partial<Record<DroppedContentTable, 'refuse'>>> = {
  prompt_batches: 'refuse',
  responses: 'refuse',
  tool_calls: 'refuse',
  fact_classes: 'refuse',
  transcript_parser_state_chunks: 'refuse',
  prompt_key_owners: 'refuse',
};

const retiredInputVersions = new Map([...DROP_CONTENT_SCHEMA_STEPS, ...SEARCH_RETIREMENT_STEPS]
  .flatMap(({ version, retires }) => (retires ?? []).flatMap(({ kind, name }) =>
    kind === 'table' ? [[name, version] as const] : [])));

function retiredInput(table: string, artifact: 'refuse' | 'skip'): RetiredTableName {
  const retiredAt = retiredInputVersions.get(table);
  if (retiredAt === undefined) throw new Error(`No schema step retires artifact table ${table}.`);
  return { table, retiredAt, artifact };
}

const RETIRED_INPUT_NAMES = [
  ...DROPPED_CONTENT_TABLES.map(table => retiredInput(table, RETIRED_CONTENT_DISPOSITIONS[table] ?? 'skip')),
  ...RETIRED_SEARCH_TABLES.map(table => retiredInput(table, 'skip')),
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
  { table: 'worker_contacts', retiredAt: NEXT_RETIRE_WORKER_TABLES, artifact: 'skip' },
  { table: 'worker_model_catalogs', retiredAt: NEXT_RETIRE_WORKER_TABLES, artifact: 'skip' },
  { table: 'telemetry_lineage_reports', retiredAt: NEXT_RETIRE_TELEMETRY_REPORTS, artifact: 'skip' },
  ...RETIRED_INPUT_NAMES,
  ...[...RETIRED_BACKUP_TABLES].map(([table, { version }]): RetiredTableName =>
    ({ table, retiredAt: version, artifact: 'report' })),
];

export const RETIRED_FORMAT_TABLES: readonly string[] = RETIRED_TABLE_NAMES
  .filter(({ artifact }) => artifact === 'refuse').map(({ table }) => table);

const retiredInputRoots = RETIRED_INPUT_NAMES.map(({ table }) => table);
export const RETIRED_FTS_SHADOWS: ReadonlySet<string> = new Set(retiredInputRoots.filter(table => table.endsWith('_fts'))
  .flatMap(table => ['_data', '_idx', '_docsize', '_config'].map(suffix => table + suffix)));

// Refused roots also belong to the historical input set. Import checks for refused rows before skipping.
export const RETIRED_INPUT_TABLES: ReadonlySet<string> = new Set([
  ...retiredInputRoots,
  ...RETIRED_FTS_SHADOWS,
]);

export const RETIRED_TABLES: ReadonlyMap<string, number> = new Map(RETIRED_TABLE_NAMES
  .filter(({ artifact }) => artifact === 'report').map(({ table, retiredAt }) => [table, retiredAt]));

export const EXCLUDED_TABLES: ReadonlySet<string> = new Set([
  ...TABLE_DECLARATIONS.flatMap(({ table, storage, export: disposition }) => [
    ...(disposition.kind === 'carry' ? [] : [table]),
    ...(storage?.kind === 'fts5' ? storage.shadows : []),
  ]),
  ...RETIRED_TABLE_NAMES.filter(({ table, artifact }) => artifact === 'skip' && !RETIRED_INPUT_TABLES.has(table))
    .map(({ table }) => table),
]);

/** The recovery batch executes these writes in declared order. */
export function orderedRecoveryWrites<Step extends OrderedRecoveryWrite['step']>(
  step: Step,
): { table: string; transform: Extract<OrderedRecoveryWrite, { step: Step }> }[] {
  return TABLE_DECLARATIONS.flatMap(({ table, recovery }) =>
    (recovery?.transforms ?? [])
      .filter((transform): transform is RecoveryTransform & Extract<OrderedRecoveryWrite, { step: Step }> =>
        transform.step === step && 'order' in transform)
      .map((transform) => ({ table, transform })),
  ).sort((left, right) => left.transform.order - right.transform.order);
}
