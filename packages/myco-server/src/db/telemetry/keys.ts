import { KEY_DAYS, KEY_DAY_MS, keyExpiry } from '@goondocks/myco-shared/key-lifetime';
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, first, read, refusalCode, rows, write, type Bound } from '../index.js';
import { SQL_NOW_MS } from '../../core/run-deadline.js';
import { TELEMETRY_KEY_LIMIT, TELEMETRY_SPAN_LIMIT } from '../../core/telemetry-policy.js';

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
}
export const liveTelemetryKey = (now: string) => `revoked_at IS NULL AND rotated_to IS NULL AND expires_at>${now}`;
export const liveTelemetryCount = (now: string) => `(SELECT COUNT(*) FROM telemetry_keys WHERE ${liveTelemetryKey(now)})`;

export const TELEMETRY_KEY_ENDED = refusalCode('telemetry_key_ended');
/** A key is unrevoked, not rotated away, and unexpired by the later of the server's clock and the store's, at the commit that carries it. */
export const telemetryKeyAuthority = assertion<[key: string, now: number]>({
  name: 'telemetryIngest.liveKey',
  when: `EXISTS(SELECT 1 FROM telemetry_keys WHERE id=?1 AND ${liveTelemetryKey(`MAX(?2,${SQL_NOW_MS})`)})`,
  refusal: TELEMETRY_KEY_ENDED,
});

const list = read<[now: number], TelemetryKeyRow>({
  name: 'telemetryKeys.list',
  sql: `SELECT id,label,created_by,created_at,last_used_at,revoked_at,expires_at,ttl_days,rotated_to,spans,cleanup_done,clock_skew_ms,CAST(${TELEMETRY_SPAN_LIMIT}/MAX(1,${liveTelemetryCount('?1')}) AS INTEGER) AS quota FROM telemetry_keys ORDER BY created_at DESC,id`,
});
const issue = write<
  [id: string, hash: string, label: string, actor: string, now: number, limit: number, days: number, expiry: number],
  { id: string }
>({
  name: 'telemetryKeys.issue',
  sql: `INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at,ttl_days,expires_at)
    SELECT ?1,?2,?3,?4,?5,?7,?8 WHERE ${liveTelemetryCount('?5')}<?6 RETURNING id`,
});
const successor = write<[id: string, hash: string, actor: string, now: number, prior: string], { expires_at: number; ttl_days: number }>({
  name: 'telemetryKeys.successor',
  sql: `INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at,ttl_days,expires_at)
    SELECT ?1,?2,label,?3,?4,ttl_days,?4+ttl_days*${KEY_DAY_MS} FROM telemetry_keys
    WHERE id=?5 AND ${liveTelemetryKey('?4')} RETURNING expires_at,ttl_days`,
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

export async function rotateTelemetryKey(db: RelationalStore, key: { prior: string; id: string; hash: string; actor: string; now: number }) {
  const [issued] = await commit(db, successor.bind(key.id, key.hash, key.actor, key.now, key.prior),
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

const endLive = write<[now: number]>({
  name: 'telemetryKeys.endLive',
  sql: 'UPDATE telemetry_keys SET expires_at=?1 WHERE revoked_at IS NULL AND expires_at>?1',
});
const scheduleEnded = write<[now: number]>({
  name: 'telemetryKeys.scheduleEnded',
  sql: `UPDATE telemetry_totals SET work_due=?1 WHERE id=1 AND (work_due IS NULL OR work_due>?1)
    AND EXISTS(SELECT 1 FROM telemetry_keys WHERE revoked_at IS NULL AND expires_at=?1)`,
});
/** Ends every open key at `now` as its own expiry would: an earlier end stands, reports age out, and housekeeping is due. */
export const endLiveTelemetryKeys = (now: number): Bound<never, 'write'>[] => [endLive.bind(now), scheduleEnded.bind(now)];

export const retireEmptyKeys = (now: number, limit: number) => retire.bind(now, limit);
export const forgetRevokedKey = (id: string) => forget.bind(id);
export async function forgetTelemetryKey(db: RelationalStore, id: string): Promise<boolean> {
  return (await first(db, forgetRevokedKey(id))) !== null;
}
