import { vocabulary } from './member-protocol.js';

export const runStatus = vocabulary('pending', 'running', 'queued', 'completed', 'failed', 'skipped');
export type RunStatus = typeof runStatus.values[number];
export const liveRun = runStatus.select({ pending: true, running: true, queued: false, completed: false, failed: false, skipped: false });
export const inFlightRun = runStatus.select({ pending: true, running: true, queued: true, completed: false, failed: false, skipped: false });
export const unclaimedRun = runStatus.select({ pending: true, running: false, queued: true, completed: false, failed: false, skipped: false });
export const terminalRun = runStatus.select({ pending: false, running: false, queued: false, completed: true, failed: true, skipped: true });
export const finishedRun = runStatus.select({ pending: false, running: false, queued: false, completed: true, failed: true, skipped: false });
export const refreshRun = runStatus.select({ pending: true, running: true, queued: true, completed: false, failed: false, skipped: false });
export const cancellableRun = runStatus.select({ pending: true, running: true, queued: true, completed: false, failed: false, skipped: false });
export type FinishedRunStatus = typeof finishedRun.values[number];
export const interruptedEnd = runStatus.select({ pending: false, running: false, queued: false, completed: false, failed: true, skipped: true });

const progress: Record<RunStatus, string | null> = {
  pending: 'Starting now', running: 'Running now', queued: 'Waiting to start', completed: null, failed: null, skipped: null,
};
export function runProgress(text: string): string | null {
  const status = runStatus.decode(text);
  return typeof status === 'string' ? progress[status] : status.text;
}

export const settingsRefusal = vocabulary('not_deployment_tier', 'invalid_value', 'unauthorized', 'retired', 'conflict', 'unknown_capability');
export const settingsWriteRefusal = vocabulary(...settingsRefusal.values, 'malformed', 'revision_required');
export const familyRefusal = vocabulary('not_found', 'of_not_in_family', 'invalid_cursor');
export const claimRefusal = vocabulary('no_work', 'no_harness', 'at_limit', 'lost_race', 'paused');
export const contactOutcome = vocabulary('claimed', ...claimRefusal.values);
export const connectRefusal = vocabulary('archived', 'remote_bound', 'auto_create_off', 'repository_held');
/** What anyone is told when the Deployment holds as many Projects as it may. */
export const PROJECT_LIMIT_REACHED = 'This server is at its Project limit.';
export const maintenanceRefusal = vocabulary('unsupported', 'not_configured', 'already_running', 'not_due');
export const revokeMemberRefusal = vocabulary(
  'absent', 'already_revoked', 'last_member', 'last_admin', 'active_owner',
  'not_owner', 'system_member', 'revision_conflict',
);
export const identityLinkRefusal = vocabulary('denied', 'identity_taken', 'account_removed', 'member_linked', 'member_revoked', 'link_requires_admin');
export const grantRefusal = vocabulary('revoked', 'expired');
export const dispatchRefusal = vocabulary(
  'harness_unavailable', 'unknown_task', 'unknown_project', 'repository_missing', 'repository_unavailable',
  'no_instruction', 'not_landed', 'no_provider', 'capability_off',
);
export const producerRefusal = vocabulary(
  'provider_unavailable', 'provider_refused', 'provider_unexpected', 'export_failed', 'export_not_offered',
  'export_unparsable', 'export_stalled', 'export_unanswered', 'export_unsettled', 'export_start_reserved',
  'artifact_refused', 'artifact_cancelled', 'backup_disabled', 'download_unranged', 'download_changed',
  'download_lost', 'staging_unreconciled', 'staging_changed', 'inventory_disagrees', 'inventory_unreadable',
  'inventory_oversize', 'inventory_changed', 'object_missing', 'object_changed', 'copy_stalled',
  'staging_incomplete', 'schema_disagrees', 'producer_stalled', 'internal',
);
export const inventoryRefusal = vocabulary(
  'object_changed', 'export_unparsable', 'inventory_disagrees', 'inventory_unreadable', 'export_stalled',
  'inventory_oversize',
);
export const agentSignInRefusal = vocabulary('invalid_sign_in', 'credential_unavailable', 'conflict');
export const machineWriteRefusal = vocabulary('unknown_leaf', 'invalid_value', 'absent', 'conflict');
export const runnerUpdateRefusal = vocabulary('not_found', 'disconnected', 'unsupported_channel', 'refused');
export const rotationRefusal = vocabulary('parse', 'candidate_conflict', 'revoked');

/** Which part of an invocation's allowance had no room for its next operation. */
export const contentLimit = vocabulary(
  'content_wall_budget_exhausted', 'content_call_budget_exhausted', 'content_statement_budget_exhausted', 'content_blob_budget_exhausted',
);
export type ContentLimit = typeof contentLimit.values[number];
/** Why a pass over a stored body indexed nothing: the store holds no such object, or its bytes could not be read as text. */
export const searchBlobFailure = vocabulary('blob_missing', 'blob_unreadable');
export type SearchBlobFailure = typeof searchBlobFailure.values[number];
/** Why an embedding choice has no provider: nothing usable is set up, or a stored key this server holds cannot be read. */
export const embeddingAbsence = vocabulary('not_configured', 'key_unreadable');
export type EmbeddingAbsence = typeof embeddingAbsence.values[number];
/** Why automatic recovery starts nothing now. */
export const recoveryIdle = vocabulary(
  'backup_unsupported', 'backup_off', 'backup_not_ready', 'backup_export_credential_missing', 'backup_in_progress',
  'manual_backup_in_progress', 'manual_backup_unreadable',
);
export type RecoveryIdle = typeof recoveryIdle.values[number];

/** What the system says of a process this user started: running, gone, or not answered. */
export const processPresence = vocabulary('present', 'absent', 'cannot_tell');
export type ProcessPresence = typeof processPresence.values[number];

export const membershipRefusal = vocabulary(
  'not_admin', 'self_only', 'target_not_live_person', 'project_missing', 'project_archived',
  'project_exists', 'project_creation_refused', 'stale_revision', 'wrong_start_revision', 'membership_counter_mismatch',
);
/** Why a person could not be added to a project. */
export const projectMemberRefusal = vocabulary(
  'bad_request', 'not_found', 'member_revoked', 'member_is_runtime', 'project_archived', 'member_changed', 'revision_conflict',
);
export type ProjectMemberRefusal = typeof projectMemberRefusal.values[number];
/** What the server, the dashboard and the command line each say of one. */
export const PROJECT_MEMBER_REFUSALS: Readonly<Record<ProjectMemberRefusal, string>> = {
  bad_request: 'This request takes no fields: send {}.',
  not_found: 'That project or person is not on this server.',
  member_revoked: 'This person was removed from the server, so they can’t be added to a project.',
  member_is_runtime: 'That is Myco’s own account, not a person.',
  project_archived: 'This project is archived, so nobody can be added. Unarchive it first, then add them.',
  member_changed: 'This person’s role or access changed while you were adding them. Nothing was added. Review them and try again.',
  revision_conflict: 'This person’s projects changed at the same moment. Nothing was added. Try again.',
};
/** The dashboard's words where the server answers only that something is not there: the project, the person or the viewer's own access. */
export const PROJECT_MEMBER_GONE = 'Nothing was added. The project or the person is no longer here, or your own access changed. Try again.';
/** Why nobody was taken out of a project, whether an administrator asked or the person themselves. */
export const projectExitRefusal = vocabulary('bad_request', 'not_admin', 'not_found', 'member_revoked', 'member_is_runtime', 'member_changed', 'revision_conflict');
export type ProjectExitRefusal = typeof projectExitRefusal.values[number];
/** What the server and the dashboard each say of one. */
export const PROJECT_EXIT_REFUSALS: Readonly<Record<ProjectExitRefusal, string>> = {
  bad_request: 'Say which membership to end: send its startRevision, as the list of people or projects gives it, and nothing else.',
  not_admin: 'Only an admin can take someone else out of a project. Nothing changed.',
  not_found: 'Nothing changed. The project or the person is no longer here, or your own access changed. Close this and look again.',
  member_revoked: 'This person was removed from the server, so they already see no project. Nothing changed.',
  member_is_runtime: PROJECT_MEMBER_REFUSALS.member_is_runtime,
  member_changed: 'This person’s role or access changed at the same moment. Nothing else changed. Close this and look again.',
  revision_conflict: 'Who is in which project changed after you opened this. Nothing was ended. Close this and look again before you decide.',
};
/** Said to whoever dismisses a placement that is no longer the one that stands. */
export const PLACEMENT_CHANGED = 'A new placement started. Review it before dismissing.';
/** Said to whoever would make an administrator a plain member before everybody's projects are known. */
export const PLACEMENT_UNFINISHED = 'Myco is still placing people in projects, so nobody can be made a member yet. Nothing changed. Try again when that is done.';
export const membershipVia = vocabulary('create', 'invite', 'add', 'request', 'upgrade', 'leave', 'remove');
export const membershipStart = membershipVia.select({
  create: true, invite: true, add: true, request: true, upgrade: true, leave: false, remove: false,
});
export type MembershipVia = typeof membershipVia.values[number];
export const membershipKind = vocabulary('start', 'end');
export type MembershipKind = typeof membershipKind.values[number];
export const enrollmentPurpose = vocabulary('invite', 'device', 'bootstrap', 'sandbox');
export type EnrollmentPurpose = typeof enrollmentPurpose.values[number];
/** What a credential was issued for: a person's own machine, a sandbox bound to one Project, or one agent run. */
export const credentialPurpose = vocabulary('person', 'sandbox', 'run');
export type CredentialPurpose = typeof credentialPurpose.values[number];
export const membershipUpgradePhase = vocabulary('fresh', 'pending', 'running', 'complete');
export const membershipUpgradeSource = vocabulary('sessions', 'spores', 'plans', 'machine_settings', 'project_remotes', 'member_credentials', 'enrollment_authorities');
export const membershipUpgradeRefusal = vocabulary('membership_claim_lost', 'membership_page_changed');

/** The hosted plans a server's database can be on, as the administrator states them. */
export const storagePlan = vocabulary('free', 'paid');
export type StoragePlan = typeof storagePlan.values[number];
/** The kinds of record the database's space is told in. */
export const storageKind = vocabulary('capture', 'conversations', 'files', 'knowledge', 'search', 'work', 'other');
export type StorageKind = typeof storageKind.values[number];
/** Why a storage figure is not known. */
export const storageUnknown = vocabulary(
  'not_recorded_yet', 'sample_unfinished', 'size_not_reported', 'plan_not_stated', 'disk_not_readable', 'history_too_short', 'not_growing', 'years_away', 'usage_not_readable',
);
export type StorageUnknown = typeof storageUnknown.values[number];

/** What a person notices while one of the server's own jobs keeps failing. */
export const jobArea = vocabulary(
  'conversations', 'titles', 'learning', 'search', 'work', 'figures', 'cleanup', 'deletion', 'access', 'backups', 'checks', 'releases',
);
export type JobArea = typeof jobArea.values[number];

/** The decision model providers, in the order they are tried. */
export const decisionProvider = vocabulary('jev', 'clef');
export type DecisionProvider = typeof decisionProvider.values[number];
/** Each named question a decision model is asked. */
export const decisionUse = vocabulary('prompt_notes', 'search_order', 'same_lesson');
export type DecisionUse = typeof decisionUse.values[number];
/** What a person says of one decision. */
export const decisionVerdict = vocabulary('right', 'wrong');
export type DecisionVerdict = typeof decisionVerdict.values[number];
/** Why a provider that was set up is not asked now. */
export const decisionHold = vocabulary('removed', 'refused', 'not_api_key', 'unreadable', 'rate_limited', 'quota', 'unreachable', 'failed');
export type DecisionHold = typeof decisionHold.values[number];
/** The holds a server records; the others are read from the stored keys each time. */
export const recordedDecisionHold = decisionHold.select({
  removed: true, refused: true, not_api_key: false, unreadable: false, rate_limited: true, quota: true, unreachable: true, failed: true,
});
export type RecordedDecisionHold = typeof recordedDecisionHold.values[number];
/** The holds an admin can end by changing a stored key. */
export const keyDecisionHold = decisionHold.select({
  removed: true, refused: true, not_api_key: true, unreadable: true, rate_limited: false, quota: false, unreachable: false, failed: false,
});
/** Where one provider stands: the one asked now, the next in line, held, without its key, or not available on this server. */
export const decisionStanding = vocabulary('answering', 'next', 'held', 'no_key', 'not_offered');
export type DecisionStanding = typeof decisionStanding.values[number];
/** Why a question was refused before anything was sent. */
export const decisionRefusal = vocabulary('no_items', 'too_many_items', 'empty_text', 'too_long');
export type DecisionRefusal = typeof decisionRefusal.values[number];
/** Why a question got no answer. */
export const decisionUnanswered = vocabulary('switched_off', 'no_provider', 'store_unreadable', 'provider_failed', 'input_refused');
export type DecisionUnanswered = typeof decisionUnanswered.values[number];

/** Why an erase of a spore was refused; nothing was erased. */
export const sporeEraseRefusal = vocabulary('spore_not_found', 'spore_changed', 'not_admin', 'id_required', 'revision_required');
export type SporeEraseRefusal = typeof sporeEraseRefusal.values[number];
/** What can still hold an erased spore's text. */
export const sporeEraseKept = vocabulary('merged_spores', 'decision_reasons', 'source_session', 'run_records', 'backups');
export type SporeEraseKept = typeof sporeEraseKept.values[number];
