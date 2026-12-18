import type { RelationalStore } from '../../core/adapters.js';
import { notTombstonedSql } from '../session-read-model.js';
import { readSlotted, slottedRead } from '../slotted-read.js';
import { eligibleInvocationKeysCte } from './authority.js';

export interface InvocationFact {
  traceId: string;
  spanId: string;
  keyId: string;
  keyLabel: string;
  serviceName: string | null;
  agentName: string | null;
  startAt: number;
  endAt: number;
  matchedBy: 'exact';
}
const invocations = slottedRead<InvocationFact>(
  'telemetryInvocations.session',
  `WITH ${eligibleInvocationKeysCte('{project}', '{session}')}
    SELECT r.trace_id AS traceId,r.span_id AS spanId,r.key_id AS keyId,ek.label AS keyLabel,s.service_name AS serviceName,s.agent_name AS agentName,
      s.start_ms AS startAt,s.end_ms AS endAt,r.matched_by AS matchedBy
    FROM telemetry_resolutions r INDEXED BY idx_telemetry_invocation_window
    CROSS JOIN eligible_keys ek ON ek.key_id=r.key_id
    CROSS JOIN telemetry_spans s ON s.key_id=r.key_id AND s.trace_id=r.trace_id AND s.span_id=r.span_id
    CROSS JOIN sessions session ON session.project_id=r.project_id AND session.session_id=r.session_id
    WHERE r.project_id={project} AND r.session_id={session} AND r.invocation=1 AND ${notTombstonedSql('session')}
      AND (r.started_at,r.trace_id,r.span_id,r.key_id)>({after},{trace},{span},{key})
    ORDER BY r.started_at,r.trace_id,r.span_id,r.key_id LIMIT {limit}`,
);

/** Stored invocations, in sender time, for this exact Project/session. No prompt text, key totals or person identity. */
export async function invocationRows(
  db: RelationalStore,
  request: {
    projectId: string;
    sessionId: string;
    after: number;
    trace: string;
    span: string;
    key: string;
    limit: number;
  },
): Promise<InvocationFact[]> {
  return readSlotted(db, invocations, {
    project: request.projectId,
    session: request.sessionId,
    after: request.after,
    trace: request.trace,
    span: request.span,
    key: request.key,
    limit: request.limit,
  });
}
