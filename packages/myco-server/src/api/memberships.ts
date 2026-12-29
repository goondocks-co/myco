import { membershipUpgradeSource, PLACEMENT_CHANGED, PROJECT_EXIT_REFUSALS, PROJECT_MEMBER_REFUSALS, projectExitRefusal, projectMemberRefusal, type ProjectExitRefusal, type ProjectMemberRefusal } from '@goondocks/myco-shared/vocabulary';
import { administration, credentialAdministration } from '../auth/operation-handler.js';
import { refusedFields } from '../auth/members.js';
import { MEMBER_ID } from '../constants.js';
import { decodePair } from '../db/identity/membership-pages.js';
import { decodeUnresolved } from '../db/identity/placement-review.js';
import { badRequest, notFound, ok, type DecodedBody } from './scope.js';
import { paging } from './sessions.js';

/** Both addresses reach the same operation and differ only in their envelope. */
interface Envelope { answer: (result: object) => Response; refuse: (code: ProjectMemberRefusal) => Response }
const dashboard: Envelope = {
  answer: ok,
  refuse: code => Response.json({ error: code, reason: PROJECT_MEMBER_REFUSALS[code] }, { status: code === projectMemberRefusal.key.bad_request ? 400 : 409 }),
};
const wire: Envelope = {
  answer: result => Response.json({ persisted: true, ...result }),
  refuse: code => Response.json({ persisted: false, code, reason: PROJECT_MEMBER_REFUSALS[code] }),
};

/** The path names the Project and the person, and the server reads the rest, so the body is the empty object. */
const unstated = ({ refuse }: Envelope) => (body: DecodedBody): undefined | Response =>
  refusedFields(body) === null ? undefined : refuse(projectMemberRefusal.key.bad_request);
const added = ({ answer, refuse }: Envelope) => (result: { membership: object } | { refused: ProjectMemberRefusal }): Response =>
  'refused' in result ? refuse(result.refused) : answer(result);

export const handleAddProjectMember = administration('addProjectMember', unstated(dashboard), added(dashboard));
export const handleCredentialAddProjectMember = credentialAdministration('addProjectMember', unstated(wire), added(wire));

const exit = projectExitRefusal.key;
const EXIT_STATUS: Readonly<Record<ProjectExitRefusal, number>> = {
  bad_request: 400, not_admin: 403, not_found: 404, member_revoked: 409, member_is_runtime: 409, member_changed: 409, revision_conflict: 409,
};
const exitRefused = (code: ProjectExitRefusal): Response => code === exit.not_found ? notFound() : Response.json({ error: code, reason: PROJECT_EXIT_REFUSALS[code] }, { status: EXIT_STATUS[code] });
/** The body names the start of the membership to end, so what an old page asks never ends a newer one. */
const whichMembership = ({ fields }: { fields: Readonly<Record<string, unknown>> }): { startRevision: number } | Response => {
  const { startRevision, ...rest } = fields;
  return typeof startRevision === 'number' && Number.isSafeInteger(startRevision) && startRevision > 0 && Object.keys(rest).length === 0 ? { startRevision } : exitRefused(exit.bad_request);
};
const ended = (result: { ended: object } | { refused: ProjectExitRefusal }): Response => 'refused' in result ? exitRefused(result.refused) : ok(result);

export const handleRemoveProjectMember = administration('removeProjectMember', whichMembership, ended);
export const handleLeaveProject = administration('leaveProject', whichMembership, ended);

export const handleDismissHeldPerson = administration('dismissHeldPerson', unstated(dashboard));

const MALFORMED = 'malformed cursor';
interface Asked { searchParams: URLSearchParams }
/** A page of the size asked for, after the position its cursor names. A cursor that names none is refused. */
function pageAfter<Key>({ searchParams }: Asked, decode: (cursor: string) => Key | null): { limit?: number; after?: Key } | Response {
  const asked = paging({ searchParams }, { decode, refusal: MALFORMED });
  if (asked instanceof Response) return asked;
  return { limit: asked.limit, after: asked.cursor === undefined ? undefined : decode(asked.cursor) ?? undefined };
}

export const handleMemberships = administration('memberships', ask => {
  const memberId = ask.searchParams.get('member') ?? undefined;
  if (memberId !== undefined && !MEMBER_ID.test(memberId)) return badRequest('member must be a person’s id');
  const asked = pageAfter(ask, decodePair);
  return asked instanceof Response ? asked : { memberId, ...asked };
});
export const handleOwnMemberships = administration('ownMemberships', ask => pageAfter(ask, decodePair));
export const handleProjectMembers = administration('projectMembers', ask => pageAfter(ask, decodePair));
export const handlePlacement = administration('placement', () => undefined);
export const handleUnresolvedPlacements = administration('unresolvedPlacements', ask => {
  const source = ask.searchParams.get('source');
  if (!membershipUpgradeSource.has(source)) return badRequest(`source must be one of ${membershipUpgradeSource.values.join(', ')}`);
  const asked = pageAfter(ask, decodeUnresolved);
  return asked instanceof Response ? asked : { source, ...asked };
}, found => found === null ? badRequest(MALFORMED) : ok(found));
export const handleDismissPlacement = administration('dismissPlacement', ({ fields: { generation } }) =>
  typeof generation === 'number' && Number.isSafeInteger(generation) ? { generation } : badRequest('generation must be the placement you reviewed'),
held => held === null ? Response.json({ error: 'placement_changed', reason: PLACEMENT_CHANGED }, { status: 409 }) : ok(held));
