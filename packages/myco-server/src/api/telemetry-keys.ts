import { telemetryKeyContract, telemetryKeyRequest, telemetryKeyTarget } from '@goondocks/myco-shared/telemetry-key-contract';
import { KEY_DAYS_ERROR, keyExpiry } from '@goondocks/myco-shared/key-lifetime';
import type { Refusal } from '@goondocks/myco-shared/contract';
import { ownerOperation } from './operation.js';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { toBase64Url } from '../base64.js';
import { sha256Hex } from '../hash.js';
import { readJsonObject } from './scope.js';
import {
  forgetTelemetryKey,
  insertTelemetryKey,
  revokeTelemetryKey,
  rotateTelemetryKey,
  telemetryKeys,
} from '../db/telemetry/keys.js';
import { telemetryCounts } from '../db/telemetry/ingest.js';
import {
  TELEMETRY_DAY_MS,
  TELEMETRY_RETENTION_DAYS,
  TELEMETRY_KEY_LIMIT,
  TELEMETRY_KEY_ID_BYTES,
} from '../core/telemetry-policy.js';

const statuses = { invalid_key: 400, telemetry_key_limit: 409, not_found: 404 };
type Refused = Refusal<keyof typeof statuses>;

export const telemetryKeysOperation = ownerOperation(telemetryKeyContract.list, {})(
  async () => ({}),
  async (env, ctx) => {
    const counts = new Map(
      (await telemetryCounts(env.db, ctx.now - TELEMETRY_DAY_MS)).map((row) => [row.key_id, row]),
    );
    return {
      endpoint: ctx.url.origin,
      retentionDays: TELEMETRY_RETENTION_DAYS,
      keys: (await telemetryKeys(env.db, ctx.now)).map((row) => ({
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
        quotaReached: row.spans >= row.quota,
        accepted: counts.get(row.id)?.accepted ?? 0,
        rejected: counts.get(row.id)?.rejected ?? 0,
        logs: counts.get(row.id)?.logs ?? 0,
        metrics: counts.get(row.id)?.metrics ?? 0,
      })),
    };
  },
);

type Issue = { label: string; ttlDays: number } | { prior: string };

async function issue(env: ServerEnv, ctx: OwnerContext, input: Issue) {
  const kind = MYCO_TOKENS.telemetry;
  const key = kind.format(toBase64Url(crypto.getRandomValues(new Uint8Array(kind.bytes))));
  const id = `tk_${toBase64Url(crypto.getRandomValues(new Uint8Array(TELEMETRY_KEY_ID_BYTES)))}`;
  const record = { id, hash: await sha256Hex(key), actor: ctx.member.id, now: ctx.now };
  const reveal = { id, key, endpoint: ctx.url.origin, headers: `Authorization=Bearer%20${key}` };
  if ('prior' in input) {
    const row = await rotateTelemetryKey(env.db, { ...record, ...input });
    if (!row) return { kind: 'refused', code: 'not_found', message: 'No live telemetry key found' } satisfies Refused;
    return { ...reveal, ttlDays: row.ttl_days, expiresAt: row.expires_at };
  }
  if (!await insertTelemetryKey(env.db, { ...record, ...input })) {
    return {
      kind: 'refused', code: 'telemetry_key_limit',
      message: `No key was saved. Myco has ${TELEMETRY_KEY_LIMIT} live telemetry keys. Revoke an unused key before creating another.`,
    } satisfies Refused;
  }
  return { ...reveal, ttlDays: input.ttlDays, expiresAt: keyExpiry(ctx.now, input.ttlDays) };
}

const create = ownerOperation(telemetryKeyContract.issued, statuses, 201);
export const issueTelemetryKeyOperation = create(async (_env, ctx) => {
  const parsed = telemetryKeyRequest.safeParse(await readJsonObject(ctx.request));
  if (!parsed.success) return {
    kind: 'refused', code: 'invalid_key',
    message: parsed.error.issues[0]?.path[0] === 'expires_in_days' ? KEY_DAYS_ERROR : 'Supply a label of 1 to 80 printable characters and optional expires_in_days.',
  } satisfies Refused;
  return { label: parsed.data.label.trim(), ttlDays: parsed.data.expires_in_days };
}, issue);

export const rotateTelemetryKeyOperation = create(async (_env, ctx) =>
  ({ prior: telemetryKeyTarget.parse(ctx.params).keyId }), issue);

export async function handleRevokeTelemetryKey(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  return Response.json({
    revoked: await revokeTelemetryKey(env.db, { id: ctx.params.keyId, actor: ctx.member.id, now: ctx.now }),
  });
}
export async function handleForgetTelemetryKey(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  return Response.json({ removed: await forgetTelemetryKey(env.db, ctx.params.keyId) });
}
