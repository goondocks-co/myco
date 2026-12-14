/** Stored and wire values can outlive the vocabulary that wrote them. */
type UnknownWord = { kind: 'unknown'; text: string };

export function vocabulary<const T extends string>(...values: T[]) {
  const words: ReadonlySet<string> = new Set(values);
  const has = (text: unknown): text is T => typeof text === 'string' && words.has(text);
  const decode = (text: string): T | UnknownWord => has(text) ? text : { kind: 'unknown', text };
  const select = <const Flags extends Record<T, boolean>>(flags: Flags) => {
    type Selected = { [K in T]: Flags[K] extends true ? K : never }[T];
    const matches = (text: unknown): text is Selected => has(text) && flags[text];
    return Object.assign(matches, { values: Object.freeze(values.filter(matches)) });
  };
  const key = Object.fromEntries(values.map(value => [value, value])) as { readonly [K in T]: K };
  return { key: Object.freeze(key), values: Object.freeze(values), has, decode, select };
}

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
export const startedRun = runStatus.select({ pending: true, running: true, queued: false, completed: true, failed: true, skipped: false });
export const interruptedEnd = runStatus.select({ pending: false, running: false, queued: false, completed: false, failed: true, skipped: true });

const progress: Record<RunStatus, string | null> = {
  pending: 'Starting now', running: 'Running now', queued: 'Waiting to start', completed: null, failed: null, skipped: null,
};
export function runProgress(text: string): string | null {
  const status = runStatus.decode(text);
  return typeof status === 'string' ? progress[status] : status.text;
}

export const planStatus = vocabulary('active', 'in_progress', 'completed', 'abandoned');
export type PlanStatus = typeof planStatus.values[number];
export const currentPlan = planStatus.select({ active: true, in_progress: true, completed: false, abandoned: false });
export const pastPlan = planStatus.select({ active: false, in_progress: false, completed: true, abandoned: true });
export const defaultSearchPlan = planStatus.select({ active: true, in_progress: true, completed: false, abandoned: false });

const PROJECT_ID_CHARACTERS = 'A-Za-z0-9._-';
const PROJECT_ID_MAX_LENGTH = 64;
const RESERVED_PROJECT_IDS = ['.', '..'];
export const PROJECT_ID_SEGMENT = `[${PROJECT_ID_CHARACTERS}]{1,${PROJECT_ID_MAX_LENGTH}}`;
export const PROJECT_ID_PATTERN = new RegExp(`^${PROJECT_ID_SEGMENT}$`);
export const isProjectId = (id: string): boolean => PROJECT_ID_PATTERN.test(id) && !RESERVED_PROJECT_IDS.includes(id);

export const projectIdGrammar = (column: string): string =>
  `${column} NOT GLOB '*[^${PROJECT_ID_CHARACTERS}]*' AND length(${column}) BETWEEN 1 AND ${PROJECT_ID_MAX_LENGTH} AND ${column} NOT IN ('${RESERVED_PROJECT_IDS.join("', '")}')`;

export const searchRefusal = vocabulary('invalid_query', 'stopwords_only', 'cursor_expired', 'cursor_foreign');
export const settingsRefusal = vocabulary('not_deployment_tier', 'invalid_value', 'unauthorized', 'retired', 'conflict', 'unknown_capability');
export const settingsWriteRefusal = vocabulary(...settingsRefusal.values, 'malformed', 'revision_required');
export const familyRefusal = vocabulary('not_found', 'of_not_in_family', 'invalid_cursor');
export const claimRefusal = vocabulary('no_work', 'no_harness', 'at_limit', 'lost_race', 'paused');
export const contactOutcome = vocabulary('claimed', ...claimRefusal.values);
export const enrollmentCodes = {
  unknown: 'enrollment_unknown', already_used: 'enrollment_used', expired: 'enrollment_expired',
  revoked: 'enrollment_revoked', no_project: 'enrollment_no_project',
} as const;
export const joinRefusal = vocabulary(...Object.values(enrollmentCodes), 'identity_claimed');
export const connectRefusal = vocabulary('archived', 'remote_bound', 'auto_create_off');
export const maintenanceRefusal = vocabulary('unsupported', 'not_configured', 'already_running', 'not_due');
export const revokeMemberRefusal = vocabulary(
  'absent', 'already_revoked', 'last_member', 'last_admin', 'active_owner',
  'not_owner', 'system_member',
);
export const identityLinkRefusal = vocabulary('denied', 'identity_taken', 'member_linked', 'member_revoked', 'link_requires_admin');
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
export const machineWriteRefusal = vocabulary('unknown_leaf', 'invalid_value', 'absent', 'conflict');
export const runnerUpdateRefusal = vocabulary('not_found', 'disconnected', 'unsupported_channel', 'refused');
export const rotationRefusal = vocabulary('parse', 'candidate_conflict', 'revoked');
export const restoreAuthorizationRefusal = vocabulary('not_owner', 'owner_pending', 'not_admin');
