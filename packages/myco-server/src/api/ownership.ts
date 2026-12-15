import { administration, credentialAdministration } from '../auth/operation-handler.js';
import { OwnershipRefusal } from '../core/ownership-operations.js';
import { MEMBER_ID } from '../constants.js';
import { asMemberRole, type MemberRole } from '../auth/roles.js';

interface Ask { form: string; fields: Readonly<Record<string, unknown>>; target?: string }

/** Both transports reach the same operation and differ only in their envelope. */
const PRIVATE = { headers: { 'cache-control': 'private, no-store' } };
const dashboard = {
  answer: (result: object): Response => Response.json(result, PRIVATE),
  code: (code: string): Response => Response.json({ error: code }, { status: code === 'invalid_body' ? 400 : code === 'not_owner' || code === 'not_admin' ? 403 : 409 }),
};
const wire = {
  answer: (result: object): Response => Response.json({ persisted: true, ...result }, PRIVATE),
  code: (code: string): Response => Response.json({ persisted: false, code, reason: code }),
};
type Envelope = typeof dashboard;
const refusal = ({ code }: Envelope) => (error: unknown): Response => {
  if (!(error instanceof OwnershipRefusal)) throw error;
  return code(error.code);
};

/** A revision as a transfer or role change names it: a canonical count. */
const revision = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));

const transfer = ({ code }: Envelope) => ({ form, fields: { member_id: memberId, expected_revision: expected } }: Ask) =>
  form !== 'object' || typeof memberId !== 'string' || !MEMBER_ID.test(memberId) || !revision(expected) ? code('invalid_body') : { memberId, revision: expected };

function role(envelope: Envelope, { form, fields }: Ask, memberId: unknown): { memberId: string; role: MemberRole; revision: string } | Response {
  const ask = transfer(envelope)({ form, fields: { ...fields, member_id: memberId } });
  if (ask instanceof Response) return ask;
  const desired = asMemberRole(fields.role);
  return desired === null ? envelope.code('invalid_member') : { ...ask, role: desired };
}

export const handleOwnershipTransfer = administration('transferOwnership', transfer(dashboard), dashboard.answer, refusal(dashboard));
export const handleMemberOwnershipTransfer = credentialAdministration('transferOwnership', transfer(wire), wire.answer, refusal(wire));
/** The path names the member. A body that names one too must agree. */
export const handleMemberRole = administration('changeRole', ask => ask.fields.member_id !== undefined && ask.fields.member_id !== ask.target
  ? dashboard.code('invalid_body') : role(dashboard, ask, ask.target), dashboard.answer, refusal(dashboard));
export const handleCredentialMemberRole = credentialAdministration('changeNamedRole', ask => role(wire, ask, ask.fields.member_id), wire.answer, refusal(wire));
export const handleCredentialRoles = credentialAdministration('everyMember', () => undefined, members => wire.answer({ members }));

/** A reviewed snapshot's revision, as its preview counted it. */
const reviewed = ({ form, fields }: Ask): string | null => form === 'object' && typeof fields.revision === 'string' && /^\d+$/.test(fields.revision)
  && (fields.ownerMemberId === undefined || typeof fields.ownerMemberId === 'string') ? fields.revision : null;
const claim = ({ code }: Envelope) => (ask: Ask) => {
  const held = reviewed(ask);
  return held === null ? code('invalid_body') : { revision: held };
};
const bootstrap = ({ code }: Envelope) => (ask: Ask) => {
  const held = reviewed(ask), { ownerMemberId } = ask.fields;
  return held === null || typeof ownerMemberId !== 'string' ? code('invalid_body') : { revision: held, ownerMemberId };
};

export const handleRawClaimPreview = administration('rawClaims', () => undefined, dashboard.answer, refusal(dashboard));
export const handleMemberRawClaimPreview = credentialAdministration('rawClaims', () => undefined, wire.answer, refusal(wire));
export const handleRawClaim = administration('claimRaw', claim(dashboard), dashboard.answer, refusal(dashboard));
export const handleMemberRawClaim = credentialAdministration('claimRaw', claim(wire), wire.answer, refusal(wire));
export const handleOwnershipPreview = administration('ownership', () => undefined, dashboard.answer, refusal(dashboard));
export const handleMemberOwnershipPreview = credentialAdministration('ownership', () => undefined, wire.answer, refusal(wire));
export const handleOwnership = administration('bootstrapOwner', bootstrap(dashboard), dashboard.answer, refusal(dashboard));
export const handleMemberOwnership = credentialAdministration('bootstrapOwner', bootstrap(wire), wire.answer, refusal(wire));
