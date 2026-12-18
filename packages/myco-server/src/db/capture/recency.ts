import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, MachineScope } from '../../read/scope.js';
import { admittedStatement, bindNamed } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { readSet, type BindValue } from '../index.js';
import { receiptMinuteSql } from '../schema-v708.js';

/** A machine and agent's sessions in one Project, by receipt. */
const receiptsOf = (project: string, machine: string, agent: string) => `sessions s INDEXED BY idx_sessions_project_receipt WHERE s.project_id=${project} AND s.machine_id=${machine} AND s.agent IS ${agent}`;

/** A machine and agent's newest capture: the minute it is ranked by, and its session's exact receipt. */
export interface CaptureRecencyRow { machine_id: string; agent: string | null; last_event_at: number; minute: number; project_id: string }

/** Whose heads: the machines listed, a member's own, or every one that captured. */
const HEADS = {
  listed: 'json_each({machines}) m CROSS JOIN machine_capture_heads h ON h.machine_id=m.value',
  own: 'machine_claims m INDEXED BY idx_machine_claims_member CROSS JOIN machine_capture_heads h ON h.machine_id=m.machine_id AND m.member_id={member}',
  every: 'machine_capture_heads h',
} as const;

const AGENT = "json_extract(h.agent_json,'$')";
/** Above every minute, so that a minute taken from it has sixteen digits and the newest sorts first as text. */
const COUNTDOWN = 8_000_000_000_000_000;
/**
 * One row a machine and agent: the newest receipt minute among the admitted Projects, the lower Project and then session
 * on a tie. A head is the newest across the server, so one in an admitted Project is also the newest of those; only a
 * machine and agent whose head lies outside them seeks each admitted Project's own newest, kept as one text that sorts
 * by minute and then Project.
 */
const recency = (name: string, heads: string) => admittedStatement<CaptureRecencyRow>(`captureRecency.${name}`, `,
  seen AS MATERIALIZED (SELECT project_id FROM v),
  missed AS MATERIALIZED (SELECT h.machine_id,${AGENT} AS agent,(SELECT MIN((${COUNTDOWN}-(SELECT ${receiptMinuteSql('s.last_received_at')}
      FROM ${receiptsOf('p.project_id', 'h.machine_id', AGENT)} ORDER BY s.last_received_at DESC LIMIT 1))||':'||p.project_id) FROM seen p) AS newest
    FROM ${heads} WHERE h.project_id NOT IN (SELECT project_id FROM seen)),
  found AS (SELECT machine_id,agent,substr(newest,18) AS project_id,${COUNTDOWN}-CAST(substr(newest,1,16) AS INTEGER) AS minute FROM missed WHERE newest IS NOT NULL)
  SELECT h.machine_id,${AGENT} AS agent,h.last_received_at AS minute,h.project_id,s.last_received_at AS last_event_at
    FROM ${heads} CROSS JOIN sessions s ON s.project_id=h.project_id AND s.session_id=h.session_id WHERE h.project_id IN (SELECT project_id FROM seen)
  UNION ALL SELECT f.machine_id,f.agent,f.minute,f.project_id,
    (SELECT s.last_received_at FROM ${receiptsOf('f.project_id', 'f.machine_id', 'f.agent')} AND s.last_received_at>=f.minute ORDER BY s.session_id LIMIT 1) FROM found f`, { archived: true });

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
