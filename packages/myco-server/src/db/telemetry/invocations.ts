import type { RelationalStore } from '../../core/adapters.js';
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

// Each eligible key can contribute at most one page to the merged cursor window.
const invocations = slottedRead<InvocationFact>(
  'telemetryInvocations.session',
  `WITH ${eligibleInvocationKeysCte('{project}', '{session}')},
    page AS MATERIALIZED (
      SELECT ek.key_id, ek.label,
        j.value->>0 AS started_at,
        j.value->>1 AS trace_id,
        j.value->>2 AS span_id,
        j.value->>3 AS matched_by
      FROM eligible_keys ek
      CROSS JOIN json_each((
        SELECT json_group_array(json_array(started_at,trace_id,span_id,matched_by)) FROM (
          SELECT r.started_at,r.trace_id,r.span_id,r.matched_by
          FROM telemetry_resolutions r INDEXED BY idx_telemetry_invocation_key_window
          WHERE r.project_id={project} AND r.session_id={session} AND r.key_id=ek.key_id AND r.invocation=1
            AND (r.started_at,r.trace_id,r.span_id,r.key_id)>({after},{trace},{span},{key})
          ORDER BY r.started_at,r.trace_id,r.span_id LIMIT {limit}
        )
      )) j
      ORDER BY started_at,trace_id,span_id,ek.key_id LIMIT {limit}
    )
    SELECT p.trace_id AS traceId, p.span_id AS spanId, p.key_id AS keyId, p.label AS keyLabel,
      s.service_name AS serviceName, s.agent_name AS agentName,
      s.start_ms AS startAt, s.end_ms AS endAt, p.matched_by AS matchedBy
    FROM page p
    CROSS JOIN telemetry_spans s ON s.key_id=p.key_id AND s.trace_id=p.trace_id AND s.span_id=p.span_id
    ORDER BY p.started_at,p.trace_id,p.span_id,p.key_id`,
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
