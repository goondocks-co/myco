import { membershipKind, membershipRefusal, membershipVia, type membershipStart, type MembershipVia } from '@goondocks/myco-shared/vocabulary';
import { admitMemberships, membershipPages, UPGRADE_ACTOR } from './membership-restore.js';
import { personMemberSql } from '../../auth/member-kind.js';
import { assertion, read, refusalCode, write, type Bound } from '../index.js';
import { abortSql } from '../kernel/refusal.js';
import { requireProjectCreation } from '../storage/projects.js';

const via = membershipVia.key;
const kind = membershipKind.key;
const reason = membershipRefusal.key;
export const MEMBERSHIP_RESTORE_CONFLICT = refusalCode('membership_restore_conflict');
export const COUNTER_MISMATCH = refusalCode(reason.membership_counter_mismatch);

interface Pair { memberId: string; projectId: string; revision: number }
type Action<V extends MembershipVia> = { via: V; now: number };
type Change = Pair & { actorId: string } & (
  | (Action<typeof via.create> & { name: string })
  | Action<typeof via.add>
  | (Action<typeof via.leave | typeof via.remove> & { startRevision: number })
);

const newProject = assertion<[project: string, creator: string]>({
  name: 'membership.newProject', refusal: refusalCode(reason.project_exists),
  when: `NOT EXISTS (SELECT 1 FROM projects WHERE project_id=?1)
    OR EXISTS (SELECT 1 FROM project_memberships WHERE project_id=?1 AND member_id=?2 AND via='${via.create}')`,
});

const input = `WITH requested AS (
  SELECT DISTINCT json_extract(value,'$.memberId') AS member_id,json_extract(value,'$.projectId') AS project_id,json_extract(value,'$.revision') AS held
  FROM json_each(?1))`;
const pair = (alias: string) => `${alias}.member_id=r.member_id AND ${alias}.project_id=r.project_id`;
const seen = `EXISTS (SELECT 1 FROM project_membership_history h WHERE ${pair('h')})`;
const live = `EXISTS (SELECT 1 FROM project_memberships c WHERE ${pair('c')})`;
const satisfied = `CASE WHEN ?2='${via.upgrade}' THEN ${seen}
  WHEN ?4 IS NULL THEN ${live}
  ELSE NOT ${live} AND EXISTS (SELECT 1 FROM project_membership_history h WHERE ${pair('h')}
    AND h.kind='${kind.end}' AND h.start_revision=?4 AND h.via=?2 AND h.actor_id=?3) END`;
type Request = [pairs: string, via: MembershipVia, actor: string, start: number | null];
const admitted = assertion<Request>({
  name: 'membership.admitted',
  sql: `${input} SELECT min(CASE
    WHEN ?2 IN ('${via.add}','${via.remove}') AND NOT EXISTS (
      SELECT 1 FROM members actor WHERE actor.id=?3 AND ${personMemberSql('actor.id')}
      AND actor.revoked_at IS NULL AND actor.role='admin') THEN ${abortSql(refusalCode(reason.not_admin))}
    WHEN ?2 IN ('${via.create}','${via.leave}') AND ?3 IS NOT r.member_id THEN ${abortSql(refusalCode(reason.self_only))}
    WHEN m.id IS NULL OR m.revoked_at IS NOT NULL OR NOT (${personMemberSql('m.id')})
      THEN ${abortSql(refusalCode(reason.target_not_live_person))}
    WHEN p.project_id IS NULL AND ?2<>'${via.create}' THEN ${abortSql(refusalCode(reason.project_missing))}
    WHEN p.archived_at IS NOT NULL AND ?2 IN ('${via.add}','${via.create}') THEN ${abortSql(refusalCode(reason.project_archived))}
    WHEN ${satisfied} THEN 1
    WHEN m.membership_revision IS NOT r.held THEN ${abortSql(refusalCode(reason.stale_revision), 'm.membership_revision')}
    WHEN ?4 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM project_memberships c WHERE ${pair('c')} AND c.start_revision=?4)
      THEN ${abortSql(refusalCode(reason.wrong_start_revision), 'm.membership_revision')}
    ELSE 1 END) AS admitted
    FROM requested r LEFT JOIN members m ON m.id=r.member_id LEFT JOIN projects p ON p.project_id=r.project_id`,
});

const append = write<[...Request, now: number]>({
  name: 'membership.append',
  sql: `${input}, pending AS (
    SELECT member_id,project_id,held+row_number() OVER (PARTITION BY member_id ORDER BY project_id) AS revision
    FROM requested r WHERE NOT (${satisfied}))
    INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    SELECT member_id,revision,project_id,CASE WHEN ?4 IS NULL THEN '${kind.start}' ELSE '${kind.end}' END,?2,?3,?5,COALESCE(?4,revision)
    FROM pending`,
});

const open = write<[pairs: string]>({
  name: 'membership.open',
  sql: `${input} INSERT INTO project_memberships(member_id,project_id,added_by,added_at,via,start_revision)
    SELECT h.member_id,h.project_id,h.actor_id,h.at,h.via,h.revision
    FROM requested r JOIN members m ON m.id=r.member_id JOIN project_membership_history h ON ${pair('h')}
    WHERE h.revision>m.membership_revision AND h.kind='${kind.start}'`,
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
  name: 'membership.advanced', refusal: COUNTER_MISMATCH, with: input,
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

type Placement = Action<typeof via.upgrade> & { pairs: readonly Pair[] };

/** Compose the change and its resulting state with the caller's other writes in one commit. */
export function membershipChange(change: Change) {
  switch (change.via) {
    case via.add: case via.create: case via.leave: case via.remove: return compose(change);
    default: throw new Error('Invalid membership change');
  }
}

/** Bulk placement for the membership migration driver. */
export function membershipUpgrade(pairs: readonly Pair[], now: number) {
  return compose({ via: via.upgrade, pairs, now });
}

function compose(change: Change | Placement) {
  const creation = change.via === via.create
    ? [newProject.bind(change.projectId, change.memberId), ...requireProjectCreation(change, change.actorId)] : [];
  const requested = change.via === via.upgrade ? change.pairs : [change];
  const pairs = JSON.stringify(requested.map(({ memberId, projectId, revision }) => ({ memberId, projectId, revision })));
  const actor = change.via === via.upgrade ? UPGRADE_ACTOR : change.actorId;
  const exit = change.via === via.remove || change.via === via.leave;
  const start = exit ? change.startRevision : null;
  if (exit && !Number.isSafeInteger(start)) throw new Error('An exit requires the exact start revision');
  const request: Request = [pairs, change.via, actor, start];
  return [admitted.bind(...request), ...creation, append.bind(...request, change.now),
    exit ? close.bind(change.memberId, change.projectId, change.startRevision) : open.bind(pairs),
    advance.bind(pairs), advanced.bind(pairs), state.bind(pairs)] as const;
}

const absent = assertion<[member: string]>({
  name: 'membership.newParent', refusal: MEMBERSHIP_RESTORE_CONFLICT,
  when: 'NOT EXISTS (SELECT 1 FROM members WHERE id=?1)',
});
const parentInserted = assertion<[member: string]>({
  name: 'membership.parentInserted', refusal: MEMBERSHIP_RESTORE_CONFLICT,
  when: 'EXISTS (SELECT 1 FROM members WHERE id=?1 AND membership_revision=0)',
});
const importHistory = write<[page: string]>({
  name: 'membership.importHistory',
  sql: `INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    SELECT json_extract(value,'$.member_id'),json_extract(value,'$.revision'),json_extract(value,'$.project_id'),
      json_extract(value,'$.kind'),json_extract(value,'$.via'),
      json_extract(value,'$.actor_id'),json_extract(value,'$.at'),json_extract(value,'$.start_revision') FROM json_each(?1)`,
});
const importCurrent = write<[page: string]>({
  name: 'membership.importCurrent',
  sql: `INSERT INTO project_memberships(member_id,project_id,added_by,added_at,via,start_revision)
    SELECT json_extract(value,'$.member_id'),json_extract(value,'$.project_id'),
      json_extract(value,'$.added_by'),json_extract(value,'$.added_at'),
      json_extract(value,'$.via'),json_extract(value,'$.start_revision') FROM json_each(?1)`,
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
