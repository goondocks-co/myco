import { enrollmentPurpose, membershipKind } from '@goondocks/myco-shared/vocabulary';
import { write, type Bound, type Statement } from '../index.js';
import { clearConnections, ofMember, type Whose } from '../settings/machines.js';

type Ending = Statement<[member: string | null, project: string | null, actor: string, now: number], never, 'write'>;

/**
 * What the sign-ins of `whose` hold in a Project that is over for them: every credential bound to it, a successor not yet used
 * included, every unspent code that would sign another sandbox in, and every repository a machine of theirs is told to
 * connect to it. `left` says which Projects those are, `within` whether the change that ends them happened in this commit.
 */
function endings(name: string, left: (project: string) => string, within: string, whose: Whose = 'person'): (...facts: Parameters<Ending['bind']>) => Bound[] {
  const bindings: Ending = write({
    name: `bindings.${name}Credentials`,
    sql: `UPDATE member_credentials SET binding_ended_at=?4 WHERE ${ofMember('member_id', whose)} AND bound_project_id>'' AND binding_ended_at IS NULL
      AND ${left('member_credentials.bound_project_id')} AND ${within}`,
  });
  const codes: Ending = write({
    name: `bindings.${name}Codes`,
    sql: `UPDATE enrollment_authorities SET revoked_at=?4,revoked_by=?3 WHERE ${ofMember('member_id', whose)} AND project_id>'' AND purpose='${enrollmentPurpose.key.sandbox}'
      AND used_at IS NULL AND revoked_at IS NULL AND ${left('enrollment_authorities.project_id')} AND ${within}`,
  });
  const connections: Ending = clearConnections(`${name}Connections`, left, within, whose);
  return (...facts) => [bindings, codes, connections].map(statement => statement.bind(...facts));
}

/** The end of the membership this commit appended and has not yet counted; a repeated exit appends none and ends nothing again. */
const EXITED = `EXISTS (SELECT 1 FROM members m JOIN project_membership_history h ON h.member_id=m.id AND h.revision>m.membership_revision
  WHERE m.id=?1 AND h.project_id=?2 AND h.kind='${membershipKind.key.end}')`;
const exit = endings('exit', project => `${project}=?2`, EXITED);
/** For the commit of a person's exit from one Project, after the end is appended and before their revision advances. */
export const exitEndings = (exited: { memberId: string; projectId: string; actorId: string; now: number }): Bound[] =>
  exit(exited.memberId, exited.projectId, exited.actorId, exited.now);

const removal = endings('removal', project => `${project}=?2`, '1', 'everybody');
/** For the commit that removes a Project: whatever anybody's sign-ins and machines still hold in it. */
export const removalEndings = (projectId: string, actorId: string, now: number): Bound[] => removal(null, projectId, actorId, now);

const demotion = endings('demotion',
  project => `?2 IS NULL AND NOT EXISTS (SELECT 1 FROM project_memberships kept WHERE kept.member_id=?1 AND kept.project_id=${project})`,
  "EXISTS (SELECT 1 FROM members WHERE id=?1 AND role='member')");
/** For the commit that makes a person a plain member, after their role changes: whatever they held in Projects they are no member of. */
export const demotionEndings = (memberId: string, actorId: string, now: number): Bound[] => demotion(memberId, null, actorId, now);
