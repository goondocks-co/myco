import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';

/** OTLP JSON admission and retention bounds, shared by both front doors. */
export const TELEMETRY_KEY_ID_BYTES = 12;
export const TELEMETRY_KEY_PATTERN = MYCO_TOKENS.telemetry.pattern;
export const TELEMETRY_BATCH_BYTES = 1_500_000;
export const TELEMETRY_RESOLUTION_PAGE = 64;
export const TELEMETRY_INVOCATIONS_PER_PAGE = 200;
export const TELEMETRY_BODY_BYTES = 1024 * 1024;
export const TELEMETRY_SPANS_PER_REQUEST = 256;
export const TELEMETRY_SPANS_PER_TRACE = 512;
export const TELEMETRY_SPAN_LIMIT = 50_000;
export const TELEMETRY_ATTRIBUTE_LIMIT = 128;
export const TELEMETRY_TEXT_BYTES = 1024;
export const TELEMETRY_NAME_BYTES = 256;
export const TELEMETRY_KEY_LIMIT = 8;

export const TELEMETRY_REQUESTS_PER_KEY = 300;
export const TELEMETRY_RATE_WINDOW_MS = 60_000;
export const TELEMETRY_EARLIEST_MS = Date.UTC(2020, 0, 1);
export const TELEMETRY_FUTURE_MS = 86_400_000;
export const TELEMETRY_DAY_MS = 86_400_000;
export const TELEMETRY_HOUR_MS = 3_600_000;
export const TELEMETRY_RETENTION_DAYS = 30;
export const TELEMETRY_RETENTION_MS = TELEMETRY_RETENTION_DAYS * TELEMETRY_DAY_MS;
export const TELEMETRY_MATCH_WAIT_MS = 7 * TELEMETRY_DAY_MS;
export const TELEMETRY_TRACE_PAGE = 8;
export const TELEMETRY_REQUEUE_PAGE = 32;
export const TELEMETRY_REQUEUE_SESSION_PAGE = 64;
export const TELEMETRY_ANCESTOR_LIMIT = 32;
