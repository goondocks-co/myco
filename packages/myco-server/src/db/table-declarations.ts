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
import { LINEAGE_TABLES } from './lineage/table-declarations.js';
import { MAINTENANCE_TABLES } from './maintenance/table-declarations.js';
import { META_TABLES } from './meta/table-declarations.js';
import { PLANS_TABLES } from './plans/table-declarations.js';
import { PLUGIN_TABLES } from './plugins/table-declarations.js';
import { PROJECTIONS_TABLES } from './projections/table-declarations.js';
import { RAW_TABLES } from './raw/table-declarations.js';
import { RECOVERY_TABLES } from './recovery/table-declarations.js';
import { RELEASE_TABLES } from './release/table-declarations.js';
import { RUNNERS_TABLES } from './runners/table-declarations.js';
import { RUNS_TABLES } from './runs/table-declarations.js';
import { SEARCH_TABLES } from './search/table-declarations.js';
import { SESSIONS_TABLES } from './sessions/table-declarations.js';
import { SERVER_UPDATE_TABLES } from './server-updates/table-declarations.js';
import { SETTINGS_TABLES } from './settings/table-declarations.js';
import { SIGNALS_TABLES } from './signals/table-declarations.js';
import { SPORES_TABLES } from './spores/table-declarations.js';
import { STORAGE_TABLES } from './storage/table-declarations.js';
import { TELEMETRY_TABLES } from './telemetry/table-declarations.js';
import type { OrderedRecoveryWrite, RecoveryTransform, TableDeclaration } from './table-declaration.js';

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
  ...LINEAGE_TABLES,
  ...MAINTENANCE_TABLES,
  ...META_TABLES,
  ...PLANS_TABLES,
  ...PLUGIN_TABLES,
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
  ...SIGNALS_TABLES,
  ...SPORES_TABLES,
  ...STORAGE_TABLES,
  ...TELEMETRY_TABLES,
];

export const SESSION_DELETION_ORDER: readonly string[] = [
  'agent_reports', 'agent_runs', 'run_subject_interruptions', 'knowledge_release_state',
  'plans', 'turn_cards', 'attachments', 'session_artifacts', 'session_evidence',
  'spore_injections', 'session_served_items', 'prompt_context_answers', 'context_delivery_anchors',
  'tool_prompt_links', 'session_injections', 'prompt_identity_conflicts', 'extraction_acks',
  'run_reads', 'run_served_material', 'learning_sessions', 'session_title_work',
  'release_work_due', 'release_propagation_due', 'knowledge_git_provenance', 'transcript_reread_jobs', 'session_pack_parts', 'session_packs',
  'session_temperature', 'session_pack_rechecks', 'session_pack_failures', 'session_documents',
  'session_prompts', 'session_tool_turns', 'session_chunks', 'retired_objects', 'session_pages',
  'session_sealed_records', 'transcript_publication', 'publish_queue', 'session_paths',
  'session_edit_paths', 'session_turn_entries', 'session_turn_totals', 'session_path_build',
  'myco_tool_calls', 'document_owners', 'document_continuations', 'document_plan_keys',
  'document_metadata_ready', 'document_metadata_progress', 'document_group_pins', 'document_failure_contributions',
  'document_rebuild_receipts', 'publication_dependencies', 'session_lifecycle_facts', 'session_user_prompt_firsts',
  'document_locator_repair', 'archive_bundles', 'raw_archive_refs', 'registered_content_proofs',
  'storage_cleanup_queue', 'content_scan_checkpoints', 'transcript_segments', 'transcripts',
  'document_transcript_pins', 'event_refs', 'events', 'session_statistics',
  'session_attachment_counts', 'context_placements', 'document_pin_totals',
  'work_run_contribution',
];

export const RUN_RETIREMENT_ORDER: readonly string[] = [
  'agent_run_steps', 'agent_turns', 'agent_run_events', 'agent_run_write_intents',
  'run_reads', 'run_served_material', 'spore_curation_candidates', 'spore_curation_answers',
  'agent_reports', 'agent_run_attempts',
];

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
