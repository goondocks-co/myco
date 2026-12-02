import { PARSER_VERSION, SESSION_PACK_FORMAT } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import { observeTranscriptRetention } from '../../ingest/retention.js';
import { jsonKeys } from '../ddl.js';
import { assertion, commit, commitNamed, first, read, refusalCode, refused, rows, write } from '../index.js';
import { SETTINGS_REVISION_CONFLICT } from '../meta/settings-observation.js';
import { sessionMaterialReadySql } from './material.js';
import { enqueuePackRecheckSql, PACK_FAILURE_TABLE, PACK_RECHECK_DELAY_MS, PACK_RECHECK_TABLE, PACK_VERIFIED_FORMAT_INDEX } from './session-pack-recheck-schema.js';
import { claimedPackRecheck, packRecheckClaimGuard, packRecheckMoved, type PackRecheck } from './session-pack-rechecks.js';
import { SESSION_PACK_WORK_V1 } from './session-pack-schema.js';

const DAY_MS = 86_400_000;
const SESSION_PACK_ABANDON_MS = DAY_MS;
const SESSION_PACK_CANDIDATES = 32;
export const SESSION_PACK_WORK_PAGE = 4;

/** The pack rows a session owns, in deletion order, with their primary keys. */
export const SESSION_PACK_DELETION_KEYS = [
  ['session_pack_parts', ['project_id', 'pack_id', 'part_no']],
  ['session_packs', ['project_id', 'pack_id']],
  ['session_temperature', ['project_id', 'session_id']],
  [PACK_RECHECK_TABLE, ['project_id', 'session_id']],
  [PACK_FAILURE_TABLE, ['project_id', 'session_id']],
] as const;
export const SESSION_OWNED_PACK_TABLES = SESSION_PACK_DELETION_KEYS.map(([table]) => table);

interface SessionKey { project_id: string; session_id: string }
interface PackCandidate extends SessionKey { last_received_at: number }
interface Cursor { cursor_received: number; cursor_project: string; cursor_session: string; revision: number }
interface Observation extends SessionKey { last_received_at: number | null; generation: number | null }
interface Claim { pack_id: string; generation: number; transition_revision: number }
export interface SessionPack extends Claim, SessionKey {
  content_revision: number | null;
  state: 'producing' | 'produced' | 'verified' | 'restored';
  stale: 0 | 1;
  stale_reason: 'write' | 'generation' | 'format' | 'mismatch' | 'abandoned' | null;
  format_version: number;
  after_owner: string | null;
  after_kind: string | null;
  after_name: string | null;
  totals_through: string | null;
  parts: number;
  verified_parts: number;
  entry_rows: number;
  total_rows: number;
  decoded_bytes: number;
  stored_bytes: number;
  manifest_digest: string | null;
  created_at: number;
  updated_at: number;
  ineligible_since: number | null;
  produced_at: number | null;
  verified_at: number | null;
}

type Receipt = [received: number, project: string, session: string];
const SESSION_KEY = ['project_id', 'session_id'] as const;
const IDENTITY = '(k.project_id,k.session_id)';
const owned = (alias: string) => `(${alias}.project_id,${alias}.session_id)=${IDENTITY}`;

/** The facts reported for discovery and rechecked by the claim. Missing session or document rows fail their facts. */
const facts = (cutoff: string, now = 'NULL') => ({
  e1: `COALESCE(s.last_received_at<=${cutoff},0)`,
  e2: "COALESCE(d.state='live',0) AND d.generation IS NOT NULL AND d.restore_hold IS NULL",
  e3: sessionMaterialReadySql('k'),
  e4: `NOT EXISTS(SELECT 1 FROM publish_queue q WHERE ${owned('q')})`,
  e5: 'd.due_at IS NULL AND d.publication_after IS NULL AND d.publication_scan_due IS NULL',
  e6: 'd.rollup_after IS NULL',
  e7: `NOT EXISTS(SELECT 1 FROM transcript_publication p WHERE ${owned('p')} AND p.generation=d.generation AND p.parser_version<${PARSER_VERSION})
    AND NOT EXISTS(SELECT 1 FROM document_rebuild_receipts r WHERE ${owned('r')} AND r.rebuilt=0)`,
  e8: "NOT EXISTS(SELECT 1 FROM transcript_reread_jobs WHERE state='running')",
  e9: `NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE ${owned('z')})`,
  e10: "NOT EXISTS(SELECT 1 FROM restore_jobs WHERE state='running')",
  e11: `NOT EXISTS(SELECT 1 FROM session_packs p WHERE ${owned('p')})
    AND NOT EXISTS(SELECT 1 FROM session_temperature t WHERE ${owned('t')} AND t.temperature<>'hot')
    AND NOT EXISTS(SELECT 1 FROM ${PACK_FAILURE_TABLE} f WHERE ${owned('f')} AND f.format_version=${SESSION_PACK_FORMAT}
      AND (f.error_code IS NOT NULL OR (f.generation=d.generation AND f.retry_after>${now})))`,
});
type Fact = keyof ReturnType<typeof facts>;
type Eligibility = Observation & Record<Fact, 0 | 1> & { token_id: string | null };
const DISCOVERY_FACTS = Object.keys(facts('?2')) as Fact[];
const CONTINUING_FACTS = DISCOVERY_FACTS.filter(fact => fact !== 'e1' && fact !== 'e11');

export const packEligible = (row: Eligibility): boolean => DISCOVERY_FACTS.every(fact => row[fact] === 1);
export const packMaterialReady = (row: Eligibility): boolean => CONTINUING_FACTS.every(fact => row[fact] === 1);
export const packCutoff = (now: number, days: number) => now - days * DAY_MS;
const factsFrom = (keys: string) => `FROM (${keys}) k LEFT JOIN sessions s ON ${owned('s')}
  LEFT JOIN session_documents d ON ${owned('d')}`;

const packReadySql = ({ project, session, generation, cutoff }: {
  project: string; session: string; generation: string; cutoff?: string;
}) => {
  const predicates = facts(cutoff ?? 'NULL');
  const required = cutoff === undefined ? CONTINUING_FACTS : ['e1', ...CONTINUING_FACTS] as const;
  return `EXISTS(SELECT 1 ${factsFrom(`SELECT ${project} AS project_id,${session} AS session_id`)}
    WHERE d.generation=${generation} AND ${required.map(fact => `(${predicates[fact]})`).join(' AND ')})`;
};

/** The live generation and settlement facts a restored pack must reprove. */
export const restoredPackReadySql = (project: string, session: string, generation: string) =>
  packReadySql({ project, session, generation });

export const sessionPackMoved = refusalCode('session_pack_moved');
export const sessionPackTokenMissing = refusalCode('session_pack_token_missing');

const currentReady = '(SELECT ready FROM observation)';
const oldHold = `p.ineligible_since<=?9 AND ${currentReady}=0`;
const recordEligibility = write<[project: string, pack: string, session: string, generation: number, revision: number,
  since: number | null, cutoff: number | null, at: number, abandonBefore: number], SessionPack>({
  name: 'sessionPacks.recordEligibility',
  sql: `WITH observation AS MATERIALIZED (SELECT ${packReadySql({
    project: '?1', session: '?3', generation: '?4', cutoff: '?7',
  })} AS ready)
    UPDATE session_packs AS p SET ineligible_since=CASE WHEN ${currentReady} THEN NULL ELSE COALESCE(p.ineligible_since,?8) END,
      updated_at=?8,stale=CASE WHEN ${oldHold} THEN 1 ELSE 0 END,
      stale_reason=CASE WHEN ${oldHold} THEN 'abandoned' ELSE NULL END
    WHERE (p.project_id,p.pack_id,p.session_id,p.generation,p.transition_revision)=(?1,?2,?3,?4,?5)
      AND p.state='producing' AND p.stale=0 AND p.ineligible_since IS ?6 AND p.updated_at<=?8
      AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(?1,?3)) RETURNING *`,
});

/** Starts or clears the durable wait, or abandons an expired wait, against fresh material and the observed policy. */
export async function recordPackEligibility(db: RelationalStore, pack: SessionPack, now: number): Promise<SessionPack | null> {
  const { fact, guard } = await observeTranscriptRetention(db);
  const cutoff = fact.state === 'days' ? packCutoff(now, fact.days) : null;
  try {
    const [, result] = await commit(db, guard.assertion, recordEligibility.bind(pack.project_id, pack.pack_id, pack.session_id, pack.generation,
      pack.transition_revision, pack.ineligible_since, cutoff, now, now - SESSION_PACK_ABANDON_MS));
    return result.results[0] ?? null;
  } catch (error) {
    if (refused(error, SETTINGS_REVISION_CONFLICT)) return null;
    throw error;
  }
}

const candidatesAfter = read<[received: number, project: string, session: string, cutoff: number], PackCandidate>({
  name: 'sessionPacks.candidatesAfter',
  sql: `SELECT last_received_at,project_id,session_id FROM sessions INDEXED BY idx_sessions_pack_due
    WHERE (last_received_at,project_id,session_id)>(?1,?2,?3) AND last_received_at<=?4
    ORDER BY last_received_at,project_id,session_id LIMIT ${SESSION_PACK_CANDIDATES + 1}`,
});
const eligibility = read<[keys: string, cutoff: number | null, now: number], Eligibility>({
  name: 'sessionPacks.eligibility',
  sql: `SELECT k.project_id,k.session_id,s.last_received_at,d.generation,s.created_by_token_id AS token_id,
    ${Object.entries(facts('?2', '?3')).map(([name, predicate]) => `(${predicate}) AS ${name}`).join(',')}
    ${factsFrom(jsonKeys(SESSION_KEY))}`,
});
const ineligible = refusalCode('session_pack_ineligible');
const claimEligible = assertion<[project: string, session: string, cutoff: number, received: number | null, generation: number | null, now: number]>({
  name: 'sessionPacks.claimEligible', refusal: ineligible,
  when: `EXISTS(SELECT 1 ${factsFrom('SELECT ?1 AS project_id,?2 AS session_id')}
    WHERE s.last_received_at=?4 AND d.generation=?5 AND ${Object.values(facts('?3', '?6')).map(predicate => `(${predicate})`).join(' AND ')})`,
});
const hasToken = assertion<[project: string, session: string]>({
  name: 'sessionPacks.hasToken', refusal: sessionPackTokenMissing,
  when: 'EXISTS(SELECT 1 FROM sessions WHERE project_id=?1 AND session_id=?2 AND created_by_token_id IS NOT NULL)',
});
const claim = write<[project: string, session: string, pack: string, generation: number | null, now: number], Claim>({
  name: 'sessionPacks.claim',
  sql: `INSERT INTO session_packs(project_id,session_id,pack_id,generation,transition_revision,format_version,state,created_at,updated_at)
    VALUES(?1,?2,?3,?4,COALESCE((SELECT revision FROM session_temperature WHERE project_id=?1 AND session_id=?2),0)+1,
      ${SESSION_PACK_FORMAT},'producing',?5,?5) RETURNING pack_id,generation,transition_revision`,
});
const recordTransition = write<[project: string, pack: string]>({
  name: 'sessionPacks.recordTransition',
  sql: `INSERT INTO session_temperature(project_id,session_id,temperature,revision,pack_id,changed_at)
    SELECT project_id,session_id,'hot',transition_revision,pack_id,created_at FROM session_packs WHERE project_id=?1 AND pack_id=?2
    ON CONFLICT(project_id,session_id) DO UPDATE SET revision=excluded.revision,pack_id=excluded.pack_id,changed_at=excluded.changed_at`,
});
const state = read<[], Cursor>({ name: 'sessionPacks.state',
  sql: 'SELECT cursor_received,cursor_project,cursor_session,revision FROM session_pack_state WHERE id=1' });
export const packCursorMoved = refusalCode('session_pack_cursor_moved');
type Window = [...Receipt, ...Receipt];
const receiptInterval = '(s.last_received_at,s.project_id,s.session_id)>(?1,?2,?3) AND (s.last_received_at,s.project_id,s.session_id)<=(?4,?5,?6)';
const cursorUnchanged = assertion<[...Window, revision: number]>({ name: 'sessionPacks.receiptPageStands', refusal: packCursorMoved,
  when: `EXISTS(SELECT 1 FROM session_pack_state c WHERE c.id=1 AND c.revision=?7
    AND (c.cursor_received,c.cursor_project,c.cursor_session)=(?1,?2,?3) AND (?4,?5,?6)>(?1,?2,?3))
    AND (SELECT COUNT(*) FROM (SELECT 1 FROM sessions s INDEXED BY idx_sessions_pack_due WHERE ${receiptInterval}
      LIMIT ${SESSION_PACK_CANDIDATES + 1}))<=${SESSION_PACK_CANDIDATES}` });
const recordPassed = write<[...Window, checkAt: number]>({
  name: 'sessionPacks.recordPassedReceipts',
  sql: enqueuePackRecheckSql(`SELECT s.project_id,s.session_id,MAX(?7,COALESCE(f.retry_after,0)),
    CASE WHEN f.error_code IS NULL THEN 'ineligible' ELSE 'defect' END,f.error_code,
    CASE WHEN f.error_code IS NULL THEN 0 ELSE f.format_version END,${PACK_RECHECK_DELAY_MS}
    FROM sessions s INDEXED BY idx_sessions_pack_due LEFT JOIN ${PACK_FAILURE_TABLE} f
      ON (f.project_id,f.session_id)=(s.project_id,s.session_id) AND f.format_version=${SESSION_PACK_FORMAT}
    WHERE ${receiptInterval}
      AND NOT EXISTS(SELECT 1 FROM session_packs p WHERE (p.project_id,p.session_id)=(s.project_id,s.session_id))
      AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(s.project_id,s.session_id))`),
});
const cursorAdvance = write<[...Receipt, revision: number]>({ name: 'sessionPacks.cursorAdvance',
  sql: `UPDATE session_pack_state SET cursor_received=?1,cursor_project=?2,cursor_session=?3,revision=revision+1
    WHERE id=1 AND revision=?4 AND (cursor_received,cursor_project,cursor_session)<(?1,?2,?3)` });

const receiptPosition = (cursor: Cursor): Receipt => [cursor.cursor_received, cursor.cursor_project, cursor.cursor_session];
const receiptEnd = (through: PackCandidate): Receipt => [through.last_received_at, through.project_id, through.session_id];
const receiptPage = (cursor: Cursor, through: PackCandidate, now: number) => {
  const end = receiptEnd(through);
  const interval: Window = [...receiptPosition(cursor), ...end];
  return {
    guard: [cursorUnchanged.bind(...interval, cursor.revision)],
    finish: [recordPassed.bind(...interval, now + PACK_RECHECK_DELAY_MS), cursorAdvance.bind(...end, cursor.revision)],
  };
};
const oldVerified = read<[], { project_id: string; pack_id: string }>({
  name: 'sessionPacks.oldVerified',
  sql: `SELECT p.project_id,p.pack_id FROM session_packs p INDEXED BY ${PACK_VERIFIED_FORMAT_INDEX}
    WHERE p.state='verified' AND p.stale=0 AND p.format_version<${SESSION_PACK_FORMAT}
      AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(p.project_id,p.session_id))
    ORDER BY p.format_version,p.updated_at,p.project_id,p.pack_id LIMIT ${SESSION_PACK_WORK_PAGE}`,
});
const workPage = read<[], SessionPack>({ name: 'sessionPacks.workPage',
  sql: `SELECT * FROM session_packs INDEXED BY idx_session_packs_work WHERE (${SESSION_PACK_WORK_V1})
    AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(session_packs.project_id,session_packs.session_id))
    ORDER BY stale DESC,updated_at,project_id,pack_id LIMIT ${SESSION_PACK_WORK_PAGE}` });
const totals = read<[], { kind: 'temperature' | 'pack'; state: string; count: number }>({ name: 'sessionPacks.totals',
  sql: `SELECT 'temperature' AS kind,temperature AS state,sessions AS count FROM session_temperature_totals
    UNION ALL SELECT 'pack',state,packs FROM session_pack_totals
    UNION ALL SELECT 'temperature','all',COALESCE(SUM(session_count),0) FROM project_session_counts` });

/** Discovery, resumable work and derived counts for a Deployment-wide pack pass. */
export const sessionPacks = {
  async candidatesAfter(db: RelationalStore, cursor: Cursor, cutoff: number) {
    const candidates = await rows(db, candidatesAfter.bind(...receiptPosition(cursor), cutoff));
    return { page: candidates.slice(0, SESSION_PACK_CANDIDATES), more: candidates.length > SESSION_PACK_CANDIDATES };
  },
  eligibility: (db: RelationalStore, keys: readonly SessionKey[], cutoff: number | null, now = Date.now()) => rows(db,
    eligibility.bind(JSON.stringify(keys.map(key => [key.project_id, key.session_id])), cutoff, now)),
  state: (db: RelationalStore) => first(db, state.bind()),
  async finishReceiptPage(db: RelationalStore, cursor: Cursor, through: PackCandidate, now: number) {
    const page = receiptPage(cursor, through, now);
    await commit(db, ...page.guard, ...page.finish);
  },
  oldVerified: (db: RelationalStore) => rows(db, oldVerified.bind()),
  workPage: (db: RelationalStore) => rows(db, workPage.bind()),
  totals: (db: RelationalStore) => rows(db, totals.bind()),
};

type ClaimResult = { status: 'claimed'; pack: Claim } | { status: 'refused'; code: typeof ineligible | typeof packCursorMoved | typeof sessionPackTokenMissing };

/** Claims one observed session and advances discovery in the same transaction. */
export async function claimSessionPack(db: RelationalStore, input: {
  observed: Observation; now: number;
} & ({ cursor: Cursor; through: PackCandidate; recheck?: undefined }
  | { cursor?: undefined; through?: undefined; recheck: PackRecheck })): Promise<ClaimResult> {
  const { observed, now, cursor, through, recheck } = input;
  const { fact, guard } = await observeTranscriptRetention(db);
  if (fact.state !== 'days') return { status: 'refused', code: ineligible };
  const { project_id: project, session_id: session, last_received_at: received, generation } = observed;
  if (through !== undefined && (through.project_id !== project || through.session_id !== session || through.last_received_at !== received))
    return { status: 'refused', code: ineligible };
  if (recheck !== undefined && (recheck.project_id !== project || recheck.session_id !== session))
    return { status: 'refused', code: ineligible };
  const pack = crypto.randomUUID();
  const page = cursor === undefined
    ? { guard: [packRecheckClaimGuard(recheck, now)], finish: [] }
    : receiptPage(cursor, through, now);
  try {
    const result = await commitNamed(db, {
      eligibility: claimEligible.bind(project, session, packCutoff(now, fact.days), received, generation, now),
      policy: guard.assertion,
      attribution: hasToken.bind(project, session),
      cursor: page.guard,
      pack: claim.bind(project, session, pack, generation, now),
      recheck: claimedPackRecheck(project, session),
      position: page.finish,
      transition: recordTransition.bind(project, pack),
    });
    return { status: 'claimed', pack: result.pack.results[0]! };
  } catch (error) {
    if (refused(error, ineligible) || refused(error, packRecheckMoved) || refused(error, SETTINGS_REVISION_CONFLICT)) return { status: 'refused', code: ineligible };
    if (refused(error, sessionPackTokenMissing)) return { status: 'refused', code: sessionPackTokenMissing };
    if (refused(error, packCursorMoved)) return { status: 'refused', code: packCursorMoved };
    throw error;
  }
}
