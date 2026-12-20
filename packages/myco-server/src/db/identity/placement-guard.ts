import { membershipUpgradePhase, membershipUpgradeRefusal } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, first, read, refusalCode, refused, write, type Bound, type RefusalCode } from '../index.js';
import { maintenanceClaimOf } from '../meta/maintenance-claim.js';
import { MAINTENANCE_CLAIM_KEY, type MaintenanceClaim } from '../meta/write-fence.js';
import { RESTORE_JOB_MOVED, RESTORE_RUNNING_SQL, restoreJobAt } from '../recovery/restore-jobs.js';

const phase = membershipUpgradePhase.key;
const CLAIM_LOST = refusalCode(membershipUpgradeRefusal.key.membership_claim_lost);

/** What a placement runs under. Every batch it sends commits only while `held` holds. */
export interface PlacementGuard {
  /** Names the operation whose placement this is. */
  readonly holder: readonly (string | number)[];
  /** When that operation began, which dates everything the placement writes. */
  readonly at: number;
  readonly held: () => Bound;
  readonly lost: RefusalCode;
  /** Runs in the commit that completes the placement, and changes nothing in any other. */
  readonly release?: Bound;
}

const ownClaim = `key='${MAINTENANCE_CLAIM_KEY}' AND ?1<>'' AND json_extract(value,'$.owner')=?1
  AND json_extract(value,'$.operation')=?2 AND json_extract(value,'$.claimed_at')=?3`;
type Claim = [owner: string, operation: string, at: number];
const claimed = assertion<Claim>({ name: 'placement.claim', refusal: CLAIM_LOST, when: `EXISTS (SELECT 1 FROM schema_meta WHERE ${ownClaim})` });
const releaseClaim = write<Claim>({ name: 'placement.releaseClaim',
  sql: `DELETE FROM schema_meta WHERE ${ownClaim} AND EXISTS (SELECT 1 FROM project_membership_upgrade WHERE id=1 AND phase='${phase.complete}')` });

/** An update's maintenance claim. `releases` is for an operation that took the claim for the placement alone. */
export function claimGuard(claim: MaintenanceClaim, options: { releases?: boolean } = {}): PlacementGuard {
  const named: Claim = [claim.owner, claim.operation, claim.claimed_at];
  return { holder: named, at: claim.claimed_at, lost: CLAIM_LOST, held: () => claimed.bind(...named),
    ...(options.releases ? { release: releaseClaim.bind(...named) } : {}) };
}

export const claimLost = (error: unknown): boolean => refused(error, CLAIM_LOST);

/** A restore's own row, at the revision its pass last left it. */
export function restoreGuard(job: () => { id: string; revision: number }, at: number): PlacementGuard {
  return { holder: ['restore', job().id], at, lost: RESTORE_JOB_MOVED, held: () => { const { id, revision } = job(); return restoreJobAt.bind(id, revision); } };
}

/**
 * A placement is under way: an update's until it completes, a restore's while a restore runs. A restore that ended part
 * way leaves its record behind, and that record holds nothing up.
 */
const PLACING = `EXISTS (SELECT 1 FROM project_membership_upgrade u WHERE u.id=1 AND u.phase='${phase.running}'
  AND (u.restore_digest IS NULL OR ${RESTORE_RUNNING_SQL}))`;
const placing = read<[], { placing: number }>({ name: 'placement.placing', sql: `SELECT ${PLACING} AS placing` });
export const isPlacing = async (db: RelationalStore): Promise<boolean> => (await first(db, placing.bind()))?.placing === 1;

export const PLACEMENT_UNFINISHED = refusalCode('placement_unfinished');
/** For a commit that would take away what the placement under way may be about to give. */
export const nobodyBeingPlaced = assertion<[]>({ name: 'placement.settled', refusal: PLACEMENT_UNFINISHED, when: `NOT ${PLACING}` });

/** One row, `unplaced`: 1 while an update still has to place this store's people. */
export const UNPLACED_SQL = `SELECT EXISTS (SELECT 1 FROM project_membership_upgrade WHERE id=1
    AND (phase='${phase.pending}' OR (phase='${phase.running}' AND restore_digest IS NULL))) AS unplaced`;
const unplaced = read<[], { unplaced: number }>({ name: 'placement.unplaced', sql: UNPLACED_SQL });
/** Whether an update still has to place this store's people. A restore places its own while the server serves. */
export const needsPlacement = async (db: RelationalStore): Promise<boolean> => (await first(db, unplaced.bind()))?.unplaced === 1;

const takeClaim = write<[claim: string]>({ name: 'placement.takeClaim',
  sql: `INSERT INTO schema_meta(key,value) VALUES ('${MAINTENANCE_CLAIM_KEY}',?1) ON CONFLICT(key) DO NOTHING` });
const heldClaim = read<[], { value: string }>({ name: 'placement.heldClaim', sql: `SELECT value FROM schema_meta WHERE key='${MAINTENANCE_CLAIM_KEY}'` });
/** What a claim taken for a placement alone calls itself. */
export const PLACEMENT_OPERATION = 'placement';
/** Takes the claim for a placement alone, or finds the one an earlier run left. Null where another operation holds it. */
export async function ownPlacementClaim(db: RelationalStore, now: number): Promise<MaintenanceClaim | null> {
  const claim: MaintenanceClaim = { owner: crypto.randomUUID(), operation: PLACEMENT_OPERATION, claimed_at: now };
  const [, held] = await commit(db, takeClaim.bind(JSON.stringify(claim)), heldClaim.bind());
  const found = maintenanceClaimOf(held.results[0]!.value);
  return found?.operation === PLACEMENT_OPERATION ? found : null;
}
