import { membershipKind, membershipUpgradePhase, membershipUpgradeRefusal, membershipUpgradeSource, membershipRefusal, membershipVia, type membershipStart, type MembershipVia } from '@goondocks/myco-shared/vocabulary';
import { admitMemberships, membershipPages, UPGRADE_ACTOR } from './membership-restore.js';
import { isSystemMember, personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { FOREIGN_LINEAGE_REVOKER } from '../../constants.js';
import { sha256Hex } from '../../hash.js';
import { guardedStore } from '../kernel/guarded-store.js';
import { NEXT_MEMBERSHIP_SWITCH } from '../schema-vNEXT-membership-switch.js';
import { evidence, type Candidate, type EvidenceSource, type Fact, type Key, type Placement as ProvenPair, type RestoredEvidence } from './membership-evidence.js';
import { exitEndings } from './binding-endings.js';
import { claimGuard, claimLost, needsPlacement, ownPlacementClaim, type PlacementGuard } from './placement-guard.js';
import { assertion, commit, first, read, refusalCode, refused, rows, write, type Bound } from '../index.js';
import { abortSql } from '../kernel/refusal.js';
import { requireProjectCreation } from '../storage/projects.js';
import { requeueEveryLiveKey } from '../telemetry/requeue.js';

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
const source = membershipUpgradeSource.key;
const sources = membershipUpgradeSource.values;
const { membership_claim_lost: lost, membership_page_changed: moved, membership_server_unplaced: serverUnplaced, membership_export_unplaced: exportUnplaced } = membershipUpgradeRefusal.key;
const PAGE_CHANGED = refusalCode(moved);
/** The first schema whose backup says who is in which Project. A restore places the people of an older one from their work. */
export const PLACED_SCHEMA = NEXT_MEMBERSHIP_SWITCH;

const REFUSED = {
  [lost]: 'Something else holds this server’s writes, so nobody could be placed in projects. Finish the server update or rollback that holds them, then start again. If none is running, release its hold as “Release a hosted maintenance claim by hand” in docs/self-hosting.md says.',
  [moved]: 'What placing people in projects had read changed before it was written. Every page before it is kept; start it again to go on.',
  [serverUnplaced]: 'This server has not placed its own people in projects yet, so nothing was imported. Run myco server update; a self-hosted server also does it when it starts. Then import the same export again.',
  [exportUnplaced]: 'This export was taken from a server that had not placed its people in projects yet, so nothing was imported. Run myco server update on that server, take a new export there, then import that one.',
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

async function evidencePage(db: RelationalStore, table: EvidenceSource, after: string | null, restore?: RestoredEvidence) {
  const spec = evidence.sources[table];
  const arrived = table === source.machine_settings ? [] : restore?.inserted.get(table) ?? [];
  const from = evidence.following(table, arrived, after);
  const incoming = arrived.slice(from, from + spec.limit);
  const keys = restore ? incoming.map(row => evidence.keyOf(row, spec.keys)) : (await rows(db, after === null ? spec.first.bind() : spec.next.bind(after)))
    .map(row => JSON.parse(row.cursor) as Key);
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
    if (restore && [...spec.keys, ...spec.columns].some(column => fact[column] !== (incoming[index]![column] ?? null))) {
      unresolved.add(sourceKey);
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
    const imported = row.revoker === FOREIGN_LINEAGE_REVOKER;
    if (row.hold === null || (restore?.foreign && imported)) {
      pairs.push({ memberId: row.memberId, projectId: row.projectId, revision: row.revision, hold: row.hold });
    } else if (imported) unresolved.add(candidateKeys[row.ordinal]!);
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
const begin = write<[claim: string, restore: string | null, at: number]>({
  name: 'placement.begin',
  sql: `UPDATE project_membership_upgrade SET generation=generation+1,phase='${phase.running}',source='${sources[0]}',
    claim_digest=?1,restore_digest=?2,started_at=?3,completed_at=NULL,after_key=NULL,people=0,projects=0,
    ended_credentials=0,ended_codes=0,unresolved=0,unresolved_by_source='{}',dismissed_at=NULL,dismissed_by=NULL WHERE id=1`,
});
/** A restore adds to what this server's record already says: its counts, its review list and when it was last complete all stay. */
const beginRestore = write<[claim: string, restore: string | null, at: number]>({
  name: 'placement.beginRestore',
  sql: `UPDATE project_membership_upgrade SET generation=generation+1,phase='${phase.running}',source='${sources[0]}',
    claim_digest=?1,restore_digest=?2,started_at=?3,after_key=NULL WHERE id=1`,
});
const carried = (['marks', 'review'] as const).map(kept => write<[]>({ name: `placement.${kept}Carried`,
  sql: `UPDATE project_membership_upgrade_${kept} SET generation=generation+1 WHERE generation=(SELECT generation-1 FROM project_membership_upgrade WHERE id=1)` }));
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
const arrivedEnded = (table: string, ids: string) => `(SELECT count(*) FROM json_each(${ids}) j CROSS JOIN ${table} a ON a.id=j.value
  WHERE a.revoked_by='${UPGRADE_ACTOR}' AND a.revoked_at>=started_at)`;
/** Adds the sign-ins and codes a restore brought here already ended. */
const countArrived = write<[credentials: string, codes: string]>({ name: 'placement.arrivedEnded',
  sql: `UPDATE project_membership_upgrade SET ended_credentials=ended_credentials+${arrivedEnded(source.member_credentials, '?1')},
    ended_codes=ended_codes+${arrivedEnded(source.enrollment_authorities, '?2')} WHERE id=1 AND phase='${phase.complete}'` });

interface PlacementOptions { pages?: number; restore?: RestoredEvidence }
/**
 * Places people in the Projects their recorded work names, then ends every sign-in and code issued without a purpose.
 * Each page is one commit under `held`, so whoever holds the same guard goes on from the last page that landed.
 */
export async function upgradeProjectMemberships(store: RelationalStore, held: PlacementGuard, options: PlacementOptions = {}): Promise<PlacementProgress> {
  const { restore, pages = Infinity } = options;
  if (restore && (!Number.isSafeInteger(restore.schemaVersion) || restore.schemaVersion < 1 || !restore.artifactHash)) {
    throw new MembershipUpgradeRefused(moved);
  }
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
  const artifact = restore ? await sha256Hex(JSON.stringify([restore.artifactHash, restore.schemaVersion, restore.foreign])) : null;
  const position = (p: PlacementProgress) => {
    at = JSON.stringify([p.generation, p.phase, p.source, p.after_key]);
    return atPage.bind(p.generation, p.phase, p.source, p.after_key, p.claim_digest, p.restore_digest);
  };
  // The page's own commit answers the record it leaves, so a commit that ends the guard is read too.
  const commitPage = async (...statements: Bound[]) => (await commit(db, ...statements, progress.bind())).at(-1)!.results[0] as PlacementProgress;

  let p = await first(db, progress.bind());
  if (!p) throw new MembershipUpgradeRefused(moved);
  if (restore && restore.schemaVersion >= PLACED_SCHEMA) return p;
  const own = p.claim_digest === digest && p.restore_digest === artifact;
  if (!own || p.phase !== phase.running) {
    const unfinished = p.phase === phase.running && p.restore_digest === null;
    if (restore && (unfinished || p.phase === phase.pending)) throw new MembershipUpgradeRefused(serverUnplaced);
    // What an ended restore left unfinished begins again under the next one. An update leaves a restore's placement to the restore.
    if (restore ? own && p.phase === phase.complete : !unfinished && p.phase !== phase.pending) return p;
    p = await commitPage(position(p), ...(unfinished ? [takeOver.bind(digest)]
      : restore ? [beginRestore.bind(digest, artifact, held.at), ...carried.map(statement => statement.bind())] : [begin.bind(digest, artifact, held.at)]));
  }
  for (let page = 0; page < pages && p.phase === phase.running; page++) {
    if (p.source === source.member_credentials || p.source === source.enrollment_authorities) {
      // The last stage ends both, so a sign-in issued since the first was done is ended before the placement completes.
      const last = p.source === source.enrollment_authorities;
      p = await commitPage(position(p), ...endCredentials(p.started_at), ...(last ? endCodes(p.started_at) : []),
        ...(last ? [complete.bind(Date.now()), ...(restore ? [countArrived.bind(...restore.ended)] : requeueReports.map(statement => statement.bind())),
          ...(held.release ? [held.release] : [])] : [credentialsDone.bind()]));
      continue;
    }
    const found = await evidencePage(db, p.source, p.after_key, restore);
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
export async function finishPlacement(store: RelationalStore, held: PlacementGuard, options: Pick<PlacementOptions, 'restore'> = {}): Promise<PlacementProgress> {
  for (let stopped: string | undefined; ;) {
    try { return await upgradeProjectMemberships(store, held, options); }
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
