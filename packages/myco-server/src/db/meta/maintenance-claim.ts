/**
 * The maintenance claim as a hosted operator takes, reads and releases it. `write-fence.ts` owns the row and asserts its
 * absence inside the Deployment; this is the other side, sent through the provider's command path, which binds no
 * parameters, so every value is rendered as a quoted literal.
 *
 * A claim is taken only at the schema and lineage the update was planned for and while no export start is reserved. It
 * waits for the jobs runners hold, or stops them in the same request. Only its owner releases it, at the schema the
 * operation reached.
 */
import { SQL_NOW_MS } from '../../core/run-deadline.js';
import { abortSql, refusalCode, refused } from '../kernel/refusal.js';
import { heldRunSql } from '../run-statuses.js';
import { exportStartSql, operatorExportHold } from '../recovery/export-start.js';
import { JOB_STOP_SCHEMA, stopRunsSql } from '../runs/update-stop.js';
import { MAINTENANCE_CLAIM_KEY, RECOVERY_EXPORT_START_KEY, type MaintenanceClaim } from './write-fence.js';

const CLAIM_NO_LONGER_HELD = refusalCode('claim_no_longer_held');
/** The schemas that brought run leases, operator recovery holds, and leases named by runner. */
const LEASE_SCHEMA = 33;
const OPERATOR_HOLD_SCHEMA = 43;
const RUNNER_LEASE_SCHEMA = 79;

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const CLAIM = `(SELECT value FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}')`;
const DEPLOYMENT_ID = "(SELECT value FROM schema_meta WHERE key = 'deployment_id')";
const STAMP = "(SELECT value FROM schema_meta WHERE key = 'version')";
const EXPORT_RESERVED = `EXISTS (SELECT 1 FROM schema_meta WHERE key = '${RECOVERY_EXPORT_START_KEY}')`;
const ownedBy = (owner: string) => `json_extract(${CLAIM}, '$.owner') = ${literal(owner)}`;

/** The live stamp, lineage and claim in one snapshot: `value`, `claim` and `deploymentId`. */
export const MAINTENANCE_STATE_SQL = `SELECT value, ${CLAIM} AS claim, ${DEPLOYMENT_ID} AS deploymentId FROM schema_meta WHERE key = 'version'`;

/** The operation a server update names in its claim. */
const UPDATE_OPERATION = 'update';
const OPERATION = /^[a-z]+(?:_[a-z]+)*$/;
const MAX_INSTANT_MS = 8_640_000_000_000_000;

/** The claim a stored value records, or null where it is not one this build can read. */
export function maintenanceClaimOf(value: string): MaintenanceClaim | null {
  let claim: Partial<Record<keyof MaintenanceClaim, unknown>> | null;
  try { claim = JSON.parse(value) as typeof claim; } catch { return null; }
  if (claim === null || typeof claim !== 'object') return null;
  const { owner, operation, claimed_at, stopped } = claim;
  if (typeof owner !== 'string' || owner === '' || typeof operation !== 'string' || !OPERATION.test(operation)) return null;
  if (typeof claimed_at !== 'number' || !Number.isSafeInteger(claimed_at) || claimed_at < 0 || claimed_at > MAX_INSTANT_MS) return null;
  return { owner, operation, claimed_at, ...(typeof stopped === 'number' && Number.isSafeInteger(stopped) && stopped > 0 ? { stopped } : {}) };
}

/** Whether a stored claim is an update's: any other operation, or a claim this build cannot read, is not. */
export const heldForUpdate = (value: string | null): boolean => value !== null && maintenanceClaimOf(value)?.operation === UPDATE_OPERATION;

/** Runs a runner still holds, by what the schema an update leaves, `fromSchema`, records about them. */
function liveRunnerLeases(fromSchema: number): string {
  if (fromSchema < LEASE_SCHEMA) return 'SELECT 1 WHERE 0';
  return `SELECT 1 FROM agent_runs r WHERE ${heldRunSql(SQL_NOW_MS, ...fromSchema < RUNNER_LEASE_SCHEMA ? ["NULLIF(r.leased_by,'') IS NOT NULL"] : [])}`;
}

interface ClaimRequest { owner: string; fromSchema: number; deploymentId: string }
/** The claim's own write. With `stopping`, the jobs runners hold are counted in it instead of keeping it from being taken. */
const insertClaim = ({ owner, fromSchema, deploymentId }: ClaimRequest, stopping: boolean): string =>
  `INSERT INTO schema_meta (key,value)
SELECT '${MAINTENANCE_CLAIM_KEY}', json_object('owner', ${literal(owner)}, 'operation', '${UPDATE_OPERATION}', 'claimed_at', ${SQL_NOW_MS}${
    stopping ? `, 'stopped', (SELECT COUNT(*) FROM (${liveRunnerLeases(fromSchema)}))` : ''})
WHERE ${CLAIM} IS NULL AND ${STAMP} = ${literal(String(fromSchema))}
AND ${DEPLOYMENT_ID} = ${literal(deploymentId)}
AND ${stopping ? '' : `NOT EXISTS (${liveRunnerLeases(fromSchema)}) AND `}NOT ${EXPORT_RESERVED}
RETURNING key,value`;

/** Takes the claim for an update leaving schema `fromSchema`, answering its row, or no row while something blocks it. */
export const takeClaimSql = (request: ClaimRequest): string => insertClaim(request, false);

const TAKEN_AT = `json_extract(${CLAIM}, '$.claimed_at')`;
/** The stop of the jobs runners held when `owner` took the claim. It may be sent again under the claim, and does nothing without it. */
export const stopJobsUnderClaimSql = (owner: string): readonly string[] => stopRunsSql({ now: TAKEN_AT, held: heldRunSql(TAKEN_AT), when: ownedBy(owner) });
/** How many of those jobs runners still hold, as `held`. */
export const JOBS_HELD_UNDER_CLAIM_SQL = `SELECT COUNT(*) AS held FROM agent_runs r WHERE ${heldRunSql(TAKEN_AT)}`;

/**
 * Takes the claim and stops the jobs runners hold, as one request: its first statement answers the claim's row, and the
 * rest act only under a claim it took. Null at a schema that does not record what a stopped job is given back.
 */
export function takeClaimStoppingJobsSql(request: ClaimRequest): readonly string[] | null {
  if (request.fromSchema < JOB_STOP_SCHEMA) return null;
  return [insertClaim(request, true), ...stopJobsUnderClaimSql(request.owner)];
}

/** What keeps a claim from being taken: live leases, and the export reservation with who reserved it and when. */
export const claimBlockersSql = (fromSchema: number): string =>
  `SELECT (SELECT COUNT(*) FROM (${liveRunnerLeases(fromSchema)})) AS leases, reservation, attempt, reserved_at FROM (${exportStartSql.refusal})`;

/** Who reserved an export start, by the attempt it recorded. */
export function exportReservedBy(attempt: string): 'operator' | 'producer' | 'unknown' {
  if (operatorExportHold(attempt) !== null) return 'operator';
  return attempt.startsWith('producer:') ? 'producer' : 'unknown';
}

/** Clears export starts a finished operator backup left reserved, or null at a schema that has no operator holds. */
export const settleLapsedExportsSql = (fromSchema: number): string | null => fromSchema >= OPERATOR_HOLD_SCHEMA ? exportStartSql.releaseLapsedOperator : null;

/** Releases `owner`'s claim at the schema its operation reached. */
export const releaseClaimSql = ({ owner, schema, deploymentId }: { owner: string; schema: number; deploymentId: string }): string =>
  `DELETE FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}' AND ${ownedBy(owner)}
AND ${STAMP} = ${literal(String(schema))} AND ${DEPLOYMENT_ID} = ${literal(deploymentId)}
RETURNING key,value`;

/** `sql` behind the assertion that `owner` still holds the claim: the whole request stops where it does not. */
export const claimedSql = (owner: string, sql: string): string =>
  `SELECT CASE WHEN ${ownedBy(owner)} THEN 1 ELSE ${abortSql(CLAIM_NO_LONGER_HELD)} END AS admitted;\n${sql}`;

/** Whether a store refused guarded work because its claim is gone. */
export const claimLost = (error: unknown): boolean => refused(error, CLAIM_NO_LONGER_HELD);
