import { membershipKind, membershipUpgradePhase, membershipUpgradeRefusal, membershipUpgradeSource, membershipRefusal, membershipVia, type membershipStart, type MembershipVia } from '@goondocks/myco-shared/vocabulary';
import { isSystemMember, personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { FOREIGN_LINEAGE_REVOKER } from '../../constants.js';
import { sha256Hex } from '../../hash.js';
import { guardedStore } from '../kernel/guarded-store.js';
import { evidence, type Candidate, type EvidenceSource, type Fact, type Key, type Placement as ProvenPair } from './membership-evidence.js';
import { exitEndings } from './binding-endings.js';
import { endUnseenGrants } from './grants.js';
import { endHeldPairs } from './held-people.js';
import { claimGuard, claimLost, needsPlacement, ownPlacementClaim, type PlacementGuard } from './placement-guard.js';
import { assertion, commit, first, read, refusalCode, refused, rows, write, type Bound } from '../index.js';
import { abortSql } from '../kernel/refusal.js';
import { requireProjectCreation } from '../storage/projects.js';
import { requeueEveryLiveKey } from '../telemetry/requeue.js';

const via = membershipVia.key;
const kind = membershipKind.key;
const reason = membershipRefusal.key;
const COUNTER_MISMATCH = refusalCode(reason.membership_counter_mismatch);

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
    WHEN ?2 IN ('${via.add}','${via.remove}','${via.invite}') AND NOT EXISTS (
      SELECT 1 FROM members actor WHERE actor.id=?3 AND ${personMemberSql('actor.id')}
      AND actor.revoked_at IS NULL AND actor.role='admin') THEN ${abortSql(refusalCode(reason.not_admin))}
    WHEN ?2 IN ('${via.create}','${via.leave}') AND ?3 IS NOT r.member_id THEN ${abortSql(refusalCode(reason.self_only))}
    WHEN m.id IS NULL OR (m.revoked_at IS NOT NULL AND NOT
      (?2='${via.upgrade}' AND m.revoked_by IS '${FOREIGN_LINEAGE_REVOKER}' AND m.revoked_at IS r.hold)) OR NOT (${personMemberSql('m.id')})
      THEN ${abortSql(refusalCode(reason.target_not_live_person))}
    WHEN p.project_id IS NULL AND ?2<>'${via.create}' THEN ${abortSql(refusalCode(reason.project_missing))}
    WHEN p.archived_at IS NOT NULL AND ?2 IN ('${via.add}','${via.create}','${via.invite}') THEN ${abortSql(refusalCode(reason.project_archived))}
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
type Invited = Action<typeof via.invite> & { pairs: readonly Pair[]; actorId: string };

/** Compose the change and its resulting state with the caller's other writes in one commit. */
export function membershipChange(change: Change) {
  switch (change.via) {
    case via.add: case via.create: case via.leave: case via.remove: return compose(change);
    default: throw new Error('Invalid membership change');
  }
}

/** For the commit that adds a person: they are put in every Project their invitation names, by whoever made it. */
export const invitedMemberships = ({ memberId, projectIds, actorId, now }: { memberId: string; projectIds: readonly string[]; actorId: string; now: number }): readonly Bound[] =>
  projectIds.length === 0 ? [] : compose({ via: via.invite, actorId, now, pairs: projectIds.map(projectId => ({ memberId, projectId, revision: 0 })) });

/** Commits one change and answers the pair as it then stands. */
export async function changeMembership(db: RelationalStore, change: Change): Promise<MembershipState> {
  const results = await commit(db, ...membershipChange(change));
  const held = results.at(-1)?.results[0] as MembershipState | undefined;
  if (!held) throw new Error('A membership change answered no state');
  return held;
}

const revisionOf = read<[member: string], { revision: number }>({ name: 'membership.revisionOf', sql: 'SELECT membership_revision AS revision FROM members WHERE id=?1 AND revoked_at IS NULL' });
/** The revision a change of this person's Projects is made against; null for one who is no longer a member. */
export const membershipRevisionOf = async (db: RelationalStore, memberId: string): Promise<number | null> => (await first(db, revisionOf.bind(memberId)))?.revision ?? null;

/** One membership that has ended: which it was, how, by whom and when. */
export interface EndedMembership { memberId: string; projectId: string; startRevision: number; via: typeof via.leave | typeof via.remove; endedBy: string; endedAt: number }
const ended = read<[member: string, project: string, start: number], EndedMembership>({
  name: 'membership.ended',
  sql: `SELECT member_id AS memberId,project_id AS projectId,start_revision AS startRevision,via,actor_id AS endedBy,at AS endedAt
    FROM project_membership_history WHERE member_id=?1 AND project_id=?2 AND start_revision=?3 AND kind='${kind.end}'`,
});
/** Ends the one membership `change` names and answers how it ended. The same request again answers the same. */
export async function endMembership(db: RelationalStore, change: Extract<Change, { startRevision: number }>): Promise<EndedMembership> {
  const results = await commit(db, ...membershipChange(change), ended.bind(change.memberId, change.projectId, change.startRevision));
  const end = results.at(-1)?.results[0] as EndedMembership | undefined;
  if (!end) throw new Error('A membership exit answered no end');
  return end;
}

const endEvery = write<[project: string, actor: string, now: number]>({
  name: 'membership.endEvery',
  sql: `INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    SELECT c.member_id,m.membership_revision+1,c.project_id,'${kind.end}','${via.remove}',?2,?3,c.start_revision
    FROM project_memberships c JOIN members m ON m.id=c.member_id WHERE c.project_id=?1`,
});
const closeEvery = write<[project: string]>({ name: 'membership.closeEvery', sql: 'DELETE FROM project_memberships WHERE project_id=?1' });
const advanceEvery = write<[project: string]>({
  name: 'membership.advanceEvery',
  sql: `UPDATE members SET membership_revision=membership_revision+1 WHERE id IN (SELECT h.member_id FROM project_membership_history h
    JOIN members m ON m.id=h.member_id WHERE h.project_id=?1 AND h.kind='${kind.end}' AND h.revision=m.membership_revision+1)`,
});
/** For the commit that removes a Project: everybody in it leaves, whether or not they still have access to the server. */
export const endEveryMembership = (projectId: string, actorId: string, now: number): Bound[] =>
  [endEvery.bind(projectId, actorId, now), closeEvery.bind(projectId), advanceEvery.bind(projectId)];

/** Why a commit carrying a membership change was refused by the change itself, or null when something else stopped it. */
export const membershipRefusedAs = (error: unknown) => membershipRefusal.values.find(code => refused(error, refusalCode(code))) ?? null;

/** Bulk placement for the membership migration driver. */
function membershipUpgrade(pairs: readonly ProvenPair[], now: number) {
  return compose({ via: via.upgrade, pairs, now });
}

function compose(change: Change | Placement | Invited) {
  const creation = change.via === via.create
    ? [newProject.bind(change.projectId, change.memberId), ...requireProjectCreation(change, change.actorId)] : [];
  const pairs = JSON.stringify('pairs' in change ? change.pairs
    : [{ memberId: change.memberId, projectId: change.projectId, revision: change.revision }]);
  const actor = change.via === via.upgrade ? UPGRADE_ACTOR : change.actorId;
  const exit = change.via === via.remove || change.via === via.leave;
  const start = exit ? change.startRevision : null;
  if (exit && !Number.isSafeInteger(start)) throw new Error('An exit requires the exact start revision');
  const request: Request = [pairs, change.via, actor, start];
  return [admitted.bind(...request), ...creation, append.bind(...request, change.now),
    ...(exit ? [close.bind(change.memberId, change.projectId, change.startRevision), ...exitEndings(change), endUnseenGrants(change.memberId, change.actorId, change.now)] : [open.bind(pairs), endHeldPairs(pairs)]),
    advance.bind(pairs), advanced.bind(pairs), state.bind(pairs)] as const;
}

const UPGRADE_ACTOR = 'project-membership-upgrade';
const phase = membershipUpgradePhase.key;
const source = membershipUpgradeSource.key;
const sources = membershipUpgradeSource.values;
const { membership_claim_lost: lost, membership_page_changed: moved } = membershipUpgradeRefusal.key;
const PAGE_CHANGED = refusalCode(moved);

const REFUSED = {
  [lost]: 'Something else holds this server’s writes, so nobody could be placed in projects. Finish the server update or rollback that holds them, then start again. If none is running, release its hold as “Release a hosted maintenance claim by hand” in docs/self-hosting.md says.',
  [moved]: 'What placing people in projects had read changed before it was written. Every page before it is kept; start it again to go on.',
} as const;

export class MembershipUpgradeRefused extends Error {
  /** `at` is the position the refused page was to leave. */
  constructor(readonly code: keyof typeof REFUSED, readonly at?: string, options?: { cause?: unknown }) {
    super(REFUSED[code], options);
    this.name = 'MembershipUpgradeRefused';
  }
}
/** Whether a placement stopped because the claim it runs under is not the one the server holds. */
export const membershipClaimLost = (error: unknown): boolean => error instanceof MembershipUpgradeRefused ? error.code === lost : claimLost(error);
export interface PlacementProgress {
  generation: number; phase: typeof membershipUpgradePhase.values[number]; source: typeof sources[number];
  after_key: string | null; started_at: number; completed_at: number | null;
  people: number; projects: number; ended_credentials: number; ended_codes: number; unresolved: number;
  claim_digest: string | null; restore_digest: string | null;
}

async function evidencePage(db: RelationalStore, table: EvidenceSource, after: string | null) {
  const spec = evidence.sources[table];
  const keys = (await rows(db, after === null ? spec.first.bind() : spec.next.bind(after))).map(row => JSON.parse(row.cursor) as Key);
  const cursor = keys.length < spec.limit ? null : JSON.stringify(keys.at(-1));
  const selected = JSON.stringify(keys);
  const facts = keys.length ? (await rows(db, spec.page.bind(selected))).map(row => row.fact) : [];
  const guards: Bound[] = facts.length ? [spec.agrees.bind(selected, JSON.stringify(facts))] : [];
  const candidates: Candidate[] = [], pairs: ProvenPair[] = [];
  const candidateKeys: Key[] = [];
  const unresolved = new Set<Key>();
  for (const [index, text] of facts.entries()) {
    const fact = JSON.parse(text) as Fact;
    const sourceKey = keys[index]!;
    if (fact.ignored) continue;
    const projects = table === source.machine_settings ? evidence.assignments(fact.value ?? null) : [fact.project_id!];
    if (!projects || !fact.member || fact.conflict) {
      unresolved.add(sourceKey);
      continue;
    }
    if (!isSystemMember(fact.member)) for (const projectId of projects) {
      candidateKeys.push(sourceKey);
      candidates.push({ memberId: fact.member, projectId });
    }
  }
  if (candidates.length) for (const row of await rows(db, evidence.standing.bind(JSON.stringify(candidates)))) {
    if (!row.memberId || !row.projectId) {
      unresolved.add(candidateKeys[row.ordinal]!);
      continue;
    }
    if (row.seen) continue;
    if (row.hold === null) {
      pairs.push({ memberId: row.memberId, projectId: row.projectId, revision: row.revision, hold: row.hold });
    } else if (row.revoker === FOREIGN_LINEAGE_REVOKER) unresolved.add(candidateKeys[row.ordinal]!);
  }
  return { guards, cursor, pairs, unresolved: [...unresolved] };
}

const progress = read<[], PlacementProgress>({
  name: 'placement.progress', sql: 'SELECT * FROM project_membership_upgrade WHERE id=1',
});
const atPage = assertion<[generation: number, phase: string, source: string, after: string | null, claim: string | null, restore: string | null]>({
  name: 'placement.position', refusal: PAGE_CHANGED,
  when: `EXISTS (SELECT 1 FROM project_membership_upgrade WHERE id=1 AND generation=?1 AND phase=?2 AND source=?3
    AND after_key IS ?4 AND claim_digest IS ?5 AND restore_digest IS ?6)`,
});
const begin = write<[claim: string, at: number]>({
  name: 'placement.begin',
  sql: `UPDATE project_membership_upgrade SET generation=generation+1,phase='${phase.running}',source='${sources[0]}',
    claim_digest=?1,restore_digest=NULL,started_at=?2,completed_at=NULL,after_key=NULL,people=0,projects=0,
    ended_credentials=0,ended_codes=0,unresolved=0,unresolved_by_source='{}',dismissed_at=NULL,dismissed_by=NULL WHERE id=1`,
});
/** The holder of this server's one claim goes on with an update's placement whose own claim is gone. */
const takeOver = write<[claim: string]>({ name: 'placement.takeOver', sql: 'UPDATE project_membership_upgrade SET claim_digest=?1 WHERE id=1' });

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
    SELECT ?1,?2,value FROM json_each(?3) WHERE true ON CONFLICT DO NOTHING`,
});
/** Counts the records of `keys` the review list does not hold yet, so it runs before they are added. */
const checkpoint = write<[source: string, after: string | null, keys: string]>({
  name: 'placement.checkpoint',
  sql: `WITH found AS (SELECT count(*) AS n FROM json_each(?3) j WHERE NOT EXISTS (SELECT 1 FROM project_membership_upgrade_review r
      WHERE r.generation=(SELECT generation FROM project_membership_upgrade WHERE id=1) AND r.source=(SELECT source FROM project_membership_upgrade WHERE id=1) AND r.source_key=j.value))
    UPDATE project_membership_upgrade SET source=?1,after_key=?2,unresolved=unresolved+(SELECT n FROM found),
    unresolved_by_source=json_set(unresolved_by_source,'$.'||source,COALESCE(json_extract(unresolved_by_source,'$.'||source),0)+(SELECT n FROM found))
    WHERE id=1`,
});

/** One page of the sign-ins or codes a placement ends. */
const ENDING_PAGE = 500;
const unpurposed = {
  credentials: `member_credentials INDEXED BY idx_member_credentials_live_lineage WHERE revoked_at IS NULL AND purpose IS NULL AND ${personMemberSql('member_id')}`,
  codes: 'enrollment_authorities INDEXED BY idx_enrollment_authorities_open WHERE used_at IS NULL AND revoked_at IS NULL AND purpose IS NULL',
};
/** Ends one page, counted into the record first. */
const ending = (name: 'credentials' | 'codes', table: string) => {
  const count = write<[]>({ name: `placement.${name}Counted`,
    sql: `UPDATE project_membership_upgrade SET ended_${name}=ended_${name}+(SELECT count(*) FROM (SELECT 1 FROM ${unpurposed[name]} LIMIT ${ENDING_PAGE})) WHERE id=1` });
  const end = write<[at: number, by: string]>({ name: `placement.${name}Ended`,
    sql: `UPDATE ${table} SET revoked_at=?1,revoked_by=?2 WHERE id IN (SELECT id FROM ${unpurposed[name]} LIMIT ${ENDING_PAGE})` });
  return (at: number) => [count.bind(), end.bind(at, UPGRADE_ACTOR)];
};
const endCredentials = ending('credentials', source.member_credentials), endCodes = ending('codes', source.enrollment_authorities);
const credentialsDone = write<[]>({ name: 'placement.credentialsDone',
  sql: `UPDATE project_membership_upgrade SET source='${source.enrollment_authorities}' WHERE id=1 AND NOT EXISTS (SELECT 1 FROM ${unpurposed.credentials})` });
const noneLeft = `NOT (EXISTS (SELECT 1 FROM ${unpurposed.credentials}) OR EXISTS (SELECT 1 FROM ${unpurposed.codes}))`;
const complete = write<[at: number]>({ name: 'placement.complete',
  sql: `UPDATE project_membership_upgrade SET phase='${phase.complete}',completed_at=?1,dismissed_at=NULL,dismissed_by=NULL WHERE id=1 AND ${noneLeft}` });
const isComplete = `EXISTS (SELECT 1 FROM project_membership_upgrade WHERE id=1 AND phase='${phase.complete}')`;
/** One whole re-read of each telemetry key's reports: what it delivered where its creator is no member is taken back. */
const requeueReports = requeueEveryLiveKey(isComplete);
interface PlacementOptions { pages?: number }
/**
 * Places people in the Projects their recorded work names, then ends every sign-in and code issued without a purpose.
 * Each page is one commit under `held`, so whoever holds the same guard goes on from the last page that landed.
 */
export async function upgradeProjectMemberships(store: RelationalStore, held: PlacementGuard, options: PlacementOptions = {}): Promise<PlacementProgress> {
  const { pages = Infinity } = options;
  let at: string | undefined;
  const db = guardedStore(store, {
    covers: 'every', before: () => [held.held()],
    refusal(error) {
      if (refused(error, held.lost)) throw new MembershipUpgradeRefused(lost, at, { cause: error });
      if (refused(error, PAGE_CHANGED)) throw new MembershipUpgradeRefused(moved, at, { cause: error });
      throw error;
    },
  });
  const digest = await sha256Hex(JSON.stringify(held.holder));
  const position = (p: PlacementProgress) => {
    at = JSON.stringify([p.generation, p.phase, p.source, p.after_key]);
    return atPage.bind(p.generation, p.phase, p.source, p.after_key, p.claim_digest, p.restore_digest);
  };
  // The page's own commit answers the record it leaves, so a commit that ends the guard is read too.
  const commitPage = async (...statements: Bound[]) => (await commit(db, ...statements, progress.bind())).at(-1)!.results[0] as PlacementProgress;

  let p = await first(db, progress.bind());
  if (!p) throw new MembershipUpgradeRefused(moved);
  const own = p.claim_digest === digest && p.restore_digest === null;
  if (!own || p.phase !== phase.running) {
    const unfinished = p.phase === phase.running && p.restore_digest === null;
    // What an import left unfinished stays as it is: the record says how it stood before that import.
    if (!unfinished && p.phase !== phase.pending) return p;
    p = await commitPage(position(p), unfinished ? takeOver.bind(digest) : begin.bind(digest, held.at));
  }
  for (let page = 0; page < pages && p.phase === phase.running; page++) {
    if (p.source === source.member_credentials || p.source === source.enrollment_authorities) {
      // The last stage ends both, so a sign-in issued since the first was done is ended before the placement completes.
      const last = p.source === source.enrollment_authorities;
      p = await commitPage(position(p), ...endCredentials(p.started_at), ...(last ? endCodes(p.started_at) : []),
        ...(last ? [complete.bind(Date.now()), ...requeueReports.map(statement => statement.bind()),
          ...(held.release ? [held.release] : [])] : [credentialsDone.bind()]));
      continue;
    }
    const found = await evidencePage(db, p.source, p.after_key);
    const statements: Bound[] = [position(p), ...found.guards];
    if (found.pairs.length) {
      const pairs = JSON.stringify(found.pairs);
      statements.push(...membershipUpgrade(found.pairs, p.started_at), tally.bind(pairs, p.generation), remember.bind(pairs, p.generation));
    }
    const unresolved = JSON.stringify(found.unresolved);
    statements.push(checkpoint.bind(found.cursor ? p.source : sources[sources.indexOf(p.source) + 1]!, found.cursor, unresolved));
    if (found.unresolved.length) statements.push(review.bind(p.generation, p.source, unresolved));
    p = await commitPage(...statements);
  }
  return p;
}

/**
 * Runs the pass to its end. A page whose answer was lost may have committed, so a page that finds the record moved goes
 * on from where the record stands; a second refusal at one position is the caller's to explain.
 */
export async function finishPlacement(store: RelationalStore, held: PlacementGuard): Promise<PlacementProgress> {
  for (let stopped: string | undefined; ;) {
    try { return await upgradeProjectMemberships(store, held); }
    catch (error) {
      if (!(error instanceof MembershipUpgradeRefused) || error.code !== moved || error.at === undefined || error.at === stopped) throw error;
      stopped = error.at;
    }
  }
}

/**
 * Places this store's people for a server nothing else has open, under a claim of its own that the completing commit
 * removes. An interrupted run leaves the claim, and the next one goes on under it, or under a new one where it is gone.
 * Null where nobody is to be placed.
 */
export async function placeUnderOwnClaim(db: RelationalStore, now: number): Promise<PlacementProgress | null> {
  if (!await needsPlacement(db)) return null;
  const claim = await ownPlacementClaim(db, now);
  if (claim === null) throw new MembershipUpgradeRefused(lost);
  return finishPlacement(db, claimGuard(claim, { releases: true }));
}
