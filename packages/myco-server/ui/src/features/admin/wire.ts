/**
 * The shapes the admin pages read of members, invitations, machines'
 * credentials and access keys, as the server sends them.
 *
 * The dashboard cannot import the server's declarations (their modules carry
 * runtime imports its build does not), so they are declared here over the
 * shared vocabulary's types, and `tests/myco-server/wire-types/admin.ts` holds each to the
 * server's own under `typecheck:tests`.
 */
import type { CredentialPurpose, membershipStart, membershipUpgradePhase, membershipUpgradeSource } from '@goondocks/myco-shared/vocabulary';

/** `GET /api/members`, as every member reads it: one of the people on the server now, by name. */
export interface PersonRow {
  id: string;
  label: string | null;
}

/** `GET /api/members`, as an administrator reads it: one member of the Deployment, removed ones included. */
export interface MemberRow extends PersonRow {
  /** What this member may do. A worker's credential must belong to an admin, which is what makes a claim from it admissible. */
  role: 'admin' | 'member';
  /** The server's current ownership reference, when one is recorded. */
  effectiveRole: 'owner' | 'admin' | 'member';
  /** Revision to review before changing this member's role. */
  roleRevision: string;
  /** Whether a GitHub account is connected. */
  linked: boolean;
  createdAt: number;
  /** When they accepted what joining shares; null where they joined without being asked. */
  acceptedAt: number | null;
  revokedAt: number | null;
  revokedBy: string | null;
  /** Brought in held by a restore from another server: listed apart from those removed here, unable to sign in until the owner re-admits them. */
  awaitingAdmission?: boolean;
  /** How many of this member's own runtimes authenticate now; null while the server is still counting. */
  liveCredentials: number | null;
  /** How many of this member's machines may write now; null while the server is still counting. */
  liveMachines: number | null;
  /** The instant the counts describe and whether it is counted yet. */
  runtimeFreshness?: { state: 'ready' | 'building'; asOf: number };
  /**
   * The account Myco's own work signs in as, which is no person. The server
   * marks it once it sends the flag; until then the admin pages know it by its
   * id (`isSystemMember`).
   */
  system?: boolean;
  /** How many projects this person is in; null to a reader who is not an admin. */
  projects?: number | null;
}

/** One person in one project: how they came to be in it, when and by whom. */
export interface MembershipRow {
  memberId: string;
  memberRevokedAt: number | null;
  projectId: string;
  projectName: string | null;
  projectArchivedAt: number | null;
  via: typeof membershipStart.values[number];
  addedBy: string;
  addedAt: number;
  /** Names this membership among all the person has had there; ending it names it back. */
  startRevision: number;
}

/** `GET /api/memberships`, `GET /api/memberships/mine` and `GET /api/projects/{p}/members`. */
export interface MembershipsAnswer {
  rows: readonly MembershipRow[];
  cursor: string | null;
}

export type PlacementSource = typeof membershipUpgradeSource.values[number];

/** `GET /api/placement`: what placing people in projects did, and who has since said it is reviewed. */
export interface PlacementAnswer {
  phase: typeof membershipUpgradePhase.values[number];
  /** Which placement this is; dismissing names it. */
  generation: number;
  completedAt: number | null;
  people: number;
  projects: number;
  unresolved: number;
  unresolvedBySource: Partial<Record<PlacementSource, number>>;
  endedSignIns: number;
  endedCodes: number;
  dismissedAt: number | null;
  dismissedBy: string | null;
}

/** One row of `GET /api/placement/unresolved`: a record whose person could not be told, by its own key. */
export interface UnresolvedRow {
  key: string[];
  projectId: string | null;
  projectName: string | null;
}

export interface MembersAnswer<Row extends PersonRow = PersonRow> {
  members: Row[];
  cursor?: string | null;
}

/** `GET /api/enrollment`: an invitation that can still be redeemed. */
export interface InvitationRow {
  id: string;
  /** The member the invitation adds a machine to, or null for a new member. */
  memberId: string | null;
  /** What the new member it is for is called, when the invitation says. */
  name?: string | null;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number;
  /** The active projects a new member is put in on joining. */
  projects: ReadonlyArray<{ projectId: string; name: string }>;
  /** The role a new member joins with, or null for a sandbox, which is given none. */
  role: 'admin' | 'member' | null;
}

export interface InvitationsAnswer {
  invitations: InvitationRow[];
  cursor?: string | null;
}

/** `POST /api/enrollment`: the new invitation's key, answered once. */
export interface MintedInvitation {
  key: string;
  id: string;
  expiresAt: number;
}

/** `GET /api/credentials`: one credential, a member's runtime on a machine or one agent run's. */
export interface CredentialRow {
  id: string;
  memberId: string;
  machineId: string | null;
  /** The name the runtime gave itself when it joined, or null when it gave none. */
  runtimeLabel: string | null;
  expiresAt: number;
  revokedAt: number | null;
  revokedBy: string | null;
  /** The bytes it stored in all; sent to an administrator alone. */
  bytesWritten?: number;
  /** The first credential of this one's line of refreshes. */
  lineageRoot: string;
  lineageStartedAt: number;
  firstUsedAt: number | null;
  /** Whether this credential authenticates now: unrevoked, unexpired, and its member live. Not a statement that it has written anything. */
  live: boolean;
  /** What the server issued this credential for. */
  purpose: CredentialPurpose;
}

export interface CredentialPage {
  rows: readonly CredentialRow[];
  cursor: string | null;
}

/** `GET /api/machines`: a bounded page of canonical machine claims. */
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
  /** Whether this viewer may stop a live credential on this machine. */
  canStop: boolean;
  stopReason: string | null;
  /** The bytes it stored in all; sent to an administrator alone. */
  bytesWritten?: number;
  firstSeenAt: number;
  standing: 'allowed' | 'stopped' | 'replayed' | 'expired';
  stoppedBy: string | null;
  capture: Array<{ agent: string | null; lastEventAt: number; projectId: string }>;
  lastCaptureAt: number | null;
}

export interface MachinesAnswer {
  machines: readonly MachineRow[];
  cursor: string | null;
}

/** `GET /api/machines/{machineId}`: one machine the viewer may see, or null when the viewer may see no sign-in on it. */
export interface MachineAnswer {
  machine: MachineRow | null;
  /** `building` while the server is still gathering each machine's latest contact: an empty contact then means not yet known. */
  contactFacts: 'ready' | 'building';
}

/** `GET /api/credentials/{id}/activity`: one event a credential wrote. */
export interface ActivityRow {
  eventId: string;
  projectId: string;
  sessionId: string;
  kind: string;
  createdAt: number;
  receivedAt: number;
}

export interface ActivityPage {
  rows: readonly ActivityRow[];
  cursor: string | null;
}

/** `GET /api/projects/{p}/grants`: an access key an external agent reads one project with. */
export interface GrantRow {
  id: string;
  projectId: string;
  label: string | null;
  createdBy: string;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  revokedBy: string | null;
  rotatedTo: string | null;
}

export interface GrantsAnswer {
  grants: GrantRow[];
  cursor?: string | null;
}
