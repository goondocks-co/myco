import { liveTelemetryCount } from './keys.js';
import { telemetryKeyUseSql } from './key-use.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { TelemetrySpan } from '../../core/otlp.js';
import { TELEMETRY_HOUR_MS, TELEMETRY_SPAN_LIMIT, TELEMETRY_SPANS_PER_TRACE } from '../../core/telemetry-policy.js';
import { commit, read, rows, write } from '../index.js';

const fields = {
  trace_id: 'traceId',
  span_id: 'spanId',
  parent_span_id: 'parentSpanId',
  name: 'name',
  kind: 'kind',
  service_name: 'serviceName',
  service_version: 'serviceVersion',
  start_ns: 'startNs',
  end_ns: 'endNs',
  start_ms: 'startMs',
  end_ms: 'endMs',
  conversation_id: 'conversationId',
  agent_name: 'agentName',
  operation: 'operation',
  attributes: 'attributes',
  status: 'status',
};
const insert = write<
  [payload: string, key: string, now: number, capacity: number, traceCapacity: number, newest: number],
  { before_wake: number }
>({
  name: 'telemetryIngest.spans',
  sql: `WITH incoming AS MATERIALIZED (SELECT j.value,CAST(j.key AS INTEGER) AS ordinal,json_extract(j.value,'$.traceId') AS trace
      FROM json_each(?1) j WHERE NOT EXISTS(SELECT 1 FROM telemetry_spans s
        WHERE s.key_id=?2 AND s.trace_id=json_extract(j.value,'$.traceId') AND s.span_id=json_extract(j.value,'$.spanId'))),
    counts AS MATERIALIZED (SELECT trace,COALESCE((SELECT spans FROM telemetry_trace_keys q WHERE q.trace_id=i.trace AND q.key_id=?2),0) AS held
      FROM (SELECT DISTINCT trace FROM incoming) i),
    ranked AS (SELECT i.value,c.held,ROW_NUMBER() OVER(PARTITION BY i.trace ORDER BY i.ordinal) AS rank FROM incoming i JOIN counts c ON c.trace=i.trace)
    INSERT INTO telemetry_spans(${Object.keys(fields).join(',')},key_id,received_at,receipt_newest_ms)
    SELECT ${Object.values(fields)
      .map((field) => `json_extract(value,'$.${field}')`)
      .join(',')},?2,?3,?6 FROM ranked
    WHERE rank+held<=?5 LIMIT MAX(0,MIN(?4-(SELECT spans FROM telemetry_totals WHERE id=1),CAST(?4/MAX(1,${liveTelemetryCount('?3')}) AS INTEGER)-(SELECT spans FROM telemetry_keys WHERE id=?2)))
    ON CONFLICT(key_id,trace_id,span_id) DO NOTHING RETURNING (SELECT wake_revision FROM telemetry_totals WHERE id=1) AS before_wake`,
});
/** How many sent spans the key does not hold, from each distinct span's id and how often it was sent. */
const refusedSql = (key: string, sent: string) => `(SELECT COALESCE(SUM(json_extract(j.value,'$[2]')),0) FROM json_each(${sent}) j
    WHERE NOT EXISTS(SELECT 1 FROM telemetry_spans s WHERE s.key_id=${key} AND s.trace_id=json_extract(j.value,'$[0]') AND s.span_id=json_extract(j.value,'$[1]')))`;
const outcome = read<[key: string, now: number], { spans: number; quota: number; wake_revision: number }>({
  name: 'telemetryIngest.outcome',
  sql: `SELECT spans,CAST(${TELEMETRY_SPAN_LIMIT}/MAX(1,${liveTelemetryCount('?2')}) AS INTEGER) AS quota,
    (SELECT wake_revision FROM telemetry_totals WHERE id=1) AS wake_revision FROM telemetry_keys WHERE id=?1`,
});
/** Writes and answers nothing where nothing was rejected. */
const countRejected = write<[key: string, hour: number, unreadable: number, sent: string], { refused: number }>({
  name: 'telemetryIngest.countRejected',
  sql: `INSERT INTO telemetry_counts(key_id,hour,rejected) SELECT ?1,?2,rejected FROM (SELECT ?3+${refusedSql('?1', '?4')} AS rejected) WHERE rejected>0
    ON CONFLICT(key_id,hour) DO UPDATE SET rejected=rejected+excluded.rejected RETURNING ${refusedSql('?1', '?4')} AS refused`,
});
const touchRejected = write<[key: string, now: number, unreadable: number, sent: string]>({
  name: 'telemetryIngest.touchRejected',
  sql: `${telemetryKeyUseSql('?1', '?2')} AND (?3>0 OR ${refusedSql('?1', '?4')}>0)`,
});

/** What became of one export: how many of its spans the key now holds or was refused, and the quota it was judged against. */
export interface StoredTelemetry {
  accepted: number;
  rejected: number;
  retained: number;
  quotaReached: boolean;
  usedSpans: number;
  spanQuota: number;
  wake: boolean;
}

/**
 * One commit for a whole export: the spans, the rejections counted against the key and the key's last use land together
 * or not at all. `rejected` counts the spans refused before they came here. Duplicate ids retain their key's first
 * immutable facts and count as accepted.
 */
export async function storeTelemetrySpans(
  db: RelationalStore,
  { key, now, spans, rejected: unreadable = 0 }: { key: string; now: number; spans: readonly TelemetrySpan[]; rejected?: number },
): Promise<StoredTelemetry> {
  const unique = new Map<string, { span: TelemetrySpan; times: number }>();
  for (const span of spans) {
    const id = `${span.traceId}/${span.spanId}`, held = unique.get(id);
    if (held) held.times++;
    else unique.set(id, { span, times: 1 });
  }
  const sent = JSON.stringify([...unique.values()].map(({ span, times }) => [span.traceId, span.spanId, times]));
  const rejections = [countRejected.bind(key, Math.floor(now / TELEMETRY_HOUR_MS), unreadable, sent), touchRejected.bind(key, now, unreadable, sent)] as const;
  if (unique.size === 0) {
    if (unreadable > 0) await commit(db, ...rejections);
    return { accepted: 0, rejected: unreadable, retained: 0, quotaReached: false, usedSpans: 0, spanQuota: 0, wake: false };
  }
  const [saved, facts, rejection] = await commit(
    db,
    insert.bind(
      JSON.stringify([...unique.values()].map(({ span }) => span)),
      key,
      now,
      TELEMETRY_SPAN_LIMIT,
      TELEMETRY_SPANS_PER_TRACE,
      Math.max(...spans.map((span) => span.endMs)),
    ),
    outcome.bind(key, now),
    ...rejections,
  );
  const refused = rejection.results[0]?.refused ?? 0;
  const { spans: usedSpans, quota: spanQuota, wake_revision } = facts.results[0]!;
  return {
    accepted: spans.length - refused,
    rejected: unreadable + refused,
    retained: saved.results.length,
    wake: saved.results.length > 0 && saved.results[0]!.before_wake < wake_revision,
    quotaReached: usedSpans >= spanQuota,
    usedSpans,
    spanQuota,
  };
}

const counts = read<
  [sinceHour: number],
  { key_id: string; accepted: number; rejected: number; logs: number; metrics: number }
>({
  name: 'telemetryIngest.counts',
  sql: `SELECT key_id,SUM(accepted) AS accepted,SUM(rejected) AS rejected,SUM(logs) AS logs,SUM(metrics) AS metrics
 FROM telemetry_counts WHERE hour>=?1 GROUP BY key_id`,
});
export const telemetryCounts = (db: RelationalStore, since: number) =>
  rows(db, counts.bind(Math.floor(since / TELEMETRY_HOUR_MS)));
