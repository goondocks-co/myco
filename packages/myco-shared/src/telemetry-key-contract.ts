import * as z from 'zod/mini';
import type { Decoded } from './contract.js';
import { keyLifetimeDays, KEY_DAYS } from './key-lifetime.js';

const lifetime = z._default(z.int().check(z.refine(days => keyLifetimeDays(days) !== null)), KEY_DAYS.default);
export const telemetryKeyRequest = z.strictObject({
  label: z.string().check(z.regex(/^[ -~]{1,80}$/), z.refine(label => label.trim() !== '')),
  expires_in_days: lifetime,
});
export const telemetryKeyTarget = z.object({ keyId: z.string().check(z.minLength(1)) });

function answers(object: typeof z.object | typeof z.strictObject) {
  const window = { id: z.string(), expiresAt: z.number(), ttlDays: z.int() };
  const issued = object({ ...window, endpoint: z.string(), key: z.string(), headers: z.string() });
  const key = object({
    ...window, label: z.string(), createdBy: z.string(), createdAt: z.number(), lastUsedAt: z.nullable(z.number()),
    revokedAt: z.nullable(z.number()), rotatedTo: z.nullable(z.string()), cleanupDone: z.boolean(),
    usedSpans: z.number(), spanQuota: z.number(), dailySpans: z.number(), quotaReached: z.boolean(),
    clockSkewMs: z.nullable(z.number()), accepted: z.number(), rejected: z.number(), logs: z.number(), metrics: z.number(),
  });
  return { issued, list: object({ endpoint: z.string(), retentionDays: z.int(), keys: z.array(key) }) };
}

export const telemetryKeyContract = answers(z.strictObject);
export const telemetryKeyReader = answers(z.object);
export type TelemetryKeyList = Decoded<typeof telemetryKeyReader.list>;
export type IssuedTelemetryKey = Decoded<typeof telemetryKeyReader.issued>;
