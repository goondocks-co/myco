import { keyExpiry } from '@goondocks/myco-shared/key-lifetime';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { toBase64Url } from '../base64.js';
import { telemetryCounts } from '../db/telemetry/ingest.js';
import { forgetTelemetryKey, insertTelemetryKey, revokeTelemetryKey, rotateTelemetryKey, telemetryKeys } from '../db/telemetry/keys.js';
import { sha256Hex } from '../hash.js';
import type { RelationalStore } from './adapters.js';
import { TELEMETRY_DAY_MS, TELEMETRY_KEY_ID_BYTES, TELEMETRY_RETENTION_DAYS } from './telemetry-policy.js';

/** The administrator who manages telemetry keys, and where a sender reaches this server. */
export interface TelemetryKeyActor {
  db: RelationalStore;
  memberId: string;
  now: number;
  endpoint: string;
  /** The one key the request's path names. It throws where the path names none. */
  keyId: () => string;
}

/** A key's secret, shown once, and the row that keeps only its digest. */
async function mint({ memberId, now, endpoint }: TelemetryKeyActor) {
  const kind = MYCO_TOKENS.telemetry;
  const key = kind.format(toBase64Url(crypto.getRandomValues(new Uint8Array(kind.bytes))));
  const id = `tk_${toBase64Url(crypto.getRandomValues(new Uint8Array(TELEMETRY_KEY_ID_BYTES)))}`;
  return { record: { id, hash: await sha256Hex(key), actor: memberId, now }, reveal: { id, key, endpoint, headers: `Authorization=Bearer%20${key}` } };
}

/** What an administrator does with the Deployment's telemetry keys. None of them reads or matches a report. */
export const telemetryKeyOperations = {
  async list({ db, now, endpoint }: TelemetryKeyActor) {
    const counts = new Map((await telemetryCounts(db, now - TELEMETRY_DAY_MS)).map((row) => [row.key_id, row]));
    return {
      endpoint,
      retentionDays: TELEMETRY_RETENTION_DAYS,
      keys: (await telemetryKeys(db, now)).map((row) => ({
        id: row.id,
        label: row.label,
        createdBy: row.created_by,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        ttlDays: row.ttl_days,
        rotatedTo: row.rotated_to,
        lastUsedAt: row.last_used_at,
        revokedAt: row.revoked_at,
        cleanupDone: row.cleanup_done === 1,
        usedSpans: row.spans,
        spanQuota: row.quota,
        dailySpans: Math.floor(row.quota / TELEMETRY_RETENTION_DAYS),
        clockSkewMs: row.clock_skew_ms,
        undelivered: row.undelivered,
        quotaReached: row.spans >= row.quota,
        accepted: counts.get(row.id)?.accepted ?? 0,
        rejected: counts.get(row.id)?.rejected ?? 0,
        logs: counts.get(row.id)?.logs ?? 0,
        metrics: counts.get(row.id)?.metrics ?? 0,
      })),
    };
  },
  /** Null where the Deployment already holds every live key it may. */
  async issue(actor: TelemetryKeyActor, { label, ttlDays }: { label: string; ttlDays: number }) {
    const { record, reveal } = await mint(actor);
    return await insertTelemetryKey(actor.db, { ...record, label, ttlDays }) ? { ...reveal, ttlDays, expiresAt: keyExpiry(actor.now, ttlDays) } : null;
  },
  /** Null where the key is not live. */
  async rotate(actor: TelemetryKeyActor) {
    const { record, reveal } = await mint(actor);
    const row = await rotateTelemetryKey(actor.db, { ...record, prior: actor.keyId() });
    return row && { ...reveal, ttlDays: row.ttl_days, expiresAt: row.expires_at };
  },
  revoke: async ({ db, memberId, now, keyId }: TelemetryKeyActor) => ({ revoked: await revokeTelemetryKey(db, { id: keyId(), actor: memberId, now }) }),
  forget: async ({ db, keyId }: TelemetryKeyActor) => ({ removed: await forgetTelemetryKey(db, keyId()) }),
};
