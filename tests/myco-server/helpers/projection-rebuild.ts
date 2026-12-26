import type { RelationalStore } from '@myco-server-worker/core/adapters.js';

/** The derived rows a catch-up page does not overwrite, so a rebuild from nothing starts without them. */
const CLEARS = [
  ...['credential_lineages', 'storage_usage', 'release_check_due', 'release_work_due', 'release_propagation_due', 'backup_week_heads',
    'session_statistics', 'session_attachment_counts', 'project_session_days', 'context_placements', 'context_placement_days',
    'session_title_work', 'session_title_work_counts', 'runner_head', 'run_hour', 'run_finished'].map(table => `DELETE FROM ${table}`),
  'UPDATE project_session_counts SET open_sessions=0,prompts=0,tool_calls=0,attachments=0',
  'UPDATE machine_head SET latest_capture_at=NULL WHERE latest_capture_at IS NOT NULL',
];

/** Puts every projection back at the start of its catch-up, as a store whose projections were never built. */
export async function resetProjectionCatchup(db: RelationalStore): Promise<void> {
  await db.batch([`UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL,
    generation=generation+CASE WHEN done=0 AND after_key='[]' AND frontier IS NULL THEN 0 ELSE 1 END`, ...CLEARS].map(sql => db.prepare(sql)));
}
