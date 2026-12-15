import { KEY_DAYS, KEY_DAY_MS, keyExpiry } from '@goondocks/myco-shared/key-lifetime';
import type { RelationalStore } from '../../core/adapters.js';
import { commit, first, read, rows, write } from '../index.js';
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
const supersede = write<[prior: string, id: string, now: number, actor: string]>({
  name: 'telemetryKeys.supersede',
  sql: `UPDATE telemetry_keys SET rotated_to=?2,revoked_at=?3,revoked_by=?4 WHERE id=?1 AND ${liveTelemetryKey('?3')}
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
const EXPIRY_ACTOR = 'expiry';
const expire = write<[now: number, limit: number, actor: string], { id: string }>({
  name: 'telemetryKeys.expire',
  sql: `UPDATE telemetry_keys SET revoked_at=expires_at,revoked_by=?3 WHERE id IN (
    SELECT id FROM telemetry_keys WHERE revoked_at IS NULL AND expires_at<=?1 ORDER BY expires_at,id LIMIT ?2
  ) RETURNING id`,
});
const forget = write<[id: string, expiryActor: string | null], { id: string }>({
  name: 'telemetryKeys.forget',
  sql: 'DELETE FROM telemetry_keys WHERE id=?1 AND revoked_at IS NOT NULL AND cleanup_done=1 AND (?2 IS NULL OR rotated_to IS NOT NULL OR revoked_by=?2) RETURNING id',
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
    supersede.bind(key.prior, key.id, key.now, key.actor));
  return issued.results[0] ?? null;
}
/** Ending authority changes only its key row; housekeeping owns bounded cleanup. */
export async function revokeTelemetryKey(
  db: RelationalStore,
  key: { id: string; actor: string; now: number },
): Promise<boolean> {
  return (await first(db, revoke.bind(key.id, key.actor, key.now))) !== null;
}
export const expireTelemetryKeys = async (db: RelationalStore, now: number, limit: number) =>
  (await rows(db, expire.bind(now, limit, EXPIRY_ACTOR))).length;
export const forgetEndedKey = (id: string) => forget.bind(id, EXPIRY_ACTOR);

export async function forgetTelemetryKey(db: RelationalStore, id: string): Promise<boolean> {
  return (await first(db, forget.bind(id, null))) !== null;
}
