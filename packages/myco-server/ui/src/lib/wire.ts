/**
 * What several pages read of the server itself: its status, Projects, runners and the signed-in account. Held to the server's answers by
 * `tests/myco-server/wire-types/status.ts`, as the `wire.ts` of each feature is by the file named after it there.
 * This file imports only types, so that check can read it outside the dashboard.
 */
import type { BudgetStatus } from '@goondocks/myco-shared/budget-status';
import type { FleetQueue, RunnerFleetRecord } from '@goondocks/myco-shared/runner-fleet';
import type { contactOutcome } from '@goondocks/myco-shared/vocabulary';

/** A machine's reported harness wiring on Health. */
export interface MachineHarnessHealth {
  id: string;
  provisioned: true;
  state: 'ready' | 'held_elsewhere' | 'binary_missing' | 'unwritable' | 'trust_required' | 'repair_failed';
  ranAt?: number;
  hookRepairAt?: number;
  action?: string;
  toolsDeployment?: string;
  machineId: string;
  machineName: string | null;
}

/** One machine and agent: when it last sent anything, and the Project that capture landed in. */
export interface CaptureRow {
  machineId: string;
  /** The machine's name, served to the member it belongs to alone; null to anyone else, and while it has none. */
  machineName: string | null;
  /** The member the machine belongs to, served to every viewer; Myco's own runtime is named Myco. */
  member: { id: string; label: string | null } | null;
  agent: string | null;
  lastEventAt: number;
  projectId: string;
}

/** `GET /api/status`. What the server spends, learns, queues and stores (`learning`, `budget`, `workers`, `transcriptBacklog`) is sent to an administrator alone. */
export interface StatusResponse {
  /** Learning's status line, and its last completion as an instant this screen words; null when nothing has completed, absent when unread. */
  learning?: {
    line: string; lastCompleted?: { at: number; reason: string } | null;
    /** Sessions ready to learn from and turns waiting for a summary; `building` while the counts catch up, when each is a lower bound. */
    dueSessions?: number; turnsAwaitingCards?: number; readyProjects?: number; state?: 'ready' | 'building';
    /** Sessions closed without being learned: a record of the past, not work waiting. */
    agedOutSessions?: number;
    /** Whether Myco learns by itself, and whether something holds what waits now; `line` says which. */
    automatic?: boolean; held?: boolean;
  } | null;
  budget?: BudgetStatus;
  /** How far the move of existing sessions to the current view format has come. */
  harnesses?: MachineHarnessHealth[];
  database?: { readable: boolean };
  /** The Myco release this server runs, or `source` for a development build. */
  release?: string;
  schema: { expected: number; found: number | null; matches: boolean };
  /** The target this Deployment runs on, as it names itself (`cloudflare`, `bun`), or null when it has no platform descriptor. */
  target: string | null;
  capabilities: Capability[];
  workers?: WorkerStatus;
  /** Transcripts stored and not yet read into sessions, or null where the store could not be read. */
  transcriptBacklog?: { state: 'building' } | { state?: 'ready'; limited?: true; transcripts: number; bytes: number; imported: { transcripts: number; bytes: number } } | null;
  projects: ProjectReceipt[];
  /** When each machine's agents last sent anything, most recent first. */
  capture?: CaptureRow[];
  /** The facts above that could not be read, so their absence says nothing. */
  unavailable?: string[];
}

/** A harness a worker reported offering, and whether the worker reported it logged in. Its own probe, not a provider check. */
export interface ReportedHarness {
  id: string;
  authenticated: boolean;
}

/** One worker, as the Deployment last heard from it and as its leases stand now. */
export interface WorkerRow {
  runner?: { id: string; name: string; state: 'enabled' | 'paused' | 'removed' } | null;
  credentialId: string;
  machineId: string | null;
  /** Null when the stored report could not be read; an empty list is a worker reporting none. */
  offers: ReportedHarness[] | null;
  capabilities: string[] | null;
  lastReason: typeof contactOutcome.values[number] | null;
  runnerDetails?: RunnerFleetRecord;
  /** 0 when this worker has never been recorded — a lease holder from before contacts were kept. */
  lastSeenAt: number;
  busy: { runId: string; projectId: string; task: string | null; leaseExpiresAt: number } | true | null;
  eligible: boolean;
  recent: boolean;
}

/**
 * `available` is read before any number here: a Deployment whose store could
 * not be questioned answers zeros, and those zeros mean "not known" rather than
 * "none attached".
 */
export interface WorkerStatus {
  queue?: FleetQueue;
  observedAt?: number;
  available: boolean;
  workersBusy: number | null;
  runsQueued: number | null;
  recentWithinMs: number;
  fleet: WorkerRow[] | null;
}

export interface Capability {
  capability: string;
  label: string;
  present: boolean;
  operatorNames: readonly string[];
}

export interface ProjectReceipt {
  projectId: string;
  lastActivityAt: number | null;
  sessionCount: number;
  archivedAt: number | null;
}

/** `GET /api/projects`. */
export interface ProjectSummary {
  projectId: string;
  name: string;
  createdAt: number;
  sessionCount: number;
  lastActivityAt: number | null;
  archivedAt: number | null;
  /** Who archived it; sent to an administrator alone. */
  archivedBy?: string | null;
}

export interface ProjectsResponse {
  projects: ProjectSummary[];
}

/** One registered runner, its reported update state, and its pending command. */
export type RunnerRow = RunnerFleetRecord;

/** `GET /auth/me`: the signed-in account and the member it is linked to, or null. A 401 is the signed-out state. */
export interface Me {
  sub: string;
  login: string;
  owner: boolean;
  member: { id: string; label: string | null; role: 'admin' | 'member' } | null;
  /** What the server reads for this viewer: their role and Projects, as one digest. Null without a member. */
  viewerScope: string | null;
  membership: { state: 'active' | 'inactive' | 'unlinked' | 'unclaimed'; reason: string | null };
  permissions: DashboardPermissions;
}

export interface DashboardPermissions {
  runners: Permission;
  settings: Permission;
  keys: Permission;
  people: Permission;
  roles: Permission;
  projects: Permission;
  backups: Permission;
  machines: ScopedPermission<'all' | 'own' | 'none'>;
  machineSettings: ScopedPermission<'all' | 'own' | 'none'>;
  runsCancel: ScopedPermission<'all' | 'own' | 'none'>;
  raw: ScopedPermission<'own' | 'none'>;
}

export interface Permission { allowed: boolean; reason: string | null }

export interface ScopedPermission<Scope extends string> { scope: Scope; reason: string | null }

/** `GET /api/runners`: active runners, and to an administrator the server's queue. */
export interface FleetAnswer {
  observedAt: number;
  runners: RunnerRow[];
  queue?: FleetQueue;
  cursor?: string | null;
  totals?: { active: number };
}
