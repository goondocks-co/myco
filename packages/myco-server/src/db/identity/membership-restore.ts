import { membershipKind, membershipUpgradeRefusal, membershipStart, membershipVia } from '@goondocks/myco-shared/vocabulary';
import { isSystemMember } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read, rows } from '../index.js';
import { isProjectId } from '../project-id.js';
import { heldByKeyCount } from '../recovery/restore-held.js';
import { NEXT_PROJECT_MEMBERSHIP } from '../schema-vNEXT-project-membership.js';

type Row = Readonly<Record<string, unknown>>;
type Tables = ReadonlyMap<string, readonly Row[]>;
export const UPGRADE_ACTOR = 'project-membership-upgrade';
const MEMBERSHIP_PAGE = 200;
export class MembershipRestoreConflict extends Error {}
export class MembershipRestoreAhead extends MembershipRestoreConflict {
  readonly code = membershipUpgradeRefusal.key.membership_restore_ahead;
  constructor() {
    super('The backup contains membership changes beyond this server’s history. Restore into a new server, or restore a backup taken on this server after the rewind.');
    this.name = 'MembershipRestoreAhead';
  }
}
function requireFact(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new MembershipRestoreConflict(reason);
}

export function* membershipPages<T>(items: readonly T[]) {
  for (let i = 0; i < items.length; i += MEMBERSHIP_PAGE) yield items.slice(i, i + MEMBERSHIP_PAGE);
}

const heldParents = read<[people: string, foreign: number], { id: string; revision: number; matches: number }>({
  name: 'membership.restoreParents',
  sql: `SELECT m.id,m.membership_revision AS revision,
      (m.id=json_extract(j.value,'$.id') AND m.created_at=json_extract(j.value,'$.created_at')
        AND (?2=0 OR m.github_id IS json_extract(j.value,'$.github_id'))) AS matches
    FROM json_each(?1) j JOIN members m ON m.id=json_extract(j.value,'$.id') OR m.github_id=json_extract(j.value,'$.github_id')`,
});
const projectsAgree = read<[projects: string], { conflict: number }>({
  name: 'membership.restoreProjects',
  sql: `SELECT EXISTS(SELECT 1 FROM json_each(?1) j JOIN projects p ON p.project_id=json_extract(j.value,'$.project_id')
    WHERE p.created_at IS NOT json_extract(j.value,'$.created_at')) AS conflict`,
});
const historyColumns = ['member_id','revision','project_id','kind','via','actor_id','at','start_revision'];
const currentColumns = ['member_id','project_id','added_by','added_at','via','start_revision'];

interface Chain { history: Row[]; current: Row[] }
function validateChain(chain: Chain, members: Map<unknown, Row>, projects: Map<unknown, Row>) {
  const live = new Map<unknown, Row>();
  chain.history.sort((a, b) => Number(a.revision) - Number(b.revision));
  for (const [index, row] of chain.history.entries()) {
    const { project_id, actor_id, via, kind, start_revision } = row;
    requireFact(row.revision === index + 1 && membershipKind.has(kind) && membershipVia.has(via)
      && Number.isSafeInteger(row.at) && typeof project_id === 'string' && isProjectId(project_id) && projects.has(project_id)
      && typeof actor_id === 'string' && (via === membershipVia.key.upgrade ? actor_id === UPGRADE_ACTOR : members.has(actor_id) && !isSystemMember(actor_id))
      && (!(via === membershipVia.key.leave || via === membershipVia.key.create) || actor_id === row.member_id), 'invalid revision, actor or Project');
    if (kind === membershipKind.key.start) {
      requireFact(membershipStart(via) && start_revision === row.revision && !live.has(project_id), 'invalid or overlapping start');
      live.set(project_id, row);
    } else {
      requireFact(!membershipStart(via) && live.has(project_id) && live.get(project_id)!.revision === start_revision, 'unmatched end');
      live.delete(project_id);
    }
  }
  for (const row of chain.current) {
    const start = live.get(row.project_id);
    requireFact(start && start.revision === row.start_revision && start.actor_id === row.added_by
      && start.at === row.added_at && start.via === row.via, 'current pair disagrees with history');
    live.delete(row.project_id);
  }
  requireFact(!live.size, 'missing current pair');
}

/** Existing members admit only an identical history prefix. Only new parents publish their chain. */
export async function admitMemberships(db: RelationalStore, tables: Tables, header: { schemaVersion: number; counts: Record<string, number> }, foreign: boolean) {
  const history = tables.get('project_membership_history') ?? [];
  const current = tables.get('project_memberships') ?? [];
  const people = tables.get('members') ?? [];
  const incoming = new Map<unknown, Chain>();
  const totals = { project_membership_history: 0, project_memberships: 0 };
  const result = { incoming, totals };
  if (!history.length && !current.length && !people.some(m => m.membership_revision)
    && !header.counts?.project_membership_history && !header.counts?.project_memberships) return result;
  requireFact(header.schemaVersion >= NEXT_PROJECT_MEMBERSHIP && header.counts?.project_membership_history === history.length
    && header.counts.project_memberships === current.length, 'incomplete membership export');
  const members = new Map(people.map(row => [row.id, row]));
  const parents = tables.get('projects') ?? [];
  const projects = new Map(parents.map(row => [row.project_id, row]));
  requireFact(members.size === people.length && projects.size === parents.length, 'ambiguous parent');
  const accounts = people.flatMap(member => member.github_id == null ? [] : [member.github_id]);
  requireFact(new Set(accounts).size === accounts.length, 'ambiguous member identity');
  const chains = new Map<unknown, Chain>();
  for (const row of history) {
    const chain = chains.get(row.member_id) ?? { history: [], current: [] };
    chain.history.push(row);
    chains.set(row.member_id, chain);
  }
  for (const row of current) {
    const chain = chains.get(row.member_id);
    requireFact(chain, 'pair without history');
    chain.current.push(row);
  }
  for (const member of people) requireFact(member.membership_revision === (chains.get(member.id)?.history.length ?? 0), 'incomplete revision chain');
  for (const [id, chain] of chains) {
    const member = members.get(id);
    requireFact(member && typeof id === 'string' && id && !isSystemMember(id) && Number.isSafeInteger(member.created_at), 'missing member');
    validateChain(chain, members, projects);
  }

  const held = new Map<unknown, number>();
  const identities = new Set(history.flatMap(row => [row.member_id, row.actor_id]));
  for (const page of membershipPages(people.filter(person => identities.has(person.id)))) {
    const keys = page.map(({ id, created_at, github_id }) => ({ id, created_at, github_id }));
    for (const parent of await rows(db, heldParents.bind(JSON.stringify(keys), Number(foreign)))) {
      requireFact(parent.matches, 'conflicting member identity');
      if (parent.revision < (chains.get(parent.id)?.history.length ?? 0)) throw new MembershipRestoreAhead();
      held.set(parent.id, parent.revision);
    }
  }
  if (foreign) {
    const referenced = [...new Set(history.map(row => row.project_id))].map(id => projects.get(id)!);
    for (const page of membershipPages(referenced)) {
      requireFact((await first(db, projectsAgree.bind(JSON.stringify(page))))?.conflict === 0, 'foreign Project collision');
    }
  }
  for (const page of membershipPages(history.filter(row => held.has(row.member_id)))) {
    requireFact(await heldByKeyCount(db, 'project_membership_history', ['member_id','revision'], historyColumns, page) === page.length,
      'divergent membership history');
  }
  for (const page of membershipPages(current.filter(row => held.get(row.member_id) === members.get(row.member_id)?.membership_revision))) {
    requireFact(await heldByKeyCount(db, 'project_memberships', ['member_id','project_id'], currentColumns, page) === page.length,
      'divergent current pair');
  }
  for (const [id, chain] of chains) {
    if (held.has(id)) continue;
    incoming.set(id, chain);
    totals.project_membership_history += chain.history.length;
    totals.project_memberships += chain.current.length;
  }
  return result;
}
