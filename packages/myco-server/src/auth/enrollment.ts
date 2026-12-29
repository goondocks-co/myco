import { MYCO_TOKENS, invitationToken, ENROLLMENT_KEY_PATTERN } from '@goondocks/myco-shared/secret-shapes';
import { enrollmentPurpose } from '@goondocks/myco-shared/vocabulary';
import { enrollmentCodes } from '@goondocks/myco-shared/member-protocol';
import type { Bound } from '../db/index.js';
import { first, rows } from '../db/index.js';
import { machineRename, memberIdentityInsert, enrollmentExplanation, enrollmentMint, enrollmentRevoke, enrollmentTargetRead } from '../db/identity/enrollment.js';
/**
 * Enrollment authorities — evidence exchanged for a member credential by the
 * shared enrollment operation, never credentials used for ordinary requests.
 *
 *   - 256 bits of entropy. Nothing rate-limits a guess into existence.
 *   - HASHED AT REST. The raw value is revealed to the enrolling machine, never
 *     persisted in the Deployment's store.
 *   - SINGLE USE, spent by an atomic conditional update that reports whether it
 *     changed a row.
 *   - EXPIRING, so an invitation left in a chat log stops working on its own.
 *   - REVOCABLE before use, and recording which runtime spent it.
 */
import { toBase64Url } from '../base64.js';
import type { RelationalStore } from '../core/adapters.js';
import { sha256Hex } from '../hash.js';
import { memberWriteOutcome } from './member-write-refusal.js';
import { asMemberRole, type MemberRole } from './roles.js';
import { invitationPage } from '../db/identity/access-pages.js';
import type { InvitedProject } from '../db/identity/invitation-offer.js';
import type { Page } from '../read/scope.js';

type EnrollmentIssuer = { kind: 'member'; memberId: string } | { kind: 'operator' };

/** The identity grammar for enrolled machines and their runtime labels and kinds. */
export const ENROLLMENT_IDENTITY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export class EnrollmentAuthorizationError extends Error {
  /** `recipientChanged`: the issuer may still invite, but the member invited is no longer as the request was admitted for. */
  constructor(readonly recipientChanged = false) { super('enrollment authority refused'); }
}

function enrollmentIssuerMember(issuer: EnrollmentIssuer): string | null {
  if (issuer?.kind === 'operator') return null;
  if (issuer?.kind === 'member' && typeof issuer.memberId === 'string' && issuer.memberId) return issuer.memberId;
  throw new EnrollmentAuthorizationError();
}

/** Default lifetime of a freshly minted key. An invitation is handed over in the moment; one that outlives the conversation is a standing credential nobody remembers issuing. */
export const ENROLLMENT_TTL_MS = 60 * 60 * 1000;

export const ENROLLMENT_ID_PREFIX = 'en_';
const ENROLLMENT_ID_BYTES = 12;

export { ENROLLMENT_KEY_PATTERN };

export async function newEnrollmentKey(projectId?: string | null) {
  const kind = invitationToken(projectId);
  const random = toBase64Url(crypto.getRandomValues(new Uint8Array(kind.bytes)));
  return { key: kind.format(random), hash: await sha256Hex(random) };
}

export function enrollmentKind(key: string, device = false) {
  if (device) return MYCO_TOKENS.device.pattern.test(key) ? 'device' : null;
  if (!ENROLLMENT_KEY_PATTERN.test(key)) return null;
  return MYCO_TOKENS.sandbox.pattern.test(key) ? 'sandbox' : 'invitation';
}

interface IssuedEnrollmentAuthority {
  key: string;
  id: string;
  expiresAt: number;
}

const purposes = enrollmentPurpose.key;
/**
 * What a code is issued for, stored with it and never inferred later. A person's code grants the role a new member
 * starts with; a sandbox code names the one Project it signs in to and the person who sponsors it, and grants no role.
 */
type EnrollmentGrant =
  | { purpose: typeof purposes.invite | typeof purposes.device | typeof purposes.bootstrap; role: MemberRole; memberId?: string | null; name?: string; projects?: readonly string[] }
  | { purpose: typeof purposes.sandbox; projectId: string; sponsorId: string };
/** The role column of a code that grants none. */
const NO_GRANT: MemberRole = 'member';

/**
 * The write that stores a fresh key's digest, and the instant it expires.
 *
 * `memberId` is what the key admits the joiner AS. Null means the join enrolls a
 * new person and the server names the member; a value means the key adds another
 * runtime to a member who already exists — the same human on a second machine or
 * in a sandbox, which the model requires be one identity rather than two.
 * Whichever it is, it is fixed when the key is minted: the joiner never names its
 * own member, so a stolen key cannot be redirected at somebody else's identity.
 *
 * The rest of the grant is fixed at the same moment and for the same reason. An
 * existing member keeps their current role and ownership authority. The write
 * stores nothing for a sandbox whose Project is not active or whose sponsor has
 * no standing in it.
 */
export function enrollmentMintWrite(
  nowMs: number, ttlMs: number, issuer: EnrollmentIssuer, keyHash: string, id: string,
  grant: EnrollmentGrant,
): { write: Bound<{ id: string }, 'write'>; expiresAt: number } {
  const expiresAt = nowMs + ttlMs;
  const { memberId, role, projectId, name, projects = [] } = grant.purpose === purposes.sandbox
    ? { memberId: grant.sponsorId, role: NO_GRANT, projectId: grant.projectId, name: undefined }
    : { memberId: grant.memberId ?? null, role: grant.role, projectId: null, name: grant.name, projects: grant.projects };
  return {
    write: enrollmentMint.bind(enrollmentIssuerMember(issuer), memberId, role, id, keyHash, nowMs, expiresAt, projectId, grant.purpose, name ?? null,
      projects.length === 0 ? null : JSON.stringify([...new Set(projects)])),
    expiresAt,
  };
}

/** Sole enrollment minter. Stores the digest and returns the raw key once. A code without a Project admits a person, at `role` when they are new; one with a Project admits a sandbox of `memberId`. The stored write itself refuses an issuer who may not grant it. */
export async function issueEnrollmentAuthority(
  db: RelationalStore, nowMs: number,
  options: { issuer: EnrollmentIssuer; ttlMs?: number } & ({ role: MemberRole; memberId?: string | null; name?: string; projects?: readonly string[]; projectId?: undefined } | { projectId: string; memberId: string }),
): Promise<IssuedEnrollmentAuthority> {
  const createdByMember = enrollmentIssuerMember(options.issuer);
  const issuer: EnrollmentIssuer = createdByMember === null ? { kind: 'operator' } : { kind: 'member', memberId: createdByMember };
  const { key, hash } = await newEnrollmentKey(options.projectId);
  const id = `${ENROLLMENT_ID_PREFIX}${toBase64Url(crypto.getRandomValues(new Uint8Array(ENROLLMENT_ID_BYTES)))}`;
  const grant: EnrollmentGrant = options.projectId !== undefined ? { purpose: purposes.sandbox, projectId: options.projectId, sponsorId: options.memberId }
    : { purpose: createdByMember === null ? purposes.bootstrap : purposes.invite, role: options.role, memberId: options.memberId, name: options.name, projects: options.projects };
  const mint = enrollmentMintWrite(nowMs, options.ttlMs ?? ENROLLMENT_TTL_MS, issuer, hash, id, grant);
  const outcome = await memberWriteOutcome(() => rows(db, mint.write));
  if (!outcome.admitted) throw new EnrollmentAuthorizationError(outcome.resourceChanged);
  if (outcome.value.length !== 1) throw new EnrollmentAuthorizationError();
  const { expiresAt } = mint;
  return { key, id, expiresAt };
}

/** Why a presented key cannot be spent. */
export type EnrollmentRefusal = keyof typeof enrollmentCodes;

/** An existing runtime member keeps its role. */
export function ensureMemberWrite(db: RelationalStore, id: string, nowMs: number, role: MemberRole, label = id): Bound {
  return memberIdentityInsert.bind(id, label, nowMs, role);
}

/** The invitation's immutable target and granted role, or null for an absent or invalid invitation. */
export async function enrollmentTarget(db: RelationalStore, keyHash: string, kind: NonNullable<ReturnType<typeof enrollmentKind>>): Promise<{ id: string; memberId: string | null; role: MemberRole; projectId: string | null } | null> {
  const row = await first(db, enrollmentTargetRead.bind(keyHash, kind));
  if (row === null) return null;
  const role = asMemberRole(row.role);
  return role === null ? null : { id: row.id, memberId: row.member_id, role, projectId: row.project_id };
}

/** Why a key could not be spent, or that nothing about the key refuses it. */
type SpendRefusal = { admissible: false; reason: EnrollmentRefusal } | { admissible: true };

/** What each refusal says to whoever holds the key: it completes a sentence, and says what to do next. */
const REFUSED_WORDS: Record<EnrollmentRefusal, string> = {
  unknown: 'this server does not know this link or code: it may be incomplete, or an update may have ended it; ask an administrator for a new one',
  already_used: 'this link or code has already been used; ask an administrator for a new one',
  expired: 'this link or code has expired; ask an administrator for a new one',
  revoked: 'this link or code was withdrawn; ask an administrator for a new one',
  no_project: 'this link signs in a person, not a sandbox; ask an administrator for a sandbox link',
};
const SANDBOX_ONLY = 'this link is for a sandbox: set it there as MYCO_JOIN_CODE; to sign in this computer, ask an administrator for an invitation';

interface KeyRefused { code: typeof enrollmentCodes[EnrollmentRefusal]; reason: string }
/** What whoever presents a key is told of a refusal. */
export const enrollmentRefused = (reason: EnrollmentRefusal): KeyRefused => ({ code: enrollmentCodes[reason], reason: REFUSED_WORDS[reason] });

/** A presented key's kind, or why its form alone is refused for what it is presented for. */
export function presentedKey(key: string, { device = false, forProject = false }: { device?: boolean; forProject?: boolean } = {}): { kind: NonNullable<ReturnType<typeof enrollmentKind>> } | { refused: KeyRefused } {
  const kind = enrollmentKind(key, device);
  if (!kind) return { refused: enrollmentRefused('unknown') };
  if (forProject && kind !== 'sandbox') return { refused: enrollmentRefused('no_project') };
  return !forProject && kind === 'sandbox' ? { refused: { code: enrollmentCodes.unknown, reason: SANDBOX_ONLY } } : { kind };
}

/** Describes enrollment refusals in wire precedence order after a transaction admits no credential. */
export async function explainEnrollment(
  db: RelationalStore, presentedKey: string, nowMs: number, opts: { forProject?: boolean; memberId?: string; device?: boolean } = {},
): Promise<SpendRefusal> {
  const kind = enrollmentKind(presentedKey, opts.device);
  if (!kind) return { admissible: false, reason: 'unknown' };
  const row = await first(db, enrollmentExplanation.bind(await sha256Hex(MYCO_TOKENS[kind].digestInput(presentedKey)), kind));
  if (row === null) return { admissible: false, reason: 'unknown' };
  if (row.revoked_at !== null || Number(row.voided) === 1) return { admissible: false, reason: 'revoked' };
  if (row.used_at !== null) return { admissible: false, reason: 'already_used' };
  if (row.expires_at <= nowMs) return { admissible: false, reason: 'expired' };
  if (opts.forProject === true && row.project_id === null) return { admissible: false, reason: 'no_project' };
  if (asMemberRole(row.role) === null) return { admissible: false, reason: 'revoked' };
  if (opts.memberId !== undefined && row.member_id !== null && row.member_id !== opts.memberId) return { admissible: false, reason: 'revoked' };
  return { admissible: true };
}

/** Revokes an unused key, naming who. `revoked` is false when no unused row matched the id. */
export async function revokeEnrollmentAuthority(
  db: RelationalStore, id: string, nowMs: number, revokedBy: string,
): Promise<{ revoked: boolean }> {
  return { revoked: (await rows(db, enrollmentRevoke.bind(nowMs, revokedBy, id))).length === 1 };
}

export interface InvitationRow {
  id: string;
  /** The member the invitation adds a runtime to, or null for a new member. */
  memberId: string | null;
  createdBy: string | null;
  createdAt: number;
  expiresAt: number;
  /** What the administrator calls the new member it is for, or null where they gave no name. */
  name: string | null;
  /** The active projects a new person is put in on joining. */
  projects: InvitedProject[];
  /** What the invitation grants a new member, or null for a sandbox, which is granted nothing. */
  role: MemberRole | null;
  /** The Project a sandbox joining on this invitation binds to, or null for a person joining the Deployment. */
  projectId: string | null;
}

/** Every live invitation: unspent, unrevoked, unexpired, and its member and minter live. Never the key or its digest. */
export async function listInvitations(db: RelationalStore, nowMs: number, opts: { limit?: number; cursor?: string } = {}): Promise<Page<InvitationRow>> {
  const { rows, cursor } = await invitationPage(db, nowMs, opts);
  return {
    cursor,
    rows: rows.map((r) => ({
      id: r.id,
      memberId: r.member_id,
      createdBy: r.created_by_member,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      name: r.invitee_name,
      projects: JSON.parse(r.invited) as InvitedProject[],
      role: r.project_id === null ? asMemberRole(r.role) ?? 'member' : null,
      projectId: r.project_id,
    })),
  };
}

/**
 * Records a member if the Deployment does not already hold one under `id`. Idempotent:
 * a second call for the same id changes nothing and never disturbs an existing label
 * or role. A second invitation therefore adds a runtime to a member at the role that
 * member already holds; changing a role is an administrative act, not a side effect
 * of joining again.
 *
 * Every credential carries a foreign key to `members`, so this is what has to have run
 * before one can be issued. It lives here rather than at each caller so the member row
 * and the credential row are written by the same module — a facade that opens its own
 * INSERT is the shape the read-layer gate refuses.
 */
export async function ensureMember(db: RelationalStore, id: string, nowMs: number, role: MemberRole, label = id): Promise<void> {
  await rows(db, memberIdentityInsert.bind(id, label, nowMs, role));
}

/**
 * Name a machine: one write to its claim, by an admin or the member the machine belongs to, the rule held in the
 * statement. True when the machine took the name; false for a machine that is absent or that `actor` may not rename,
 * which the caller answers alike.
 */
export async function renameMachine(db: RelationalStore, actor: { memberId: string }, machineId: string, name: string): Promise<boolean> {
  return (await rows(db, machineRename.bind(name, machineId, actor.memberId))).length === 1;
}
