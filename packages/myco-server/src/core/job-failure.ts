import { CodedFailure } from './document-errors.js';

/** Why a scheduled job stopped short. Telemetry names the code; the job runs again on a later wake. */
type JobFailureCode =
  | 'content_bundle_kind_unsupported' | 'content_bundle_net_gain_invalid' | 'content_bundle_page_invalid' | 'content_bundle_provenance_mixed'
  | 'content_preparation_expired' | 'content_retained_bytes_invalid' | 'content_scan_checkpoint_invalid' | 'content_scan_source_changed'
  | 'content_source_changed' | 'embedding_model_absent' | 'object_release_failed' | 'projection_catchup_failed' | 'publication_metadata_blob_store_required'
  | 'raw_archive_policy_changed' | 'raw_archive_wall_budget_exhausted'
  | 'raw_event_archive_cursor_changed' | 'raw_event_archive_source_changed' | 'raw_event_archive_state_missing'
  | 'recovery_hold_unverified' | 'recovery_prune_refused' | 'recovery_resume_refused' | 'run_body_move_failed' | 'schedule_project_failed'
  | 'search_index_failed' | 'session_deletion_failed' | 'storage_cleanup_state_missing' | 'title_not_started';

export class JobFailure extends CodedFailure {
  constructor(readonly code: JobFailureCode) { super(code); }
}
