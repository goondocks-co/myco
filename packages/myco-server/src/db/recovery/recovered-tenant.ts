import { IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
/**
 * What a recovered store sheds before it serves: pending device decisions, the runner reports and the recorded sizes the copy carried and,
 * for a fork, the Deployment identity, every live authority and every run still in flight.
 */
import { orderedRecoveryWrites } from '../table-declarations.js';
import { write, type Bound } from '../index.js';
import { MAINTENANCE_CLAIM_KEY, RECOVERY_EXPORT_START_KEY } from '../meta/write-fence.js';
import { endLiveTelemetryKeys } from '../telemetry/keys.js';

const expireDeviceRequests = write<[now: number]>({ name: 'recovery.expireCarriedDeviceRequests', sql:
  'UPDATE device_requests SET expires_at = ?1 WHERE decision IS NULL AND expires_at > ?1' });
const clearCarriedState = orderedRecoveryWrites('carriedState').map(({ table }) => write<[]>({ name: `recovery.dropCarried${table.split('_').map(word => `${word[0]!.toUpperCase()}${word.slice(1)}`).join('')}`,
  sql: `DELETE FROM ${table}` }));

/**
 * The source's holds are not the copy's: a backup's export carries its own start reservation, and a recovery point
 * taken under a maintenance claim carries the claim. Kept, the first would refuse every later backup and update of the
 * recovered Deployment and the second every write, with no owner left to release either.
 */
const releaseSourceHolds = write<[]>({ name: 'recovery.releaseCarriedMaintenance', sql:
  `DELETE FROM schema_meta WHERE key IN ('${MAINTENANCE_CLAIM_KEY}', '${RECOVERY_EXPORT_START_KEY}')` });

/**
 * A pending sign-in or runner registration no longer admits a decision, runners report again, the
 * database's own sizes are recorded afresh, and the source's maintenance claim and export start reservation are released.
 */
export function carriedStateStatements(now: number): Bound<never, 'write'>[] {
  return [expireDeviceRequests.bind(now), ...clearCarriedState.map(statement => statement.bind()), releaseSourceHolds.bind()];
}

const rotateIdentity = write<[identity: string, original: string]>({ name: 'recovery.rotateDeploymentIdentity', sql:
  "UPDATE schema_meta SET value = ?1 WHERE key = 'deployment_id' AND value = ?2" });
const revokeAuthorities = orderedRecoveryWrites('forkTenant').map(({ table }) => write<[now: number]>({
  name: `recovery.revokeCopied${table.split('_').map(word => `${word[0]!.toUpperCase()}${word.slice(1)}`).join('')}`,
  sql: `UPDATE ${table} SET revoked_at = ?1 WHERE revoked_at IS NULL` }));
const failCopiedRuns = write<[now: number]>({ name: 'recovery.failCopiedRuns', sql:
  `UPDATE agent_runs SET status = '${runStatus.key.failed}', completed_at = ?1, error = 'Deployment fork ended the copied run',
      lease_expires_at = NULL, resumable = 0 WHERE ${IN_FLIGHT_RUN_STATUSES}` });

/** A different Deployment has not completed Get started: the source's completion stays with the source. */
const clearSetupCompletion = write<[]>({ name: 'recovery.clearCopiedSetupCompletion', sql:
  'UPDATE deployment_ownership SET setup_completed_at = NULL WHERE id = 1' });

/** A fork takes a new identity, sheds the carried state, retires every copied live authority and ends every copied run. */
export function forkTenantStatements(identity: string, original: string, now: number): Bound<never, 'write'>[] {
  return [rotateIdentity.bind(identity, original), ...carriedStateStatements(now),
    ...revokeAuthorities.map(statement => statement.bind(now)), ...endLiveTelemetryKeys(now, null), failCopiedRuns.bind(now), clearSetupCompletion.bind()];
}
