import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { credentialPurpose } from '@goondocks/myco-shared/vocabulary';
import { commitNamed, refused, rows, type Bound } from '../db/index.js';
import { credentialInsert } from '../db/runs/claim-companions.js';
import { retireOwnedCredentialWrite } from '../db/identity/member-credential-retirement.js';
import {
  activationWrites, CREDENTIAL_NOT_REFRESHABLE, refreshableAssertion, retireBankedWrite,
  revokeLineageAsMemberWrite, revokeLineageWrite, revokeMachineAsMemberWrite,
} from '../db/identity/credentials.js';
import { MEMBER_TOKEN_REFRESH_WINDOW_MS, LINEAGE_REPLAYED_CODE } from '@goondocks/myco-shared/member-protocol';
export { MEMBER_TOKEN_REFRESH_WINDOW_MS, LINEAGE_REPLAYED_CODE };
import { toBase64Url } from '../base64.js';
import type { RelationalStore } from '../core/adapters.js';
import { HARNESS_MEMBER_ID, MEMBER_LINEAGE_IDLE_MS, MEMBER_TOKEN_TTL_MS, SERVER_SCHEMA_VERSION, TOKEN_ID_BYTES, TOKEN_ID_PREFIX } from '../constants.js';
import { sha256Hex } from '../hash.js';
import { emit, SchemaMismatchError, TokenRevokedError, type Classifier } from '../telemetry.js';
import { fenceOf, refuseWhenFenced } from '../db/meta/write-fence.js';
import { authenticationRow, credentialIssuedAt, credentialRevokedBy, releasedHarnessCredential, replayedCredentialRow } from '../db/identity/credential-auth.js';

export const MEMBER_TOKEN_BYTES = MYCO_TOKENS.member.bytes;
export { MEMBER_TOKEN_TTL_MS, MEMBER_LINEAGE_IDLE_MS };
export const MEMBER_TOKEN_PATTERN = MYCO_TOKENS.member.pattern;

export interface MemberAuth {
  /** The member holding this credential. Server-issued; never derived from anything the runtime reports. */
  memberId: string;
  tokenId: string;
  machineId: string | null;
  expiresAt: number;
  /** The first token of the chain this one belongs to: its own id for an operator-minted token. */
  lineageRoot: string;
  /** The issue instant of the lineage root: when the machine joined. Carried to every successor for display; no refresh decides on it. */
  lineageStartedAt: number;
  /** The token this one succeeded by refresh; null for an operator-minted token. */
  predecessorId: string | null;
  /** The instant of a successor's first authenticated use; null until then, and always null for an operator-minted token. */
  firstUsedAt: number | null;
  /** How the runtime described itself at issue. Read-only here; nothing admits or refuses on it. */
  runtime: RuntimeClaims;
  /** Whether the issuer minted this credential to rotate. Set by the insert that minted the row; nothing the runtime sends changes it. */
  rotates: boolean;
  /** Whether the one Project this credential was bound to has ended for its person, and with it all the credential may do. Never true of a person's machine. */
  bindingEnded: boolean;
  machineSettings?: { revision: number; order: number; updateOrder: number; pending: boolean; supported: boolean };
}

interface IssuedMemberToken {
  token: string;
  tokenId: string;
  expiresAt: number;
}

/** The chain a successor joins: the token it succeeds, and the root and start it inherits from it. */
interface TokenLineage {
  predecessorId: string;
  lineageRoot: string;
  lineageStartedAt: number;
}

/**
 * What a credential is issued as. A root says its purpose, and a sandbox's the Project it is bound to and the code it
 * was issued for; a successor names only the chain it joins, and the insert takes the rest from the row it replaces.
 */
export type CredentialIssue =
  | { purpose: typeof credentialPurpose.key.person | typeof credentialPurpose.key.run }
  | { purpose: typeof credentialPurpose.key.sandbox; projectId: string; enrollmentId: string }
  | { succeeds: TokenLineage };

/** What a refresh needs of the presented token. */
type RefreshSubject = Pick<MemberAuth, 'memberId' | 'tokenId' | 'machineId' | 'expiresAt' | 'lineageRoot' | 'lineageStartedAt' | 'runtime'>;

export type RefreshResult =
  | { refreshed: true; token: string; tokenId: string; expiresAt: number; refreshAfter: number }
  | { refreshed: false; code: Classifier; reason: string; refreshAfter?: number };

const REFRESH_TOO_EARLY = 'refresh window not yet open';
/** The `revoked_by` of every row of a lineage the pipeline ended when a superseded credential of it asked to rotate: a credential used from two places, ended by no member. */
export const LINEAGE_REPLAY_REVOKER = 'lineage-replay';

const LINEAGE_INACTIVE = 'token lineage inactive';

/** The instant a token's refresh window opens: `MEMBER_TOKEN_REFRESH_WINDOW_MS` before it expires. Every `refreshAfter` on the wire is this instant for some token. */
const windowOpensAt = (expiresAt: number): number => expiresAt - MEMBER_TOKEN_REFRESH_WINDOW_MS;

export function mintMemberToken(kind: 'member' | 'run' = 'member'): string {
  return MYCO_TOKENS[kind].format(toBase64Url(crypto.getRandomValues(new Uint8Array(MEMBER_TOKEN_BYTES))));
}

/** The runtime holding a credential, as that runtime describes itself. Recorded for an operator to read; never an admission input. */
export interface RuntimeClaims {
  runtimeLabel: string | null;
  runtimeKind: string | null;
}

export const NO_RUNTIME_CLAIMS: RuntimeClaims = { runtimeLabel: null, runtimeKind: null };

/**
 * What an issuer decides about a credential it mints, beyond the member and machine. `rotates: false` mints a
 * credential for a runtime that reads it from its environment: an orchestrator hands the same token to every
 * sandbox it starts, so a rotation by any one holder would revoke it under the rest, and a copy that could rotate
 * could fork the lineage. Such a credential is refused on the refresh route, lives out its TTL or a Stop, and is
 * renewed by minting another. A credential that rotates is the default; a successor always rotates.
 */
interface MintOptions {
  rotates?: boolean;
  /** A condition the insert must also meet; a caller batching it decides the outcome from the statement's returned row. */
  claim?: {write:import('../db/index.js').Statement<readonly unknown[],{id:string},'write'>;values:readonly unknown[]};
}


/** The one INSERT into member_credentials, prepared and unrun: a fresh token and id, the digest stored, `bytes_written` at 0, the runtime claims as given, whether it rotates, what it was issued as, and the lineage columns — its own id and `nowMs` for a root, the inherited chain for a successor. The row expires one TTL from now. A successor's row always rotates, and is written only while its predecessor is still live and rotates at the instant of the insert (the statement's returned row says whether it was); a root has no predecessor. The optional claim definition conjoins its admission. */
function memberTokenInsert(
  member: { memberId: string; machineId: string | null }, nowMs: number, issue: CredentialIssue, tokenId: string, digest: string, runtime: RuntimeClaims,
  options: MintOptions,
): { statement: Bound<{ id: string }, 'write'>; expiresAt: number } {
  const { claim } = options;
  const lineage = 'succeeds' in issue ? issue.succeeds : null;
  const purpose = 'succeeds' in issue ? null : issue.purpose;
  const binding = 'projectId' in issue ? [issue.projectId, issue.enrollmentId] : [null, null];
  const predecessorId = lineage === null ? null : lineage.predecessorId;
  const lineageRoot = lineage === null ? tokenId : lineage.lineageRoot;
  const lineageStartedAt = lineage === null ? nowMs : lineage.lineageStartedAt;
  const rotates = lineage !== null || options.rotates !== false ? 1 : 0;
  const expiresAt = nowMs + MEMBER_TOKEN_TTL_MS;
  const values = [tokenId, member.memberId, member.machineId, digest, nowMs, expiresAt, predecessorId, lineageRoot, lineageStartedAt, runtime.runtimeLabel, runtime.runtimeKind, rotates, purpose, ...binding];
  const statement = claim === undefined ? credentialInsert.bind(...values) : claim.write.bind(...values,...claim.values);
  return { statement, expiresAt };
}

export async function mintWrite(db: RelationalStore, member: {memberId:string;machineId:string|null}, nowMs:number,
  issue:CredentialIssue, runtime:RuntimeClaims, options:MintOptions = {}): Promise<{statement:Bound<{ id: string },'write'>;issued:IssuedMemberToken}> {
  const kind = member.memberId === HARNESS_MEMBER_ID ? 'run' : 'member';
  const token = mintMemberToken(kind);
  const tokenId=`${TOKEN_ID_PREFIX}${toBase64Url(crypto.getRandomValues(new Uint8Array(TOKEN_ID_BYTES)))}`;
  const inserted=memberTokenInsert(member,nowMs,issue,tokenId,await sha256Hex(MYCO_TOKENS[kind].digestInput(token)),runtime,options);
  return {statement:inserted.statement,issued:{token,tokenId,expiresAt:inserted.expiresAt}};
}

/** End the lineage of a credential already admitted to `actor`. The write holds the owner's protection and the actor's role itself. */
export async function revokeCredentialAsMember(
  db: RelationalStore, actor: string, tokenId: string, nowMs: number,
): Promise<{ revoked: boolean; revokedBy: string }> {
  const revokedRows = await rows(db, revokeLineageAsMemberWrite(nowMs, actor, tokenId));
  const revoked = revokedRows.length > 0;
  emit({ kind: 'credential_revoked', tokenId, revokedBy: actor, revoked, rows: revokedRows.length });
  return { revoked, revokedBy: actor };
}

/** End every credential of a machine already admitted to `actor`, in one attributed write under the same conditions. */
export async function revokeMachineCredentialsAsMember(
  db: RelationalStore, actor: string, machineId: string, nowMs: number,
): Promise<{ revoked: number; revokedBy: string }> {
  const revokedRows = await rows(db, revokeMachineAsMemberWrite(nowMs, actor, machineId));
  emit({ kind: 'credential_revoked', machineId, revokedBy: actor, revoked: revokedRows.length > 0, rows: revokedRows.length });
  return { revoked: revokedRows.length, revokedBy: actor };
}

/**
 * Revoke a credential only when it belongs to the named member. The dispatch
 * path mints a credential for the harness member per run and releases it when
 * the run ends; a run claimed under a person's own credential carries that
 * credential in the same column, and a release must never end it. Reports whether it changed.
 */
export async function revokeCredentialOfMember(
  db: RelationalStore, memberId: string, tokenId: string, nowMs: number,
): Promise<boolean> {
  const revoked = (await rows(db, retireOwnedCredentialWrite(nowMs, memberId, tokenId))).length === 1;
  emit({ kind: 'credential_revoked', tokenId, revokedBy: memberId, revoked });
  return revoked;
}

/** Revokes every live token of the lineage `tokenId` belongs to — the named token, its predecessors, and its successors — in one statement; `revoked` counts the rows that changed. */
export async function revokeMemberLineage(db: RelationalStore, tokenId: string, nowMs: number, revokedBy: string): Promise<{ revoked: number }> {
  return { revoked: (await rows(db, revokeLineageWrite(nowMs, revokedBy, tokenId))).length };
}

/** The window opens at `expires_at − MEMBER_TOKEN_REFRESH_WINDOW_MS`; earlier, the answer is `refresh_too_early` with the instant it opens. It stays open past the token's own expiry: a token that lapsed with its holder offline still asks for its successor until `MEMBER_LINEAGE_IDLE_MS` after its own `issued_at` (`lineageInactive`); past that it answers `lineage_expired`, the code every member build treats as final. A lineage is never refused for its age: every successor expires one TTL from its refresh. Past both checks, one batch revokes the live, never-used successor this token may already have and inserts the new one, and the answer carries the successor's own window start as `refreshAfter`. Both statements act only while the presented token is still live at that instant: a token revoked in between changes nothing — its banked successor stays as it is — and raises `TokenRevokedError`. The presented token stays live; the successor's first authenticated use revokes it. */
export async function refreshMemberToken(db: RelationalStore, subject: RefreshSubject, nowMs: number): Promise<RefreshResult> {
  const opensAt = windowOpensAt(subject.expiresAt);
  if (nowMs < opensAt) return { refreshed: false, code: 'refresh_too_early', reason: REFRESH_TOO_EARLY, refreshAfter: opensAt };
  if (subject.expiresAt <= nowMs && await lineageInactive(db, subject.tokenId, nowMs)) return { refreshed: false, code: 'lineage_expired', reason: LINEAGE_INACTIVE };
  // The successor inherits its runtime binding from the STORED predecessor row, never
  // from the refreshing request. A re-auth that re-establishes identity from what the
  // caller sends is how a device silently loses its binding and reverts to whoever
  // first authenticated it; carrying the row forward is what keeps a refresh a
  // continuation of one runtime rather than a fresh claim about which runtime it is.
  const successor = await mintWrite(db, { memberId: subject.memberId, machineId: subject.machineId }, nowMs,
    { succeeds: { predecessorId: subject.tokenId, lineageRoot: subject.lineageRoot, lineageStartedAt: subject.lineageStartedAt } }, subject.runtime);
  let inserted: { id: string } | undefined;
  try {
    const committed = await commitNamed(db, {
      refreshable: refreshableAssertion(subject.tokenId),
      retired: retireBankedWrite(nowMs, subject.tokenId),
      successor: successor.statement,
    });
    inserted = committed.successor.results[0];
  } catch (error) {
    if (refused(error, CREDENTIAL_NOT_REFRESHABLE)) throw new TokenRevokedError(subject.tokenId);
    throw error;
  }
  if (inserted === undefined) throw new TokenRevokedError(subject.tokenId);
  return { refreshed: true, ...successor.issued, refreshAfter: windowOpensAt(successor.issued.expiresAt) };
}

/** Whether a lapsed token's lineage has gone unrefreshed for `MEMBER_LINEAGE_IDLE_MS`, read off the presented row's immutable `issued_at` — not `first_used_at`, which the pipeline stamps on this very request when it activates a never-used successor. A missing row reads as active and meets the insert's liveness gate. */
async function lineageInactive(db: RelationalStore, tokenId: string, nowMs: number): Promise<boolean> {
  const issuedAt = await credentialIssuedAt(db, tokenId);
  return issuedAt !== null && issuedAt + MEMBER_LINEAGE_IDLE_MS <= nowMs;
}

/**
 * A successor's first authenticated use atomically transfers live worker leases and stored bytes, records the instant,
 * and revokes the predecessor, all conditional on that successor still being live and unused at this commit. The attempt
 * identity and completed-run attribution stay unchanged. Answers whether this request activated it; a successor already
 * replaced activates nothing and ends nothing.
 */
export async function activateSuccessor(db: RelationalStore, auth: Pick<MemberAuth, 'tokenId'> & { predecessorId: string }, nowMs: number): Promise<boolean> {
  const { stamp } = await commitNamed(db, activationWrites(auth.tokenId, auth.predecessorId, nowMs));
  return stamp.results.length === 1;
}

/** Whether a credential past its own expiry authenticates: `live` refuses it, `lapsed` admits it — for credential routes declaring `admitsLapsed`: refresh checks lineage inactivity, and self-revocation ends the lineage. A revoked credential, or one whose member is revoked, never authenticates under either. */
export type ExpiryAdmission = 'live' | 'lapsed';

/** One read: the database schema version, joined to the credential row for the digest and to its member, kept only while that member is live. The version must equal this build's, and no maintenance claim may be held, before any token decision is made; a missing version row is a mismatch. A row without its lineage columns or what it was issued for, or whose member is revoked, never authenticates; an expired row authenticates only under `lapsed`. */
export async function authenticateServerMemberToken(
  db: RelationalStore, digest: string, nowMs: number, expiry: ExpiryAdmission = 'live', kind: 'member' | 'run' = 'member',
): Promise<MemberAuth | null> {
  const row = await authenticationRow(db, digest);

  if (!row) throw new SchemaMismatchError(SERVER_SCHEMA_VERSION, null);
  if (row.schema_version !== String(SERVER_SCHEMA_VERSION)) throw new SchemaMismatchError(SERVER_SCHEMA_VERSION, row.schema_version);
  refuseWhenFenced(fenceOf(row.schema_version, row.maintenance_claimed === 1));
  if (row.id === null || row.member_id === null || row.expires_at === null) return null;
  if ((row.member_id === HARNESS_MEMBER_ID) !== (kind === 'run')) return null;
  if (row.lineage_root === null || row.lineage_started_at === null || row.purpose === null) return null;
  if (row.revoked_at !== null) return null;
  if (row.member_live === null) return null;
  if (expiry === 'live' && row.expires_at <= nowMs) return null;
  return {
    memberId: row.member_id, tokenId: row.id, machineId: row.machine_id,
    expiresAt: row.expires_at, lineageRoot: row.lineage_root, lineageStartedAt: row.lineage_started_at,
    predecessorId: row.predecessor_id, firstUsedAt: row.first_used_at,
    runtime: { runtimeLabel: row.runtime_label, runtimeKind: row.runtime_kind },
    rotates: row.rotates === 1, bindingEnded: row.binding_ended_at !== null,
    ...(row.machine_settings_revision === null ? {} : { machineSettings: {
      revision: row.machine_settings_revision, order: row.machine_settings_order ?? -1,
      updateOrder: row.machine_update_order ?? -1, pending: row.machine_update_pending === 1, supported: row.machine_settings_supported === 1,
    } }),
  };
}

/**
 * A presented credential that has already been superseded: its successor has been
 * activated, so the lineage has moved on and this one no longer authenticates.
 */
interface LineageReplay {
  tokenId: string;
  memberId: string;
  lineageRoot: string;
  machineId: string | null;
  successorId: string;
  /** The instant the successor first authenticated — the instant this credential stopped working. */
  activatedAt: number;
  /** The presented credential's own `issued_at`. */
  issuedAt: number;
}

/**
 * Whether a digest that failed to authenticate belongs to a credential its own
 * lineage has moved past.
 *
 * A rotation revokes the predecessor at the successor's first use, so a request
 * arriving on the predecessor afterwards is indistinguishable, by its outcome,
 * from a request on a credential an operator revoked or one that simply expired
 * — all three answer 401. That is the case worth naming: a lineage refreshed
 * from a credential that has already been superseded is either a hook that lost
 * a rotation race or a holder of a copy, and only the audit record tells an
 * operator which lineages are seeing it.
 *
 * A successor revoked before its first use has been passed over too
 * when its predecessor has another successor that has been used: a second
 * holder rotated the same predecessor, and the lineage moved on through theirs.
 * A successor revoked unused with no used sibling moved nothing on — an
 * operator ended it, or a later refresh by the same holder replaced it.
 *
 * The read runs only after authentication has already failed, so the admission
 * path stays one statement.
 */
export async function detectLineageReplay(db: RelationalStore, digest: string, nowMs: number): Promise<LineageReplay | null> {
  const row = await replayedCredentialRow(db, digest);
  if (row === null || row.member_id === HARNESS_MEMBER_ID) return null;
  return {
    tokenId: row.id, memberId: row.member_id, lineageRoot: row.lineage_root, machineId: row.machine_id,
    successorId: row.successor_id, activatedAt: row.first_used_at, issuedAt: row.issued_at,
  };
}

/** Whether a digest that failed to authenticate belongs to a row a replay revocation ended (`LINEAGE_REPLAY_REVOKER`). */
export async function revokedForReplay(db: RelationalStore, digest: string): Promise<boolean> {
  return credentialRevokedBy(db, digest, LINEAGE_REPLAY_REVOKER);
}

/** A release-retired credential can read its close acknowledgement until its original expiry. */
export async function releasedRunCredential(db: RelationalStore, digest: string, now: number): Promise<{ memberId: string; tokenId: string } | null> {
  return releasedHarnessCredential(db, digest, HARNESS_MEMBER_ID, now);
}
