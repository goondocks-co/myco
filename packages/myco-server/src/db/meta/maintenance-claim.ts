/**
 * The maintenance claim as a hosted operator takes, reads and releases it. `write-fence.ts` owns the row and asserts its
 * absence inside the Deployment; this is the other side, sent through the provider's command path, which binds no
 * parameters, so every value is rendered as a quoted literal.
 *
 * A claim is taken only at the schema and lineage the update was planned for, while no runner holds a live lease and no
 * export start is reserved, and is released only by its owner at the schema the operation reached.
 */
import { reconcileServingSql, REQUEST_SCHEMA, type Identity } from '@goondocks/myco-shared/server-update';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { SQL_NOW_MS } from '../../core/run-deadline.js';
import { abortSql, refusalCode, refused } from '../kernel/refusal.js';
import { exportStartSql, operatorExportHold } from '../recovery/export-start.js';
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

const OPERATION = /^[a-z]+(?:_[a-z]+)*$/;
const MAX_INSTANT_MS = 8_640_000_000_000_000;

/** The claim a stored value records, or null where it is not one this build can read. */
export function maintenanceClaimOf(value: string): MaintenanceClaim | null {
  let claim: Partial<Record<keyof MaintenanceClaim, unknown>> | null;
  try { claim = JSON.parse(value) as typeof claim; } catch { return null; }
  if (claim === null || typeof claim !== 'object') return null;
  const { owner, operation, claimed_at } = claim;
  if (typeof owner !== 'string' || owner === '' || typeof operation !== 'string' || !OPERATION.test(operation)) return null;
  if (typeof claimed_at !== 'number' || !Number.isSafeInteger(claimed_at) || claimed_at < 0 || claimed_at > MAX_INSTANT_MS) return null;
  return { owner, operation, claimed_at };
}

/** Runs a runner still holds, by what the schema an update leaves, `fromSchema`, records about them. */
function liveRunnerLeases(fromSchema: number): string {
  if (fromSchema < LEASE_SCHEMA) return 'SELECT 1 WHERE 0';
  const owner = fromSchema < RUNNER_LEASE_SCHEMA
    ? "NULLIF(leased_by, '') IS NOT NULL"
    : "(NULLIF(leased_runner_id, '') IS NOT NULL OR NULLIF(leased_by, '') IS NOT NULL)";
  return `SELECT 1 FROM agent_runs WHERE status = '${runStatus.key.running}' AND ${owner} AND lease_expires_at > ${SQL_NOW_MS}`;
}

type ServingChange = {
  operation: 'update' | 'source' | 'rollback' | 'create';
  binding: Identity | null;
  requestId?: string;
};

function servingAdmission(owner: string, { binding, requestId }: ServingChange): string {
  const observed = binding === null ? 'NOT EXISTS (SELECT 1 FROM server_operator)' :
    `EXISTS (SELECT 1 FROM server_operator WHERE fingerprint=${literal(binding.fingerprint)} AND generation=${literal(binding.generation)}
      AND serving_version=${literal(binding.servingVersion)} AND serving_release=${literal(binding.servingRelease)})`;
  const accepted = "SELECT 1 FROM server_update_requests WHERE state='accepted'";
  return `AND ${observed} AND ${requestId === undefined ? `NOT EXISTS (${accepted})`
    : `EXISTS (${accepted} AND id=${literal(requestId)} AND attempt=${literal(owner)})`}`;
}

/** Takes the claim for an update leaving schema `fromSchema`, answering its row, or no row while something blocks it. */
export const takeClaimSql = ({ owner, fromSchema, deploymentId, admission }: { admission?: ServingChange; owner: string; fromSchema: number; deploymentId: string }): string =>
  `INSERT INTO schema_meta (key,value)
SELECT '${MAINTENANCE_CLAIM_KEY}', json_object('owner', ${literal(owner)}, 'operation', ${literal(admission?.operation ?? 'update')}, 'claimed_at', ${SQL_NOW_MS})
WHERE ${CLAIM} IS NULL AND ${STAMP} = ${literal(String(fromSchema))}
AND ${DEPLOYMENT_ID} = ${literal(deploymentId)}
${admission && fromSchema >= REQUEST_SCHEMA ? servingAdmission(owner, admission) : ''}
AND NOT EXISTS (${liveRunnerLeases(fromSchema)}) AND NOT ${EXPORT_RESERVED}
RETURNING key,value`;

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

type ClaimRelease = { owner: string; schema: number; deploymentId: string };

/** Releases `owner`'s claim at the schema its operation reached. */
const release = ({ owner, schema, deploymentId, published }: ClaimRelease & { published?: Identity }): string =>
  `DELETE FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}' AND ${ownedBy(owner)}
AND ${STAMP} = ${literal(String(schema))} AND ${DEPLOYMENT_ID} = ${literal(deploymentId)}
${published ? `AND EXISTS (SELECT 1 FROM server_operator WHERE fingerprint=${literal(published.fingerprint)} AND generation=${literal(published.generation)}
  AND serving_version=${literal(published.servingVersion)} AND serving_release=${literal(published.servingRelease)})` : ''}
RETURNING key,value`;

export const releaseClaimSql = (claim: ClaimRelease) => release(claim);

/** A failed release must roll back identity publication in the same provider transaction. */
export function publishServingBatch(held: Identity, live: Pick<Identity, 'servingVersion' | 'servingRelease'>,
  claim: ClaimRelease) {
  const { sql, values } = reconcileServingSql(held, live, claim.owner);
  return [
    { sql, params: values },
    { sql: release({ ...claim, published: { ...held, ...live } }), params: [] },
    { sql: `SELECT CASE WHEN ${CLAIM} IS NULL THEN 1 ELSE ${abortSql(CLAIM_NO_LONGER_HELD)} END AS released`, params: [] },
  ];
}

/** `sql` behind the assertion that `owner` still holds the claim: the whole request stops where it does not. */
export const claimedSql = (owner: string, sql: string): string =>
  `SELECT CASE WHEN ${ownedBy(owner)} THEN 1 ELSE ${abortSql(CLAIM_NO_LONGER_HELD)} END AS admitted;\n${sql}`;

/** Whether a store refused guarded work because its claim is gone. */
export const claimLost = (error: unknown): boolean => refused(error, CLAIM_NO_LONGER_HELD);
