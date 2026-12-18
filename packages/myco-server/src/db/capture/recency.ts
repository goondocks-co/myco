import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, MachineScope } from '../../read/scope.js';
import { admittedStatement, bindNamed } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { readSet, type BindValue } from '../index.js';
import { receiptMinuteSql } from '../schema-v708.js';

/** A machine and agent's sessions in one Project, by receipt. */
const receiptsOf = (project: string, machine: string) => `sessions s INDEXED BY idx_sessions_project_receipt WHERE s.project_id=${project}.project_id AND s.machine_id=${machine}.machine_id AND s.agent IS ${machine}.agent`;

/** A machine and agent's newest capture: the minute it is ranked by, and its session's exact receipt. */
export interface CaptureRecencyRow { machine_id: string; agent: string | null; last_event_at: number; minute: number; project_id: string }

/** Whose heads: the machines listed, a member's own, or every one that captured. */
const HEADS = {
  listed: 'json_each({machines}) m CROSS JOIN machine_capture_heads h ON h.machine_id=m.value',
  own: 'machine_claims m INDEXED BY idx_machine_claims_member CROSS JOIN machine_capture_heads h ON h.machine_id=m.machine_id WHERE m.member_id={member}',
  every: 'machine_capture_heads h',
} as const;

/**
 * One row a machine and agent: the newest receipt minute among the admitted Projects, the lower Project and then session
 * on a tie. A head is the newest across the server, so one in an admitted Project is also the newest of those; only a
 * machine and agent whose head lies outside them seeks each admitted Project's own newest.
 */
const recency = (name: string, heads: string) => admittedStatement<CaptureRecencyRow>(`captureRecency.${name}`, `,
  head AS MATERIALIZED (SELECT h.machine_id,json_extract(h.agent_json,'$') AS agent,h.project_id,h.session_id,h.last_received_at AS minute,
    EXISTS (SELECT 1 FROM v WHERE v.project_id=h.project_id) AS admitted FROM ${heads}),
  newest AS MATERIALIZED (SELECT v.project_id,h.machine_id,h.agent,(SELECT s.last_received_at FROM ${receiptsOf('v', 'h')} ORDER BY s.last_received_at DESC LIMIT 1) AS at
    FROM head h CROSS JOIN v WHERE h.admitted=0),
  ranked AS (SELECT project_id,machine_id,agent,${receiptMinuteSql('at')} AS minute,
    ROW_NUMBER() OVER (PARTITION BY machine_id,agent ORDER BY ${receiptMinuteSql('at')} DESC,project_id) AS place FROM newest WHERE at IS NOT NULL)
  SELECT h.machine_id,h.agent,h.minute,h.project_id,s.last_received_at AS last_event_at
    FROM head h CROSS JOIN sessions s ON s.project_id=h.project_id AND s.session_id=h.session_id WHERE h.admitted=1
  UNION ALL SELECT r.machine_id,r.agent,r.minute,r.project_id,
    (SELECT s.last_received_at FROM ${receiptsOf('r', 'r')} AND s.last_received_at>=r.minute ORDER BY s.session_id LIMIT 1)
    FROM ranked r WHERE r.place=1
  ORDER BY last_event_at DESC,machine_id,agent`, { archived: true });

const listed = recency('listed', HEADS.listed);
const own = recency('own', HEADS.own);
const every = recency('every', HEADS.every);

/** Which machines a read of capture covers: the ones it lists, or every one in a scope. */
export type CaptureMachines = { machineIds: readonly string[] } | MachineScope;

/** The newest capture of each machine and agent in the admitted Projects, archived ones included, most recent first. */
export async function captureRecencyRows(db: RelationalStore, admitted: AdmittedProjects, machines: CaptureMachines): Promise<CaptureRecencyRow[]> {
  const bind = (statement: typeof every, values: Record<string, BindValue>) => bindNamed(statement, { ...admittedProjectsBinds(admitted), ...values });
  const [rows] = await readSet(db, 'machineIds' in machines ? bind(listed, { machines: JSON.stringify(machines.machineIds) })
    : machines.all ? bind(every, {}) : bind(own, { member: machines.memberId }));
  return rows;
}
