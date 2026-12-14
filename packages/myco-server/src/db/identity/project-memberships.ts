import type { membershipStart, MembershipVia } from '@goondocks/myco-shared/vocabulary';
import { admitMemberships, membershipPages, UPGRADE_ACTOR } from './membership-restore.js';
import { personMemberSql } from '../../auth/member-kind.js';
import { assertion, read, refusalCode, write, type Bound } from '../index.js';
import { projectCreation } from '../storage/projects.js';

export const MEMBERSHIP_CONFLICT = refusalCode('membership_conflict');

interface Pair { memberId: string; projectId: string; revision: number }
type Action<V extends MembershipVia> = { via: V; now: number };
type Change =
  | (Action<'upgrade'> & { pairs: readonly Pair[] })
  | (Pair & { actorId: string } & (
    | (Action<'create'> & { name: string })
    | Action<'add'>
    | (Action<'leave' | 'remove'> & { startRevision: number })
  ));

const newProject = assertion<[project: string, creator: string]>({
  name: 'membership.newProject', refusal: MEMBERSHIP_CONFLICT,
  when: `NOT EXISTS (SELECT 1 FROM projects WHERE project_id=?1)
    OR EXISTS (SELECT 1 FROM project_memberships WHERE project_id=?1 AND member_id=?2 AND via='create')`,
});

const input = `WITH requested AS (
  SELECT DISTINCT value->>'memberId' AS member_id,value->>'projectId' AS project_id,value->>'revision' AS held
  FROM json_each(?1))`;
const pair = (alias: string) => `${alias}.member_id=r.member_id AND ${alias}.project_id=r.project_id`;
const seen = `EXISTS (SELECT 1 FROM project_membership_history h WHERE ${pair('h')})`;
const live = `EXISTS (SELECT 1 FROM project_memberships c WHERE ${pair('c')})`;
const satisfied = `CASE WHEN ?2='upgrade' THEN ${seen}
  WHEN ?4 IS NULL THEN ${live}
  ELSE NOT ${live} AND EXISTS (SELECT 1 FROM project_membership_history h WHERE ${pair('h')}
    AND h.kind='end' AND h.start_revision=?4 AND h.via=?2 AND h.actor_id=?3) END`;
type Request = [pairs: string, via: MembershipVia, actor: string, start: number | null];
const admitted = assertion<Request>({
  name: 'membership.admitted', refusal: MEMBERSHIP_CONFLICT, with: input,
  when: `NOT EXISTS (SELECT 1 FROM requested r WHERE NOT EXISTS (
    SELECT 1 FROM members m JOIN projects p ON p.project_id=r.project_id
    WHERE m.id=r.member_id AND m.revoked_at IS NULL AND ${personMemberSql('m.id')}
      AND (p.archived_at IS NULL OR ?2 IN ('upgrade','leave','remove'))
      AND (?2='upgrade' OR EXISTS (SELECT 1 FROM members actor WHERE actor.id=?3 AND ${personMemberSql('actor.id')}
        AND actor.revoked_at IS NULL AND CASE WHEN ?2 IN ('create','leave') THEN actor.id=m.id ELSE actor.role='admin' END))
      AND ((${satisfied}) OR (m.membership_revision=r.held AND (?4 IS NULL OR EXISTS (
        SELECT 1 FROM project_memberships c WHERE ${pair('c')} AND c.start_revision=?4))))))`,
});

const append = write<[...Request, now: number]>({
  name: 'membership.append',
  sql: `${input}, pending AS (
    SELECT member_id,project_id,held+row_number() OVER (PARTITION BY member_id ORDER BY project_id) AS revision
    FROM requested r WHERE NOT (${satisfied}))
    INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    SELECT member_id,revision,project_id,CASE WHEN ?4 IS NULL THEN 'start' ELSE 'end' END,?2,?3,?5,COALESCE(?4,revision)
    FROM pending`,
});

const open = write<[pairs: string]>({
  name: 'membership.open',
  sql: `${input} INSERT INTO project_memberships(member_id,project_id,added_by,added_at,via,start_revision)
    SELECT h.member_id,h.project_id,h.actor_id,h.at,h.via,h.revision
    FROM requested r JOIN members m ON m.id=r.member_id JOIN project_membership_history h ON ${pair('h')}
    WHERE h.revision>m.membership_revision AND h.kind='start'`,
});
const close = write<[member: string, project: string, start: number]>({
  name: 'membership.close',
  sql: 'DELETE FROM project_memberships WHERE member_id=?1 AND project_id=?2 AND start_revision=?3',
});

const lastRevision = '(SELECT max(revision) FROM project_membership_history WHERE member_id=members.id)';
const advance = write<[pairs: string]>({
  name: 'membership.advance',
  sql: `${input} UPDATE members SET membership_revision=${lastRevision}
    WHERE (id,membership_revision) IN (SELECT member_id,held FROM requested) AND membership_revision<${lastRevision}`,
});
const advanced = assertion<[pairs: string]>({
  name: 'membership.advanced', refusal: MEMBERSHIP_CONFLICT, with: input,
  when: `NOT EXISTS (SELECT 1 FROM requested r JOIN members ON members.id=r.member_id
    WHERE membership_revision IS NOT ${lastRevision})`,
});
interface MembershipState {
  memberId: string; projectId: string; revision: number; startRevision: number | null;
  via: typeof membershipStart.values[number] | null; addedBy: string | null; addedAt: number | null;
}
const state = read<[pairs: string], MembershipState>({
  name: 'membership.state',
  sql: `${input} SELECT r.member_id AS memberId,r.project_id AS projectId,m.membership_revision AS revision,
      c.start_revision AS startRevision,c.via,c.added_by AS addedBy,c.added_at AS addedAt
    FROM requested r JOIN members m ON m.id=r.member_id LEFT JOIN project_memberships c ON ${pair('c')}
    ORDER BY r.member_id,r.project_id`,
});

/** Compose the change and its resulting state with the caller's other writes in one commit. */
export function membershipChange(change: Change) {
  const before: Bound[] = [];
  if (change.via === 'create') {
    const creation = projectCreation(change, { kind: 'member', memberId: change.actorId });
    if (creation === null) throw new Error('Invalid Project identity or name');
    before.push(newProject.bind(change.projectId, change.memberId), ...creation.writes);
  }
  const requested = change.via === 'upgrade' ? change.pairs : [change];
  const pairs = JSON.stringify(requested.map(({ memberId, projectId, revision }) => ({ memberId, projectId, revision })));
  const actor = change.via === 'upgrade' ? UPGRADE_ACTOR : change.actorId;
  const exit = change.via === 'remove' || change.via === 'leave';
  const start = exit ? change.startRevision : null;
  if (exit && !Number.isSafeInteger(start)) throw new Error('An exit requires the exact start revision');
  const request: Request = [pairs, change.via, actor, start];
  return [...before, admitted.bind(...request), append.bind(...request, change.now),
    exit ? close.bind(change.memberId, change.projectId, change.startRevision) : open.bind(pairs),
    advance.bind(pairs), advanced.bind(pairs), state.bind(pairs)] as const;
}

const absent = assertion<[member: string]>({
  name: 'membership.newParent', refusal: MEMBERSHIP_CONFLICT,
  when: 'NOT EXISTS (SELECT 1 FROM members WHERE id=?1)',
});
const parentInserted = assertion<[member: string]>({
  name: 'membership.parentInserted', refusal: MEMBERSHIP_CONFLICT,
  when: 'EXISTS (SELECT 1 FROM members WHERE id=?1 AND membership_revision=0)',
});
const importHistory = write<[page: string]>({
  name: 'membership.importHistory',
  sql: `INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    SELECT value->>'member_id',value->>'revision',value->>'project_id',value->>'kind',value->>'via',
      value->>'actor_id',value->>'at',value->>'start_revision' FROM json_each(?1)`,
});
const importCurrent = write<[page: string]>({
  name: 'membership.importCurrent',
  sql: `INSERT INTO project_memberships(member_id,project_id,added_by,added_at,via,start_revision)
    SELECT value->>'member_id',value->>'project_id',value->>'added_by',value->>'added_at',
      value->>'via',value->>'start_revision' FROM json_each(?1)`,
});

/** The parent and all pages of its history and live starts have one publication point. */
export async function membershipRestore(...args: Parameters<typeof admitMemberships>) {
  const { incoming, totals } = await admitMemberships(...args);
  return {
    totals,
    forMembers(members: readonly Record<string, unknown>[]) {
      const before: Bound[] = [];
      const after: Bound[] = [];
      const parents: { memberId: string; revision: number }[] = [];
      for (const { id } of members) {
        const chain = incoming.get(id);
        if (!chain || typeof id !== 'string') continue;
        parents.push({ memberId: id, revision: 0 });
        before.push(absent.bind(id));
        after.push(parentInserted.bind(id));
        for (const [rows, statement] of [[chain.history, importHistory], [chain.current, importCurrent]] as const) {
          for (const page of membershipPages(rows)) after.push(statement.bind(JSON.stringify(page)));
        }
      }
      if (parents.length) {
        const pairs = JSON.stringify(parents);
        after.push(advance.bind(pairs), advanced.bind(pairs));
      }
      return { before, after };
    },
  };
}
