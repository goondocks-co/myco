import { assertion, commitNamed, read, readSet, refusalCode, refused, write, type Bound } from '../index.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { MachineScope } from '../../read/scope.js';
import { machineNameSql } from '../identity/machine-claim.js';
import { machineInContactSql } from './machine-contact.js';

interface HarnessCaptureRow { machine_id: string; agent: string; at: number }
interface MachineActivityRow { machine_id: string; at: number }

/** One machine's reported harness, with the trust state the Deployment keeps for it. */
export interface HarnessReportRow {
  machine_id: string;
  harness: string;
  state: string;
  action: string | null;
  ran_at: number | null;
  hook_repair_at: number | null;
  tools_deployment: string | null;
  activity_scope: string | null;
  since_at: number;
  trust_epoch: number;
  capability_hash: string;
}

const COLUMNS = 'machine_id,harness,state,action,ran_at,hook_repair_at,tools_deployment,activity_scope,since_at,trust_epoch,capability_hash';

const machineReportRead = read<[machine: string], HarnessReportRow>({ name: 'runners.machineHarnessReport',
  sql: `SELECT ${COLUMNS} FROM machine_harness_reports WHERE machine_id=?1 ORDER BY position` });
const reportRevisionRead = read<[machine: string], { revision: number }>({ name: 'runners.harnessReportRevision',
  sql: `SELECT harness_revision AS revision FROM machine_head WHERE machine_id=?1` });

/** The machine's harnesses and the report revision they were read at, for the writer's compare-and-set. */
export async function machineHarnessState(db: RelationalStore, machineId: string): Promise<{ revision: number; rows: HarnessReportRow[] }> {
  const [rows, revision] = await readSet(db, machineReportRead.bind(machineId), reportRevisionRead.bind(machineId));
  return { revision: revision[0]?.revision ?? 0, rows };
}

const reportMoved = refusalCode('harness_report_moved');
const reportCurrent = assertion<[machine: string, revision: number]>({ name: 'runners.harnessReportCurrent', refusal: reportMoved,
  when: 'COALESCE((SELECT harness_revision FROM machine_head WHERE machine_id=?1),0)=?2' });
const advanceReport = write<[machine: string, revision: number]>({ name: 'runners.advanceHarnessReport', sql:
  `INSERT INTO machine_head(machine_id,harness_revision) VALUES(?1,?2)
    ON CONFLICT(machine_id) DO UPDATE SET harness_revision=excluded.harness_revision` });
const dropUnreported = write<[machine: string, harnesses: string]>({ name: 'runners.dropUnreportedHarnesses', sql:
  'DELETE FROM machine_harness_reports WHERE machine_id=?1 AND harness NOT IN (SELECT value FROM json_each(?2))' });

export interface HarnessRowWrite {
  harness: string;
  state: string;
  action: string | null;
  ranAt: number | null;
  hookRepairAt: number | null;
  toolsDeployment: string | null;
  activityScope: string | null;
  sinceAt: number;
  trustEpoch: number;
  capabilityHash: string;
}

const putHarness = write<[machine: string, harness: string, position: number, state: string, action: string | null, ranAt: number | null, hookRepairAt: number | null,
  toolsDeployment: string | null, activityScope: string | null, sinceAt: number, trustEpoch: number, revision: number, hash: string, now: number]>({ name: 'runners.putHarnessReport', sql:
  `INSERT INTO machine_harness_reports(machine_id,harness,position,state,action,ran_at,hook_repair_at,tools_deployment,activity_scope,since_at,trust_epoch,report_revision,capability_hash,reported_at)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
    ON CONFLICT(machine_id,harness) DO UPDATE SET position=excluded.position,state=excluded.state,action=excluded.action,ran_at=excluded.ran_at,
      hook_repair_at=excluded.hook_repair_at,tools_deployment=excluded.tools_deployment,activity_scope=excluded.activity_scope,since_at=excluded.since_at,
      trust_epoch=excluded.trust_epoch,report_revision=excluded.report_revision,capability_hash=excluded.capability_hash,reported_at=excluded.reported_at
    WHERE (machine_harness_reports.position,machine_harness_reports.ran_at,machine_harness_reports.since_at,machine_harness_reports.trust_epoch,machine_harness_reports.capability_hash)
      IS NOT (excluded.position,excluded.ran_at,excluded.since_at,excluded.trust_epoch,excluded.capability_hash)` });

/**
 * Replace a machine's harness rows, provided the report revision still reads `revision`. Answers false when it moved,
 * and then the rows stand as they are. A harness whose capability, order, run time and trust state are all unchanged keeps its row.
 */
export async function commitHarnessReport(db: RelationalStore, machineId: string, revision: number, rows: readonly HarnessRowWrite[], now: number): Promise<boolean> {
  const next = revision + 1;
  const statements: Record<string, Bound | readonly Bound[]> = {
    current: reportCurrent.bind(machineId, revision),
    advance: advanceReport.bind(machineId, next),
    drop: dropUnreported.bind(machineId, JSON.stringify(rows.map(row => row.harness))),
    rows: rows.map((row, position) => putHarness.bind(machineId, row.harness, position, row.state, row.action, row.ranAt, row.hookRepairAt, row.toolsDeployment,
      row.activityScope, row.sinceAt, row.trustEpoch, next, row.capabilityHash, now)),
  };
  try {
    await commitNamed(db, statements);
    return true;
  } catch (error) {
    if (refused(error, reportMoved)) return false;
    throw error;
  }
}

/** Live start evidence after the machine's oldest pending trust epoch. */
export async function machineHarnessCaptureSince(db: RelationalStore, machineId: string, since: number): Promise<Array<{ agent: string; at: number }>> {
  return (await readSet(db, machineHarnessCaptureSinceRead.bind(machineId, since)))[0];
}

/** Live session starts created after an outstanding trust report, without a silence lookback cutoff. */
export async function trustConfirmationCapture(db: RelationalStore, machines: MachineScope, since: number): Promise<HarnessCaptureRow[]> {
  return (await readSet(db, machines.all ? trustConfirmationCaptureRead.bind(since) : ownTrustConfirmationCaptureRead.bind(machines.memberId, since)))[0];
}

const machineHarnessCaptureSinceRead = read<[machine: string, since: number], { agent: string; at: number }>({
  name: 'runners.machineHarnessCaptureSince', sql: `SELECT json_extract(agent_json,'$') AS agent,last_trust_start_at AS at
    FROM machine_capture_heads WHERE machine_id=?1 AND agent_json<>'null' AND last_trust_start_at>?2` });

const provisionedRowsSql = (where: string) => `SELECT ${COLUMNS.split(',').map(column => `r.${column}`).join(',')} FROM machine_harness_reports r
    JOIN machine_claims mc ON mc.machine_id = r.machine_id
    JOIN members m ON m.id = mc.member_id WHERE m.revoked_at IS NULL${where} ORDER BY r.machine_id, r.position`;
const provisionedRowsRead = read<[], HarnessReportRow>({ name: 'runners.provisionedHarnessReportRows', sql: provisionedRowsSql('') });
/** A member's machines as `mc`, found from their claims by the member at `?1`, so a read of them costs what those hold. */
const OWN_MACHINES = 'machine_claims mc INDEXED BY idx_machine_claims_member';
/** The reports of the member's own machines. */
const ownRowsSql = (where: string) => `SELECT ${COLUMNS.split(',').map(column => `r.${column}`).join(',')} FROM ${OWN_MACHINES}
    CROSS JOIN members m ON m.id=mc.member_id CROSS JOIN machine_harness_reports r ON r.machine_id=mc.machine_id
    WHERE mc.member_id=?1 AND m.revoked_at IS NULL${where} ORDER BY r.machine_id,r.position`;
const ownRowsRead = read<[member: string], HarnessReportRow>({ name: 'runners.ownHarnessReportRows', sql: ownRowsSql('') });
/** The reports of machines in contact at `now`: a former machine's last report can no longer be acted on. */
const contactedRowsRead = read<[now: number], HarnessReportRow>({ name: 'runners.contactedHarnessReportRows',
  sql: provisionedRowsSql(` AND ${machineInContactSql('r.machine_id', '?1')}`) });
const ownContactedRowsRead = read<[member: string, now: number], HarnessReportRow>({ name: 'runners.ownContactedHarnessReportRows',
  sql: ownRowsSql(` AND ${machineInContactSql('r.machine_id', '?2')}`) });

const latestHarnessCaptureRead = read<[], Omit<HarnessCaptureRow, 'at'> & { at: number | null }>({ name: 'runners.latestHarnessCapture', sql: `SELECT r.machine_id, r.harness AS agent,h.last_live_received_at AS at
      FROM machine_harness_reports r
      LEFT JOIN machine_capture_heads h ON h.machine_id=r.machine_id AND h.agent_json=json_quote(r.harness)
      JOIN machine_claims mc ON mc.machine_id = r.machine_id
      JOIN members m ON m.id = mc.member_id WHERE m.revoked_at IS NULL` });

const ownLatestHarnessCaptureRead = read<[member: string], Omit<HarnessCaptureRow, 'at'> & { at: number | null }>({ name: 'runners.ownLatestHarnessCapture', sql: `SELECT r.machine_id,r.harness AS agent,h.last_live_received_at AS at
      FROM ${OWN_MACHINES} CROSS JOIN machine_harness_reports r ON r.machine_id=mc.machine_id
      LEFT JOIN machine_capture_heads h ON h.machine_id=r.machine_id AND h.agent_json=json_quote(r.harness) WHERE mc.member_id=?1` });

/** Each provisioned machine/harness pair's latest live receipt. */
export async function latestHarnessCapture(db: RelationalStore): Promise<HarnessCaptureRow[]> {
  const rows = (await readSet(db, latestHarnessCaptureRead.bind()))[0];
  return rows.filter((row): row is HarnessCaptureRow => row.at !== null);
}

const recentMachineCaptureRead = read<[since: number], MachineActivityRow>({ name: 'runners.recentMachineCapture', sql: `SELECT machine_id,MAX(last_live_received_at) AS at FROM machine_capture_heads
    WHERE last_live_received_at>=?1 GROUP BY machine_id` });

const ownRecentMachineCaptureRead = read<[member: string, since: number], MachineActivityRow>({ name: 'runners.ownRecentMachineCapture', sql: `SELECT h.machine_id,MAX(h.last_live_received_at) AS at
    FROM ${OWN_MACHINES} CROSS JOIN machine_capture_heads h ON h.machine_id=mc.machine_id WHERE mc.member_id=?1 AND h.last_live_received_at>=?2 GROUP BY h.machine_id` });

/** Current live heads establish machine activity, including an unprovisioned harness. */
export const recentMachineCapture = async (db: RelationalStore, since: number): Promise<MachineActivityRow[]> => (await readSet(db, recentMachineCaptureRead.bind(since)))[0];

const trustConfirmationCaptureRead = read<[since: number], HarnessCaptureRow>({ name: 'runners.trustConfirmationCapture', sql: `SELECT h.machine_id,r.harness AS agent,h.last_trust_start_at AS at
    FROM machine_harness_reports r JOIN machine_capture_heads h ON h.machine_id=r.machine_id AND h.agent_json=json_quote(r.harness)
    WHERE r.state='trust_required' AND h.last_trust_start_at>?1` });
const ownTrustConfirmationCaptureRead = read<[member: string, since: number], HarnessCaptureRow>({ name: 'runners.ownTrustConfirmationCapture', sql: `SELECT h.machine_id,r.harness AS agent,h.last_trust_start_at AS at
    FROM ${OWN_MACHINES} CROSS JOIN machine_harness_reports r ON r.machine_id=mc.machine_id JOIN machine_capture_heads h ON h.machine_id=r.machine_id AND h.agent_json=json_quote(r.harness)
    WHERE mc.member_id=?1 AND r.state='trust_required' AND h.last_trust_start_at>?2` });

interface ClaimedMachineName { machine_id: string; label: string | null; member_id: string }
const claimedMachineNamesRead = read<[], ClaimedMachineName>({ name: 'runners.claimedMachineNames', sql: `SELECT mc.machine_id, ${machineNameSql('mc')} AS label, mc.member_id FROM machine_claims mc` });
const ownMachineNamesRead = read<[member: string], ClaimedMachineName>({ name: 'runners.ownClaimedMachineNames', sql: `SELECT mc.machine_id, ${machineNameSql('mc')} AS label, mc.member_id FROM machine_claims mc WHERE mc.member_id=?1` });

/** Harnesses reported by the machines in scope that are in contact at `now`, each pair's latest live capture, machine capture since `since`, and names, in one snapshot. */
export async function harnessSignalRows(db: RelationalStore, machines: MachineScope, since: number, now: number) {
  if (machines.all) return readSet(db, contactedRowsRead.bind(now), latestHarnessCaptureRead.bind(), recentMachineCaptureRead.bind(since), claimedMachineNamesRead.bind());
  const { memberId } = machines;
  return readSet(db, ownContactedRowsRead.bind(memberId, now), ownLatestHarnessCaptureRead.bind(memberId), ownRecentMachineCaptureRead.bind(memberId, since), ownMachineNamesRead.bind(memberId));
}

const ownReportsRead = read<[member: string], { mark: string }>({ name: 'runners.ownReportsMark',
  sql: `SELECT COUNT(*)||'.'||COALESCE(SUM(h.harness_revision),0) AS mark FROM ${OWN_MACHINES} LEFT JOIN machine_head h ON h.machine_id=mc.machine_id WHERE mc.member_id=?1` });
/** Moves with every report of the member's own machines, and when one is claimed or given up. */
export const ownReportsMark = async (db: RelationalStore, memberId: string): Promise<string> => (await readSet(db, ownReportsRead.bind(memberId)))[0][0]!.mark;

/** Each harness the machines in scope reported, and those machines' names and claimants. */
export async function harnessHealthRows(db: RelationalStore, machines: MachineScope) {
  return machines.all ? readSet(db, provisionedRowsRead.bind(), claimedMachineNamesRead.bind())
    : readSet(db, ownRowsRead.bind(machines.memberId), ownMachineNamesRead.bind(machines.memberId));
}
