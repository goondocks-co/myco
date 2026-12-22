/** Canonical machine summaries and activity, scoped to claims owned by the viewer. */
import type { RelationalStore } from '../core/adapters.js';
import { captureRecencyWindow } from './capture.js';
import { clampLimit, decodeCursor, encodeCursor, page, type AdmittedProjects, type MachineScope, type Page } from './scope.js';
import type { ActivityRow } from './credentials.js';
import { claimOf, claimPage, machineCredentialFacts, machineEvents, type ClaimRow } from '../db/runners/machines.js';

interface MachineCapture {
  agent: string | null;
  lastEventAt: number;
  projectId: string;
}

type MachineStanding = 'allowed' | 'stopped' | 'replayed' | 'expired';

export interface MachineRow {
  machineId: string;
  name: string | null;
  live: boolean;
  member: { id: string; label: string | null; revoked: boolean };
  /** The Myco release its member last reported, or null while it has reported none. */
  release: string | null;
  claimedAt: number;
  credentialCount: number;
  liveCredentialCount: number;
  /** The bytes it stored, across every Project: told to an administrator alone. */
  bytesWritten?: number;
  firstSeenAt: number;
  standing: MachineStanding;
  stoppedBy: string | null;
  capture: MachineCapture[];
  lastCaptureAt: number | null;
}

/** `building` would say capture times may still be incomplete; they are read from the sessions themselves, so they never are. */
export type MachineFacts = 'ready' | 'building';

export type { MachineScope };

/** A claim is paged by immutable claim time and id; credential history never drives the page. */
export async function listMachines(
  db: RelationalStore, nowMs: number, scope: MachineScope, admitted: AdmittedProjects, opts: { limit?: number; cursor?: string } = {},
): Promise<{ machines: MachineRow[]; cursor: string | null; contactFacts: MachineFacts }> {
  const limit = clampLimit(opts.limit);
  const after = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
  if (opts.cursor !== undefined && after === null) return { machines: [], cursor: null, contactFacts: 'ready' };
  const claims = await claimPage(db, scope, limit + 1, after);
  const visible = claims.slice(0, limit);
  if (visible.length === 0) return { machines: [], cursor: null, contactFacts: 'ready' };
  const machines = await summarize(db, nowMs, visible, admitted, scope.all);
  const last = visible[visible.length - 1]!;
  return { machines, cursor: claims.length > limit ? encodeCursor(last.claimed_at, last.machine_id) : null, contactFacts: 'ready' };
}

/** One machine's summary when the scope may see its claim, else null: the same facts a page of them carries. */
export async function machineSummary(db: RelationalStore, nowMs: number, scope: MachineScope, admitted: AdmittedProjects, machineId: string): Promise<{ machine: MachineRow; contactFacts: MachineFacts } | null> {
  const claim = await claimOf(db, scope, machineId);
  if (claim === null) return null;
  const [machine] = await summarize(db, nowMs, [claim], admitted, scope.all);
  return { machine: machine!, contactFacts: 'ready' };
}

/** Each claim with its credentials' standing and what it captured lately in the admitted Projects. */
async function summarize(db: RelationalStore, nowMs: number, visible: readonly ClaimRow[], admitted: AdmittedProjects, volume: boolean): Promise<MachineRow[]> {
  const ids = visible.map((row) => row.machine_id);
  const [credentials, { recent, older }] = await Promise.all([
    machineCredentialFacts(db, nowMs, ids, volume),
    captureRecencyWindow(db, nowMs, admitted, { machineIds: ids }),
  ]);
  const byId = new Map(credentials.map((row) => [row.machine_id, row]));
  // A machine silent for longer than the window shows when it last captured and nothing more, to the minute.
  const silentSince = new Map([...older].reverse().map((row) => [row.machine_id, row.minute]));
  const capture = new Map<string, MachineCapture[]>();
  for (const row of recent) {
    const machineId = String(row.machine_id);
    const held = capture.get(machineId) ?? [];
    held.push({ agent: row.agent == null ? null : String(row.agent), lastEventAt: Number(row.last_event_at), projectId: String(row.project_id) });
    capture.set(machineId, held);
  }
  return visible.map((row): MachineRow => {
    const machineId = row.machine_id;
    const cred = byId.get(machineId);
    const liveCredentialCount = Number(cred?.live_count ?? 0);
    const standing: MachineStanding = liveCredentialCount > 0 ? 'allowed'
      : row.member_revoked_at != null ? 'stopped'
        : cred?.newest_revoked_at == null ? 'expired'
        : cred.newest_revoked_by === 'lineage-replay' ? 'replayed' : 'stopped';
    const captured = capture.get(machineId) ?? [];
    return {
      machineId, name: row.label ?? cred?.live_label ?? null,
      live: liveCredentialCount > 0,
      member: { id: row.member_id, label: row.member_label, revoked: row.member_revoked_at != null },
      release: row.release,
      claimedAt: row.claimed_at, credentialCount: Number(cred?.credential_count ?? 0), liveCredentialCount,
      ...(volume ? { bytesWritten: Number(cred?.bytes_written ?? 0) } : {}), firstSeenAt: Number(cred?.first_seen_at ?? row.claimed_at), standing,
      stoppedBy: standing === 'stopped' && cred?.newest_revoked_at != null && cred.newest_revoked_by != null ? String(cred.newest_revoked_by) : null,
      capture: captured, lastCaptureAt: captured[0]?.lastEventAt ?? silentSince.get(machineId) ?? null,
    };
  });
}

/** What a machine wrote in the Projects its reader is admitted to. Its credentials' indexed pages merge behind one statement. */
export async function machineActivity(
  db: RelationalStore,
  machineId: string,
  scope: MachineScope,
  admitted: AdmittedProjects,
  opts: { limit?: number; cursor?: string } = {},
): Promise<Page<ActivityRow>> {
  const limit = clampLimit(opts.limit);
  const after = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
  if (opts.cursor !== undefined && after === null) return { rows: [], cursor: null };
  const results = await machineEvents(db, machineId, scope.all ? null : scope.memberId, admitted, limit + 1, after === null ? null : { at: after.createdAt, ...cursorEvent(after.id) });
  const rows = results.map(
    (r): ActivityRow => ({ eventId: r.event_id, projectId: r.project_id, sessionId: r.session_id, kind: r.kind, createdAt: r.created_at, receivedAt: r.received_at }),
  );
  return page(rows, limit, (r) => ({ createdAt: r.createdAt, id: `${r.projectId}:${r.eventId}` }));
}

function cursorEvent(value: string): { project: string; event: string } {
  const split = value.indexOf(':');
  return { project: value.slice(0, split), event: value.slice(split + 1) };
}
