import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, MachineScope } from '../../read/scope.js';
import { admittedStatement, bindNamed } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { readSet, type BindValue } from '../index.js';
import { receiptMinuteSql } from '../schema-v708.js';

/** A machine and agent's newest capture: the minute it is ranked by, and its session's exact receipt. */
export interface CaptureRecencyRow { machine_id: string; agent: string | null; last_event_at: number; minute: number; project_id: string }

/** Whose heads: the machines listed, a member's own, or every one that captured. */
const HEADS = {
  listed: 'json_each({machines}) m CROSS JOIN machine_capture_heads h ON h.machine_id=m.value',
  own: 'machine_claims m INDEXED BY idx_machine_claims_member CROSS JOIN machine_capture_heads h ON m.member_id={member} AND h.machine_id=m.machine_id',
  every: 'machine_capture_heads h',
} as const;

const AGENT = "json_extract(h.agent_json,'$')";
/** Above every minute, so that a minute taken from it has sixteen digits and the newest sorts first as text. */
const COUNTDOWN = 8_000_000_000_000_000;
const FOUND = { minute: `(${COUNTDOWN}-CAST(substr(f.value,1,16) AS INTEGER))`, project: 'substr(f.value,18)' } as const;
/** A head's machine and agent's sessions in one Project, by receipt. */
const receiptsIn = (project: string) => `sessions s INDEXED BY idx_sessions_project_receipt WHERE s.project_id=${project} AND s.machine_id=h.machine_id AND s.agent IS ${AGENT}`;
/**
 * One row a machine and agent: the newest receipt minute among the admitted Projects, the lower Project and then session
 * on a tie. A head is the newest across the server, so one in an admitted Project is also the newest of those; only a
 * machine and agent whose head lies outside them seeks each admitted Project's own newest. `f.value` is then one text that
 * sorts by minute and then Project, null where no admitted Project holds a capture, and empty where the head itself serves.
 */
const recency = (name: string, heads: string) => admittedStatement<CaptureRecencyRow>(`captureRecency.${name}`, `,
  seen AS MATERIALIZED (SELECT project_id FROM v)
  SELECT h.machine_id,${AGENT} AS agent,
    CASE f.value WHEN '' THEN h.last_received_at ELSE ${FOUND.minute} END AS minute,
    CASE f.value WHEN '' THEN h.project_id ELSE ${FOUND.project} END AS project_id,
    CASE f.value WHEN '' THEN (SELECT s.last_received_at FROM sessions s WHERE s.project_id=h.project_id AND s.session_id=h.session_id)
      ELSE (SELECT s.last_received_at FROM ${receiptsIn(FOUND.project)} AND s.last_received_at>=${FOUND.minute} ORDER BY s.session_id LIMIT 1) END AS last_event_at
  FROM ${heads} CROSS JOIN json_each(json_array(CASE WHEN h.project_id IN (SELECT project_id FROM seen) THEN ''
    ELSE (SELECT MIN((${COUNTDOWN}-(SELECT ${receiptMinuteSql('s.last_received_at')} FROM ${receiptsIn('p.project_id')} ORDER BY s.last_received_at DESC LIMIT 1))||':'||p.project_id) FROM seen p) END)) f
  WHERE f.value IS NOT NULL`, { archived: true });

const listed = recency('listed', HEADS.listed);
const own = recency('own', HEADS.own);
const every = recency('every', HEADS.every);

/** Text in order, with none before any. */
const ascending = (a: string | null, b: string | null): number => a === b ? 0 : a === null || (b !== null && a < b) ? -1 : 1;

/** Which machines a read of capture covers: the ones it lists, or every one in a scope. */
export type CaptureMachines = { machineIds: readonly string[] } | MachineScope;

/** The newest capture of each machine and agent in the admitted Projects, archived ones included, most recent first. */
export async function captureRecencyRows(db: RelationalStore, admitted: AdmittedProjects, machines: CaptureMachines): Promise<CaptureRecencyRow[]> {
  const bind = (statement: typeof every, values: Record<string, BindValue>) => bindNamed(statement, { ...admittedProjectsBinds(admitted), ...values });
  const [rows] = await readSet(db, 'machineIds' in machines ? bind(listed, { machines: JSON.stringify(machines.machineIds) })
    : machines.all ? bind(every, {}) : bind(own, { member: machines.memberId }));
  // Ordered here: the database would read every row a second time to sort them.
  return rows.sort((a, b) => b.last_event_at - a.last_event_at || ascending(a.machine_id, b.machine_id) || ascending(a.agent, b.agent));
}
