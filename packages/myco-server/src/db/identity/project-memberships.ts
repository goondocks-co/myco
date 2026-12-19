import { membershipKind, membershipUpgradePhase, membershipUpgradeRefusal, membershipUpgradeSource, membershipRefusal, membershipVia, type membershipStart, type MembershipVia } from '@goondocks/myco-shared/vocabulary';
import { admitMemberships, membershipPages, UPGRADE_ACTOR } from './membership-restore.js';
import { isSystemMember, personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { FOREIGN_LINEAGE_REVOKER } from '../../constants.js';
import { sha256Hex } from '../../hash.js';
import { guardedStore } from '../kernel/guarded-store.js';
import { MAINTENANCE_CLAIM_KEY, type MaintenanceClaim } from '../meta/write-fence.js';
import { NEXT_PROJECT_MEMBERSHIP } from '../schema-vNEXT-project-membership.js';
import { evidence, type Candidate, type Fact, type Key, type Placement as ProvenPair, type RestoredEvidence } from './membership-evidence.js';
import { exitEndings } from './binding-endings.js';
import { revokeLineageWrite } from './credentials.js';
import { enrollmentRevoke } from './enrollment.js';
import { assertion, commit, first, read, refusalCode, refused, rows, write, type Bound } from '../index.js';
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
  | (Action<typeof via.create> & { name: string; remote?: string | null })
  | Action<typeof via.add>
  | (Action<typeof via.leave | typeof via.remove> & { startRevision: number })
);

const newProject = assertion<[project: string, creator: string]>({
  name: 'membership.newProject', refusal: refusalCode(reason.project_exists),
  when: `NOT EXISTS (SELECT 1 FROM projects WHERE project_id=?1)
    OR EXISTS (SELECT 1 FROM project_memberships WHERE project_id=?1 AND member_id=?2 AND via='${via.create}')`,
});

const input = `WITH requested AS (
  SELECT DISTINCT json_extract(value,'$.memberId') AS member_id,json_extract(value,'$.projectId') AS project_id,json_extract(value,'$.revision') AS held,
    json_extract(value,'$.hold') AS hold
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
    WHEN m.id IS NULL OR (m.revoked_at IS NOT NULL AND NOT
      (?2='${via.upgrade}' AND m.revoked_by IS '${FOREIGN_LINEAGE_REVOKER}' AND m.revoked_at IS r.hold)) OR NOT (${personMemberSql('m.id')})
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

type Placement = Action<typeof via.upgrade> & { pairs: readonly ProvenPair[] };

/** Compose the change and its resulting state with the caller's other writes in one commit. */
export function membershipChange(change: Change) {
  switch (change.via) {
    case via.add: case via.create: case via.leave: case via.remove: return compose(change);
    default: throw new Error('Invalid membership change');
  }
}

/** Commits one change and answers the pair as it then stands. */
export async function changeMembership(db: RelationalStore, change: Change): Promise<MembershipState> {
  const results = await commit(db, ...membershipChange(change));
  const held = results.at(-1)?.results[0] as MembershipState | undefined;
  if (!held) throw new Error('A membership change answered no state');
  return held;
}

/** Why a commit carrying a membership change was refused by the change itself, or null when something else stopped it. */
export const membershipRefusedAs = (error: unknown) => membershipRefusal.values.find(code => refused(error, refusalCode(code))) ?? null;

/** Bulk placement for the membership migration driver. */
function membershipUpgrade(pairs: readonly ProvenPair[], now: number) {
  return compose({ via: via.upgrade, pairs, now });
}

function compose(change: Change | Placement) {
  const creation = change.via === via.create
    ? [newProject.bind(change.projectId, change.memberId), ...requireProjectCreation(change, change.actorId)] : [];
  const pairs = JSON.stringify(change.via === via.upgrade ? change.pairs
    : [{ memberId: change.memberId, projectId: change.projectId, revision: change.revision }]);
  const actor = change.via === via.upgrade ? UPGRADE_ACTOR : change.actorId;
  const exit = change.via === via.remove || change.via === via.leave;
  const start = exit ? change.startRevision : null;
  if (exit && !Number.isSafeInteger(start)) throw new Error('An exit requires the exact start revision');
  const request: Request = [pairs, change.via, actor, start];
  return [admitted.bind(...request), ...creation, append.bind(...request, change.now),
    ...(exit ? [close.bind(change.memberId, change.projectId, change.startRevision), ...exitEndings(change)] : [open.bind(pairs)]),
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

const phase = membershipUpgradePhase.key;
const sources = membershipUpgradeSource.values;
const { membership_claim_lost: lost, membership_page_changed: moved } = membershipUpgradeRefusal.key;
export class MembershipUpgradeRefused extends Error {
  constructor(readonly code: typeof lost | typeof moved) {
    super(code === lost ? 'Resume the membership upgrade with its original maintenance claim.'
      : 'Membership upgrade progress or evidence changed. Reload the checkpoint before continuing.');
    this.name = 'MembershipUpgradeRefused';
  }
}
interface Progress {
  generation: number; phase: typeof membershipUpgradePhase.values[number]; source: typeof sources[number];
  after_key: string | null; started_at: number; completed_at: number | null;
  people: number; projects: number; ended_credentials: number; ended_codes: number; unresolved: number;
  claim_digest: string | null; restore_digest: string | null;
}

async function evidencePage(db: RelationalStore, table: Progress['source'], after: string | null, restore?: RestoredEvidence) {
  const spec = evidence.sources[table];
  const source = membershipUpgradeSource.key;
  const offset = restore && after ? (JSON.parse(after) as { offset: number }).offset : 0;
  const inserted = table === source.machine_settings ? [] : restore?.inserted.get(table) ?? [];
  const key = (row: Readonly<Record<string, unknown>>) => evidence.keyOf(row, spec.keys);
  if (offset && (offset > inserted.length || JSON.stringify({ offset, key: key(inserted[offset - 1]!) }) !== after)) {
    throw new MembershipUpgradeRefused(moved);
  }
  const incoming = inserted.slice(offset, offset + spec.limit);
  const keys = restore ? incoming.map(key) : (await rows(db, after === null ? spec.first.bind() : spec.next.bind(after)))
    .map(row => JSON.parse(row.cursor) as Key);
  const last = keys.at(-1);
  const cursor = keys.length < spec.limit ? null : JSON.stringify(restore ? { offset: offset + keys.length, key: last } : last);
  const selected = JSON.stringify(keys);
  const facts = keys.length ? (await rows(db, spec.page.bind(selected))).map(row => row.fact) : [];
  const guards: Bound[] = facts.length ? [spec.agrees.bind(selected, JSON.stringify(facts))] : [];
  const candidates: Candidate[] = [], pairs: ProvenPair[] = [], codes: string[] = [];
  const candidateKeys: Key[] = [];
  const lineages = new Map<string, string[]>();
  const unresolved = new Set<Key>();
  for (const [index, text] of facts.entries()) {
    const fact = JSON.parse(text) as Fact;
    const sourceKey = keys[index]!;
    if (fact.ignored) continue;
    if (restore && [...spec.keys, ...spec.columns].some(column => fact[column] !== (incoming[index]![column] ?? null))) {
      unresolved.add(sourceKey);
      continue;
    }
    if (table === source.member_credentials) {
      if (!isSystemMember(fact.member_id!)) {
        const root = fact.lineage_root!;
        lineages.set(root, [...(lineages.get(root) ?? []), fact.id!]);
      }
      continue;
    }
    if (table === source.enrollment_authorities) {
      codes.push(fact.id!);
      continue;
    }
    const projects = table === source.machine_settings ? evidence.assignments(fact.value ?? null) : [fact.project_id!];
    if (!projects || !fact.member || fact.conflict || (restore && !evidence.restoredOwner(fact, restore))) {
      unresolved.add(sourceKey);
      continue;
    }
    if (!isSystemMember(fact.member)) for (const projectId of projects) {
      candidateKeys.push(sourceKey);
      candidates.push({ memberId: fact.member, projectId });
    }
  }
  if (candidates.length) for (const row of await rows(db, evidence.standing.bind(JSON.stringify(candidates)))) {
    const member = restore?.members.get(row.memberId), project = restore?.projects.get(row.projectId);
    if (!row.memberId || !row.projectId || (restore && (member?.id !== row.memberId || member.created_at !== row.created
      || (restore.foreign && (member.github_id ?? null) !== row.account) || project?.project_id !== row.projectId || project.created_at !== row.projectCreated))) {
      unresolved.add(candidateKeys[row.ordinal]!);
      continue;
    }
    if (row.seen || member?.revoked_at != null) continue;
    if (row.hold === null || (restore?.foreign && row.revoker === FOREIGN_LINEAGE_REVOKER)) {
      pairs.push({ memberId: row.memberId, projectId: row.projectId, revision: row.revision, hold: row.hold });
    }
  }
  return { guards, cursor, pairs, codes, lineages, unresolved: [...unresolved] };
}

const progress = read<[], Progress>({
  name: 'placement.progress', sql: 'SELECT * FROM project_membership_upgrade WHERE id=1',
});
const claimed = assertion<[owner: string, operation: string, at: number]>({
  name: 'placement.claim', refusal: refusalCode(lost),
  when: `EXISTS (SELECT 1 FROM schema_meta WHERE key='${MAINTENANCE_CLAIM_KEY}' AND ?1<>''
    AND json_extract(value,'$.owner')=?1 AND json_extract(value,'$.operation')=?2 AND json_extract(value,'$.claimed_at')=?3)`,
});
const atPage = assertion<[generation: number, phase: string, source: string, after: string | null, claim: string | null, restore: string | null]>({
  name: 'placement.position', refusal: refusalCode(moved),
  when: `EXISTS (SELECT 1 FROM project_membership_upgrade WHERE id=1 AND generation=?1 AND phase=?2 AND source=?3
    AND after_key IS ?4 AND claim_digest IS ?5 AND restore_digest IS ?6)`,
});
const begin = write<[claim: string, restore: string | null, at: number]>({
  name: 'placement.begin',
  sql: `UPDATE project_membership_upgrade SET generation=generation+1,phase='${phase.running}',source='${sources[0]}',
    claim_digest=?1,restore_digest=?2,started_at=?3,completed_at=NULL,after_key=NULL,people=0,projects=0,
    ended_credentials=0,ended_codes=0,unresolved=0,unresolved_by_source='{}',dismissed_at=NULL,dismissed_by=NULL WHERE id=1`,
});

const subjects = `WITH subjects AS (SELECT DISTINCT 'member/'||json_extract(value,'$.memberId') AS subject,1 AS person FROM json_each(?1)
  UNION ALL SELECT DISTINCT 'project/'||json_extract(value,'$.projectId'),0 FROM json_each(?1))`;
const tally = write<[pairs: string, generation: number]>({
  name: 'placement.tally',
  sql: `${subjects}, fresh AS (SELECT person FROM subjects s WHERE NOT EXISTS
    (SELECT 1 FROM project_membership_upgrade_marks m WHERE m.subject=s.subject AND m.generation=?2))
    UPDATE project_membership_upgrade SET people=people+(SELECT count(*) FROM fresh WHERE person=1),
      projects=projects+(SELECT count(*) FROM fresh WHERE person=0) WHERE id=1`,
});
const remember = write<[pairs: string, generation: number]>({
  name: 'placement.remember',
  sql: `${subjects} INSERT INTO project_membership_upgrade_marks(subject,generation)
    SELECT subject,?2 FROM subjects WHERE true ON CONFLICT(subject) DO UPDATE SET generation=excluded.generation WHERE generation<>?2`,
});
const review = write<[generation: number, source: string, keys: string]>({
  name: 'placement.review',
  sql: `INSERT INTO project_membership_upgrade_review(generation,source,source_key)
    SELECT ?1,?2,value FROM json_each(?3)`,
});
const checkpoint = write<[source: string, after: string | null, complete: number | null, credentials: number, codes: number, unresolved: number]>({
  name: 'placement.checkpoint',
  sql: `UPDATE project_membership_upgrade SET source=?1,after_key=?2,completed_at=?3,
    phase=CASE WHEN ?3 IS NULL THEN '${phase.running}' ELSE '${phase.complete}' END,
    ended_credentials=ended_credentials+?4,ended_codes=ended_codes+?5,unresolved=unresolved+?6,
    unresolved_by_source=json_set(unresolved_by_source,'$.'||source,COALESCE(json_extract(unresolved_by_source,'$.'||source),0)+?6)
    WHERE id=1`,
});

// Cap live rows per root so a page reads at most 32 bounded lineages, including one overflow probe each.
const LINEAGE_LIMIT = 128;
const liveTokens = `(SELECT CASE WHEN count(*)<=${LINEAGE_LIMIT} THEN json_group_array(CASE WHEN eligible THEN id END) END
  FROM (SELECT c.id,(c.purpose IS NULL AND ${personMemberSql('c.member_id')}) AS eligible
    FROM member_credentials c INDEXED BY idx_member_credentials_live_lineage
    WHERE c.lineage_root=j.value AND c.revoked_at IS NULL ORDER BY c.rowid LIMIT ${LINEAGE_LIMIT + 1}))`;
const liveLineages = read<[roots: string], { root: string; tokens: string | null }>({
  name: 'placement.liveLineages', sql: `SELECT j.value AS root,${liveTokens} AS tokens FROM json_each(?1) j ORDER BY j.key`,
});
const sameLineages = assertion<[roots: string, tokens: string]>({
  name: 'placement.sameLineages', refusal: refusalCode(moved),
  when: `NOT EXISTS (SELECT 1 FROM json_each(?1) j WHERE ${liveTokens} IS NOT json_extract(?2,'$['||j.key||']'))`,
});

/** Runs on the lifecycle store, under the maintenance claim held across schema application and handoff. */
export async function upgradeProjectMemberships(store: RelationalStore, claim: MaintenanceClaim,
  options: { pages?: number; restore?: RestoredEvidence } = {}) {
  const { restore, pages = Infinity } = options;
  if (restore && (!Number.isSafeInteger(restore.schemaVersion) || restore.schemaVersion < 1 || !restore.artifactHash)) {
    throw new MembershipUpgradeRefused(moved);
  }
  const guard = claimed.bind(claim.owner, claim.operation, claim.claimed_at);
  const db = guardedStore(store, {
    covers: 'every', before: () => [guard],
    refusal(error) {
      for (const code of [lost, moved] as const) if (refused(error, refusalCode(code))) throw new MembershipUpgradeRefused(code);
      throw error;
    },
  });
  const digest = await sha256Hex(JSON.stringify([claim.owner, claim.operation, claim.claimed_at]));
  const artifact = restore ? await sha256Hex(JSON.stringify([restore.artifactHash, restore.schemaVersion, restore.foreign])) : null;
  const current = async () => {
    const row = await first(db, progress.bind());
    if (!row) throw new MembershipUpgradeRefused(moved);
    if (row.phase === phase.running && (row.claim_digest !== digest || row.restore_digest !== artifact)) throw new MembershipUpgradeRefused(lost);
    return row;
  };
  const position = (p: Progress) => atPage.bind(p.generation, p.phase, p.source, p.after_key, p.claim_digest, p.restore_digest);
  let p = await current();
  if (p.phase !== phase.running) {
    if (restore ? restore.schemaVersion >= NEXT_PROJECT_MEMBERSHIP || p.restore_digest === artifact : p.phase !== phase.pending) return p;
    if (restore && p.phase === phase.pending) throw new MembershipUpgradeRefused(moved);
    await commit(db, position(p), begin.bind(digest, artifact, claim.claimed_at));
    p = await current();
  }
  for (let i = 0; i < pages && p.phase === phase.running; i++) {
    const page = await evidencePage(db, p.source, p.after_key, restore);
    const statements: Bound[] = [position(p), ...page.guards];
    if (page.pairs.length) {
      const pairs = JSON.stringify(page.pairs);
      statements.push(...membershipUpgrade(page.pairs, p.started_at), tally.bind(pairs, p.generation), remember.bind(pairs, p.generation));
    }
    let ended = 0;
    if (page.lineages.size) {
      const roots = JSON.stringify([...page.lineages.keys()]);
      const live = await rows(db, liveLineages.bind(roots));
      statements.push(sameLineages.bind(roots, JSON.stringify(live.map(row => row.tokens))));
      for (const { root, tokens } of live) {
        const selected = page.lineages.get(root)!;
        if (tokens === null) {
          page.unresolved.push(...selected.map(id => [id]));
          continue;
        }
        const ids = JSON.parse(tokens) as (string | null)[];
        if (ids.some(id => id === null || (restore && !restore.insertedCredentialIds.has(id)))) throw new MembershipUpgradeRefused(moved);
        ended += ids.length;
        statements.push(revokeLineageWrite(p.started_at, UPGRADE_ACTOR, selected[0]!));
      }
    }
    if (page.unresolved.length) statements.push(review.bind(p.generation, p.source, JSON.stringify(page.unresolved)));
    for (const code of page.codes) statements.push(enrollmentRevoke.bind(p.started_at, UPGRADE_ACTOR, code));
    const next = page.cursor ? p.source : sources[sources.indexOf(p.source) + 1];
    await commit(db, ...statements, checkpoint.bind(next ?? p.source, page.cursor, next ? null : Date.now(), ended, page.codes.length, page.unresolved.length));
    p = await current();
  }
  return p;
}
