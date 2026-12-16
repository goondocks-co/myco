import type { RelationalStore } from '../../core/adapters.js';
import { first, read } from '../index.js';

/**
 * How many live upload reservations one rotation carries. A credential holding more than this at the instant it
 * rotates reports fewer stored bytes for the excess: the counter is reported, never compared, and this keeps the rotation's
 * read a fixed size however many uploads a credential has in flight.
 */
const CARRIED_RESERVATIONS = 256;

/**
 * A member's capture is admitted by its request's decision: the credential unexpired,
 * unrevoked and still bound as it was, the member still in their role, and the Project
 * taking capture. Capture is never refused for
 * volume: `member_credentials.bytes_written` is a reporting counter, charged for
 * every stored event body and blob byte and carried to a rotated successor, and
 * no admission compares it (#1416). Abuse is bounded by the per-request size caps
 * (`body_cap`, `blob_cap`), the token and source rate limits, and revocation.
 */

/** A token that is still live, as SQL over one bound id: what a runner's claim places on the token it acts for. A member's capture is authorized by its request's decision, held by the store it is written through. */
export const TOKEN_LIVE = 'EXISTS (SELECT 1 FROM member_credentials WHERE id = ? AND revoked_at IS NULL)';

const stored = read<[token: string], { bytes_written: number }>({ name: 'identity.storedBytes', sql: 'SELECT bytes_written FROM member_credentials WHERE id = ?1' });

/** The bytes a credential has stored — its event bodies and blobs, and its predecessors' carried at rotation — or null when no credential row carries the id. Reported, never compared. */
export async function storedBytes(db: RelationalStore, tokenId: string): Promise<number | null> {
  const row = await first(db, stored.bind(tokenId));
  return row?.bytes_written ?? null;
}

/**
 * What a rotated successor takes over from its predecessor, as SQL: the
 * predecessor's stored-bytes count plus its live blob reservations for the
 * member's own uploads. A reservation the Deployment holds for a body it derived
 * is never the member's bytes and is not carried. An upload
 * in flight at rotation still registers against the predecessor's row, which
 * nothing reads again, so its bytes are counted once in the lineage by being
 * carried here. A count, never an admission.
 */
export function carriedBytes(predecessorSlot: string, nowSlot: string): string {
  return `(SELECT bytes_written FROM member_credentials WHERE id=${predecessorSlot})
    +(SELECT COALESCE(SUM(size),0) FROM (SELECT size FROM blob_reservations INDEXED BY idx_blob_reservations_credential
      WHERE token_id=${predecessorSlot} AND expires_at>${nowSlot} AND authority_kind='member' ORDER BY expires_at DESC LIMIT ${CARRIED_RESERVATIONS}))`;
}
