import { KEY_DAYS, KEY_DAY_MS, keyExpiry } from '@goondocks/myco-shared/key-lifetime';
import type { TelemetryKeyList } from '@goondocks/myco-shared/telemetry-key-contract';
import { personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { telemetryCreatorProjectsSql } from '../auth/visibility.js';
import { assertion, commit, first, read, refusalCode, rows, write, type Bound } from '../index.js';
import { SQL_NOW_MS } from '../../core/run-deadline.js';
import { TELEMETRY_KEY_LIMIT, TELEMETRY_SPAN_LIMIT } from '../../core/telemetry-policy.js';

/** Why a live key delivers nothing: its creator has no access to this server, or is in none of its active Projects. */
export type Undelivered = NonNullable<TelemetryKeyList['keys'][number]['undelivered']>;

export interface TelemetryKeyRow {
  id: string;
  label: string;
  created_by: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  expires_at: number;
  ttl_days: number;
  rotated_to: string | null;
  spans: number;
  quota: number;
  clock_skew_ms: number | null;
  cleanup_done: number;
  undelivered: Undelivered | null;
}
const liveTelemetryKey = (now: string) => `revoked_at IS NULL AND rotated_to IS NULL AND expires_at>${now}`;
export const liveTelemetryCount = (now: string) => `(SELECT COUNT(*) FROM telemetry_keys WHERE ${liveTelemetryKey(now)})`;

export const TELEMETRY_KEY_ENDED = refusalCode('telemetry_key_ended');
/** A key is unrevoked, not rotated away, and unexpired by the later of the server's clock and the store's, at the commit that carries it. */
export const telemetryKeyAuthority = assertion<[key: string, now: number]>({
  name: 'telemetryIngest.liveKey',
  when: `EXISTS(SELECT 1 FROM telemetry_keys WHERE id=?1 AND ${liveTelemetryKey(`MAX(?2,${SQL_NOW_MS})`)})`,
  refusal: TELEMETRY_KEY_ENDED,
});

const undelivered = `CASE WHEN NOT (${liveTelemetryKey('?1')}) THEN NULL
    WHEN NOT EXISTS(SELECT 1 FROM members m WHERE m.id=telemetry_keys.created_by AND m.revoked_at IS NULL AND ${personMemberSql('m.id')}) THEN 'creator_left'
    WHEN EXISTS(SELECT 1 FROM projects WHERE archived_at IS NULL) AND NOT EXISTS(${telemetryCreatorProjectsSql('telemetry_keys.created_by')}) THEN 'no_project' END`;
const list = read<[now: number], TelemetryKeyRow>({
  name: 'telemetryKeys.list',
  sql: `SELECT id,label,created_by,created_at,last_used_at,revoked_at,expires_at,ttl_days,rotated_to,spans,cleanup_done,clock_skew_ms,${undelivered} AS undelivered,CAST(${TELEMETRY_SPAN_LIMIT}/MAX(1,${liveTelemetryCount('?1')}) AS INTEGER) AS quota FROM telemetry_keys ORDER BY created_at DESC,id`,
});
const issue = write<
  [id: string, hash: string, label: string, actor: string, now: number, limit: number, days: number, expiry: number],
  { id: string }
>({
  name: 'telemetryKeys.issue',
  sql: `INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at,ttl_days,expires_at)
    SELECT ?1,?2,?3,?4,?5,?7,?8 WHERE ${liveTelemetryCount('?5')}<?6 RETURNING id`,
});
/** A successor keeps its key's creator, whose Projects decide where its reports land, whoever rotates it. */
/** None where the key's creator was brought back since the rotation began: re-admission ended the key it replaces. */
const successor = write<[id: string, hash: string, now: number, prior: string], { expires_at: number; ttl_days: number }>({
  name: 'telemetryKeys.successor',
  sql: `INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at,ttl_days,expires_at)
    SELECT ?1,?2,label,created_by,?3,ttl_days,?3+ttl_days*${KEY_DAY_MS} FROM telemetry_keys
    WHERE id=?4 AND ${liveTelemetryKey('?3')}
      AND NOT EXISTS(SELECT 1 FROM members m WHERE m.id=created_by AND m.readmitted_at>=?3) RETURNING expires_at,ttl_days`,
});
const supersede = write<[prior: string, id: string, now: number]>({
  name: 'telemetryKeys.supersede',
  sql: `UPDATE telemetry_keys SET rotated_to=?2,expires_at=?3 WHERE id=?1 AND ${liveTelemetryKey('?3')}
    AND EXISTS(SELECT 1 FROM telemetry_keys WHERE id=?2)`,
});
const authenticate = read<[hash: string, now: number], { id: string }>({
  name: 'telemetryKeys.authenticate',
  sql: `SELECT id FROM telemetry_keys WHERE key_hash=?1 AND ${liveTelemetryKey('?2')}`,
});
const revoke = write<[id: string, actor: string, now: number], { id: string }>({
  name: 'telemetryKeys.revoke',
  sql: 'UPDATE telemetry_keys SET revoked_at=?3,revoked_by=?2 WHERE id=?1 AND revoked_at IS NULL RETURNING id',
});
const emptyKey = `spans=0
  AND NOT EXISTS(SELECT 1 FROM telemetry_spans WHERE key_id=telemetry_keys.id)
  AND NOT EXISTS(SELECT 1 FROM telemetry_counts WHERE key_id=telemetry_keys.id)
  AND NOT EXISTS(SELECT 1 FROM telemetry_trace_keys WHERE key_id=telemetry_keys.id)
  AND NOT EXISTS(SELECT 1 FROM telemetry_traces WHERE key_id=telemetry_keys.id)`;

/** A key with reports follows their retention deadlines, even when its own end is in the past. */
export const emptyKeyDeadline = `SELECT MIN(expires_at) FROM telemetry_keys WHERE revoked_at IS NULL AND ${emptyKey}`;
const retire = write<[now: number, limit: number], { id: string }>({
  name: 'telemetryKeys.retire',
  sql: `DELETE FROM telemetry_keys WHERE id IN (
    SELECT id FROM telemetry_keys WHERE revoked_at IS NULL AND expires_at<=?1 AND ${emptyKey}
    ORDER BY expires_at,id LIMIT ?2
  ) RETURNING id`,
});
const forget = write<[id: string], { id: string }>({
  name: 'telemetryKeys.forget',
  sql: `DELETE FROM telemetry_keys WHERE id=?1 AND revoked_at IS NOT NULL AND ${emptyKey} RETURNING id`,
});

export const telemetryKeys = (db: RelationalStore, now: number) => rows(db, list.bind(now));
export const telemetryKeyForHash = (db: RelationalStore, hash: string, now: number) => first(db, authenticate.bind(hash, now));
export async function insertTelemetryKey(
  db: RelationalStore,
  key: { id: string; hash: string; label: string; actor: string; now: number; ttlDays?: number },
): Promise<boolean> {
  const days = key.ttlDays ?? KEY_DAYS.default;
  return await first(db, issue.bind(key.id, key.hash, key.label, key.actor, key.now, TELEMETRY_KEY_LIMIT, days, keyExpiry(key.now, days))) !== null;
}

export async function rotateTelemetryKey(db: RelationalStore, key: { prior: string; id: string; hash: string; now: number }) {
  const [issued] = await commit(db, successor.bind(key.id, key.hash, key.now, key.prior),
    supersede.bind(key.prior, key.id, key.now));
  return issued.results[0] ?? null;
}
/** Only an explicit removal withdraws existing reports and queues their deletion. */
export async function revokeTelemetryKey(
  db: RelationalStore,
  key: { id: string; actor: string; now: number },
): Promise<boolean> {
  return (await first(db, revoke.bind(key.id, key.actor, key.now))) !== null;
}

const endLive = write<[now: number, creator: string | null]>({
  name: 'telemetryKeys.endLive',
  sql: `UPDATE telemetry_keys SET expires_at=?1 WHERE revoked_at IS NULL AND expires_at>?1 AND (?2 IS NULL
    OR (created_by=?2 AND EXISTS(SELECT 1 FROM members WHERE id=?2 AND (revoked_at=?1 OR readmitted_at=?1))))`,
});
const scheduleEnded = write<[now: number]>({
  name: 'telemetryKeys.scheduleEnded',
  sql: `UPDATE telemetry_totals SET work_due=?1 WHERE id=1 AND (work_due IS NULL OR work_due>?1)
    AND EXISTS(SELECT 1 FROM telemetry_keys WHERE revoked_at IS NULL AND expires_at=?1)`,
});
/**
 * Ends open keys at `now` as their own expiry would: an earlier end stands, reports age out, and housekeeping is due.
 * With a `creator` it ends the keys that person made, and only where the same commit removes or re-admits them at `now`.
 */
export const endLiveTelemetryKeys = (now: number, creator: string | null): Bound<never, 'write'>[] => [endLive.bind(now, creator), scheduleEnded.bind(now)];

export const retireEmptyKeys = (now: number, limit: number) => retire.bind(now, limit);
export const forgetRevokedKey = (id: string) => forget.bind(id);
export async function forgetTelemetryKey(db: RelationalStore, id: string): Promise<boolean> {
  return (await first(db, forgetRevokedKey(id))) !== null;
}
