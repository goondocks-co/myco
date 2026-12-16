import { classify, emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { captureMask, UNREADABLE_SECRETS_REFUSAL } from './capture-mask.js';
import { parseTraces, countSignal } from './otlp.js';
import { SecretOpenError } from './secrets.js';
import { TELEMETRY_BODY_BYTES, TELEMETRY_KEY_PATTERN } from './telemetry-policy.js';
import { telemetryKeyForHash } from '../db/telemetry/keys.js';
import { sha256Hex } from '../hash.js';
import { readBoundedBody } from '../ingest/body.js';
import { authorizeHttp } from '../auth/http-authorization.js';
import type { AuthorizationDeclaration } from '../auth/authorization.js';
import { isOperationHandler, type TelemetryBatch, type TelemetryOperation } from '../auth/operation-handler.js';
import { TelemetryKeyEndedError } from '../auth/write-authority-store.js';

const denied = () =>
  Response.json(
    { code: 16, message: 'telemetry key required' },
    { status: 401, headers: { 'www-authenticate': 'Bearer realm="myco-telemetry"' } },
  );
const limited = () =>
  Response.json(
    { code: 8, message: 'telemetry rate limit reached; retry after 60 seconds' },
    { status: 429, headers: { 'retry-after': '60' } },
  );
const unmaskable = () =>
  Response.json(
    { code: 14, message: UNREADABLE_SECRETS_REFUSAL },
    { status: 503, headers: { 'retry-after': '60' } },
  );
const signals = ['traces', 'logs', 'metrics'] as const;
const malformed = (message: string) => Response.json({ code: 3, message }, { status: 400 });

/** One signal's records, or the refusal of an export that breaks their grammar. */
async function decodeSignal(env: ServerEnv, signal: TelemetryBatch['signal'], raw: unknown, now: number): Promise<TelemetryBatch | Response> {
  const decoded = (decode: () => TelemetryBatch) => {
    try {
      return decode();
    } catch (error) {
      return malformed((error as Error).message);
    }
  };
  if (signal !== 'traces') return decoded(() => ({ signal, records: countSignal(raw, signal) }));
  const mask = await captureMask(env);
  return decoded(() => ({ signal, parsed: parseTraces(raw, mask, now) }));
}

/**
 * The only ingest-key surface: it meters, authenticates and decodes an export, then hands the records alone to the one
 * operation the key was admitted to. Its response never describes stored Projects or sessions.
 */
export async function receiveTelemetry(
  env: ServerEnv,
  request: Request,
  now: number,
  source: string,
  { authorization, handler }: { authorization: AuthorizationDeclaration; handler: TelemetryOperation },
  clock: () => number,
): Promise<Response> {
  if (!(await env.sourceLimit.limit({ key: `telemetry:${source}` })).success) return limited();
  const presented = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (presented === undefined || !TELEMETRY_KEY_PATTERN.test(presented)) return denied();
  const signal = signals.find((name) => new URL(request.url).pathname === `/v1/${name}`);
  if (request.method !== 'POST' || signal === undefined)
    return malformed('send POST to /v1/traces, /v1/logs or /v1/metrics');
  if (
    (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json' ||
    (request.headers.get('content-encoding') !== null &&
      request.headers.get('content-encoding') !== 'identity')
  )
    return malformed('send uncompressed OTLP/HTTP with Content-Type: application/json');
  const key = await telemetryKeyForHash(env.db, await sha256Hex(presented), now);
  if (key === null) return denied();
  const decision = await authorizeHttp(env, authorization, { kind: 'telemetry', keyId: key.id }, {}, now);
  if (decision.kind === 'refused' || !isOperationHandler(handler, authorization)) return denied();
  if (!(await env.tokenLimit.limit({ key: `telemetry:key:${key.id}` })).success) return limited();
  if (!(await env.sourceLimit.limit({ key: 'telemetry:deployment' })).success) return limited();
  try {
    const body = await readBoundedBody(request, TELEMETRY_BODY_BYTES);
    if (!body.ok) return Response.json({ code: 8, message: body.reason }, { status: 413 });
    let raw: unknown;
    try {
      raw = JSON.parse(body.text);
    } catch {
      return malformed('body must be a valid OTLP object encoded as application/json');
    }
    const batch = await decodeSignal(env, signal, raw, now);
    if (batch instanceof Response) return batch;
    const saved = await handler.invoke(decision, { batch, now }, clock);
    if (batch.signal !== 'traces' || saved === null) return Response.json({});
    if (saved.wake)
      env.afterResponse(async () => {
        try {
          await env.wake?.();
        } catch (error) {
          emit({ kind: 'request_error', error_class: classify(error, env.platform.classifyError) });
        }
      });
    if (saved.rejected === 0) return Response.json({});
    const capacity = saved.quotaReached
      ? `telemetry key span quota reached (${saved.usedSpans}/${saved.spanQuota} spans); wait until retained spans age below the quota or ask an administrator to reduce the number of live senders`
      : 'trace or Deployment span capacity reached';
    const reasons = saved.accepted < batch.parsed.spans.length ? [...batch.parsed.reasons, capacity] : batch.parsed.reasons;
    return Response.json({ partialSuccess: { rejectedSpans: String(saved.rejected), errorMessage: reasons.join('; ') } });
  } catch (error) {
    if (error instanceof TelemetryKeyEndedError) return denied();
    if (error instanceof SecretOpenError) return unmaskable();
    throw error;
  }
}
