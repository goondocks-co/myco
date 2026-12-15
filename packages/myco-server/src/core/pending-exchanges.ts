import { NEXT_TOKEN_KINDS } from '../db/schema-vNEXT-token-kinds.js';

type Row = Record<string, unknown>;
const opensAfter = (row: Row, now: number): boolean => typeof row.expires_at === 'number' && row.expires_at > now;
const unset = (value: unknown): boolean => value === null || value === undefined;

/**
 * An artifact from before token kinds carries exchanges the kinds' schema step ended in this store: an open invitation,
 * account link or device flow lands ended at the restore's instant, by that step's own rules. A spent, denied or
 * already ended row keeps what it records, and an artifact written since keeps its authority.
 */
export function endPendingExchanges(byTable: ReadonlyMap<string, Row[]>, schemaVersion: number, now: number): void {
  if (schemaVersion >= NEXT_TOKEN_KINDS) return;
  const enrollments = byTable.get('enrollment_authorities') ?? [];
  const redeemed = new Set(enrollments.filter(row => !unset(row.used_at)).map(row => row.id));
  for (const row of [...enrollments, ...byTable.get('identity_link_authorities') ?? []]) {
    if (unset(row.revoked_at) && unset(row.used_at) && opensAfter(row, now)) row.revoked_at = now;
  }
  for (const row of byTable.get('device_requests') ?? []) {
    if (opensAfter(row, now) && row.decision !== 'denied' && !redeemed.has(row.id)) row.expires_at = now;
  }
}
