/**
 * The write fence: nothing writes while the database's schema stamp differs from this build's, or while an operator
 * holds a maintenance claim. Every write batch through a Deployment's store asserts both, first, in the same atomic
 * batch, so a batch that meets the fence stores none of its statements.
 *
 * The claim is the `schema_meta` row keyed `maintenance_claim`, whose value is a JSON object
 * `{"owner": "<opaque token>", "operation": "<word>", "claimed_at": <epoch ms>}`. The fence asserts its absence and
 * reads its presence; the operator's update writes and releases it.
 */
import type { RelationalStore } from '../../core/adapters.js';
import { SERVER_SCHEMA_VERSION } from '../../constants.js';
import { WriteFencedError, type FenceReason } from '../../telemetry.js';
import { guardedStore } from '../kernel/guarded-store.js';
import { assertion, first, read, refusalCode, refusalDetail } from '../index.js';

export const MAINTENANCE_CLAIM_KEY = 'maintenance_claim';
export const RECOVERY_EXPORT_START_KEY = 'recovery_export_start';
export const WRITE_FENCED = refusalCode('write_fenced');

/** The claim an operator holds over the Deployment's writes for one operation. */
/** `stopped` is how many running jobs the write that took the claim stopped, where it stopped them. */
export interface MaintenanceClaim { owner: string; operation: string; claimed_at: number; stopped?: number }

export type WriteFence = { fenced: false } | { fenced: true; reason: FenceReason; found: string | null };

const CLAIMED = `EXISTS (SELECT 1 FROM schema_meta WHERE key='${MAINTENANCE_CLAIM_KEY}')`;
const STAMP = `(SELECT value FROM schema_meta WHERE key='version')`;

const holds = assertion<[version: string]>({
  name: 'meta.writeFence',
  refusal: WRITE_FENCED,
  when: `${STAMP} = ?1 AND NOT ${CLAIMED}`,
  detail: `CASE WHEN ${CLAIMED} THEN 'maintenance_claim' WHEN ${STAMP} IS NULL THEN 'schema_missing' ELSE 'schema_version' END`,
}).bind(String(SERVER_SCHEMA_VERSION));

const state = read<[], { version: string | null; claim: string | null; deployment_id: string | null }>({
  name: 'meta.writeFenceState',
  sql: `SELECT ${STAMP} AS version, (SELECT value FROM schema_meta WHERE key='${MAINTENANCE_CLAIM_KEY}') AS claim, (SELECT value FROM schema_meta WHERE key='deployment_id') AS deployment_id`,
});

const REASONS: ReadonlySet<string> = new Set<FenceReason>(['schema_version', 'maintenance_claim', 'schema_missing']);
const NO_SCHEMA_META = /no such table: (?:main\.)?schema_meta\b/;

/** Whether `error` says the store has no `schema_meta` table at all: a database no migration has stamped. */
function schemaMetaMissing(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (NO_SCHEMA_META.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

/** The fence a stamp and a claim's presence describe for this build. */
export function fenceOf(version: string | null, claimed: boolean): WriteFence {
  if (claimed) return { fenced: true, reason: 'maintenance_claim', found: version };
  if (version === null) return { fenced: true, reason: 'schema_missing', found: null };
  if (version !== String(SERVER_SCHEMA_VERSION)) return { fenced: true, reason: 'schema_version', found: version };
  return { fenced: false };
}

/** One read of the stamp, the claim as stored and the Deployment's identity; a store without `schema_meta` reads as fenced. */
export async function readDeploymentFence(db: RelationalStore): Promise<{ fence: WriteFence; claim: string | null; deploymentId: string | null }> {
  try {
    const row = await first(db, state.bind());
    const claim = row?.claim ?? null;
    return { fence: fenceOf(row?.version ?? null, claim !== null), claim, deploymentId: row?.deployment_id ?? null };
  } catch (error) {
    if (schemaMetaMissing(error)) return { fence: fenceOf(null, false), claim: null, deploymentId: null };
    throw error;
  }
}

export const readWriteFence = async (db: RelationalStore): Promise<WriteFence> => (await readDeploymentFence(db)).fence;

/** Throws the fence's refusal when `fence` holds the Deployment's writes. */
export function refuseWhenFenced(fence: WriteFence): void {
  if (fence.fenced) throw new WriteFencedError(SERVER_SCHEMA_VERSION, fence.found, fence.reason);
}

/**
 * The Deployment's store: reads pass straight through; every batch holding a write asserts the fence first and, when
 * it fails, raises `WriteFencedError` naming which condition failed, with nothing of the batch stored.
 */
export function fenceWrites(db: RelationalStore): RelationalStore {
  return guardedStore(db, {
    before: () => [holds],
    covers: 'writes',
    refusal: (error) => {
      const detail = refusalDetail(error, WRITE_FENCED);
      if (detail !== null) {
        throw new WriteFencedError(SERVER_SCHEMA_VERSION, null, REASONS.has(detail) ? detail as FenceReason : 'schema_version', { cause: error });
      }
      if (schemaMetaMissing(error)) throw new WriteFencedError(SERVER_SCHEMA_VERSION, null, 'schema_missing', { cause: error });
      throw error;
    },
  });
}
