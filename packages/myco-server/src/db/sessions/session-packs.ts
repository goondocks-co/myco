import { PARSER_VERSION, SESSION_PACK_FORMAT } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import { observeTranscriptRetention } from '../../ingest/retention.js';
import { jsonKeys } from '../ddl.js';
import { assertion, commit, commitNamed, first, read, refusalCode, refused, rows, write } from '../index.js';
import { SETTINGS_REVISION_CONFLICT } from '../meta/settings-observation.js';
import { sessionMaterialReadySql } from './material.js';
import { SESSION_PACK_WORK_V1 } from './session-pack-schema.js';

const DAY_MS = 86_400_000;
const SESSION_PACK_CANDIDATES = 32;
export const SESSION_PACK_WORK_PAGE = 4;

/** The pack rows a session owns, in deletion order, with their primary keys. */
export const SESSION_PACK_DELETION_KEYS = [
  ['session_pack_parts', ['project_id', 'pack_id', 'part_no']],
  ['session_packs', ['project_id', 'pack_id']],
  ['session_temperature', ['project_id', 'session_id']],
] as const;
export const SESSION_OWNED_PACK_TABLES = SESSION_PACK_DELETION_KEYS.map(([table]) => table);

interface SessionKey { project_id: string; session_id: string }
export interface PackCandidate extends SessionKey { last_received_at: number }
interface Cursor { cursor_received: number; cursor_project: string; cursor_session: string; rest_until: number; revision: number }
interface Observation extends SessionKey { last_received_at: number | null; generation: number | null }
interface Claim { pack_id: string; generation: number; transition_revision: number }
export interface SessionPack extends Claim, SessionKey {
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
  produced_at: number | null;
  verified_at: number | null;
}

type Position = Omit<Cursor, 'revision'>;
const SESSION_KEY = ['project_id', 'session_id'] as const;
const IDENTITY = '(k.project_id,k.session_id)';
const owned = (alias: string) => `(${alias}.project_id,${alias}.session_id)=${IDENTITY}`;

/** The facts reported for discovery and rechecked by the claim. Missing session or document rows fail their facts. */
const facts = (cutoff: string) => ({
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
    AND NOT EXISTS(SELECT 1 FROM session_temperature t WHERE ${owned('t')} AND t.temperature<>'hot')`,
});
type Fact = keyof ReturnType<typeof facts>;
type Eligibility = Observation & Record<Fact, 0 | 1> & { token_id: string | null; old_pack_id: string | null };
const DISCOVERY_FACTS = Object.keys(facts('?2')) as Fact[];
const CONTINUING_FACTS = DISCOVERY_FACTS.filter(fact => fact !== 'e1' && fact !== 'e11');

export const packEligible = (row: Eligibility): boolean => DISCOVERY_FACTS.every(fact => row[fact] === 1);
export const packMaterialReady = (row: Eligibility): boolean => CONTINUING_FACTS.every(fact => row[fact] === 1);
export const packCutoff = (now: number, days: number) => now - days * DAY_MS;
const factsFrom = (keys: string) => `FROM (${keys}) k LEFT JOIN sessions s ON ${owned('s')}
  LEFT JOIN session_documents d ON ${owned('d')}`;

/** The live generation and settlement facts a restored pack must reprove. */
export const restoredPackReadySql = (project: string, session: string, generation: string) =>
  `EXISTS(SELECT 1 ${factsFrom(`SELECT ${project} AS project_id,${session} AS session_id`)}
    WHERE d.generation=${generation} AND ${CONTINUING_FACTS.map(fact => `(${facts('NULL')[fact]})`).join(' AND ')})`;

const candidatesAfter = read<[received: number, project: string, session: string, cutoff: number], PackCandidate>({
  name: 'sessionPacks.candidatesAfter',
  sql: `SELECT last_received_at,project_id,session_id FROM sessions INDEXED BY idx_sessions_pack_due
    WHERE (last_received_at,project_id,session_id)>(?1,?2,?3) AND last_received_at<=?4
    ORDER BY last_received_at,project_id,session_id LIMIT ${SESSION_PACK_CANDIDATES}`,
});
const eligibility = read<[keys: string, cutoff: number | null], Eligibility>({
  name: 'sessionPacks.eligibility',
  sql: `SELECT k.project_id,k.session_id,s.last_received_at,d.generation,s.created_by_token_id AS token_id,
    (SELECT p.pack_id FROM session_packs p WHERE ${owned('p')} AND p.state='verified'
      AND p.stale=0 AND p.format_version<${SESSION_PACK_FORMAT}) AS old_pack_id,
    ${Object.entries(facts('?2')).map(([name, predicate]) => `(${predicate}) AS ${name}`).join(',')}
    ${factsFrom(jsonKeys(SESSION_KEY))}`,
});
const ineligible = refusalCode('session_pack_ineligible');
const claimEligible = assertion<[project: string, session: string, cutoff: number, received: number | null, generation: number | null]>({
  name: 'sessionPacks.claimEligible', refusal: ineligible,
  when: `EXISTS(SELECT 1 ${factsFrom('SELECT ?1 AS project_id,?2 AS session_id')}
    WHERE s.last_received_at=?4 AND d.generation=?5 AND ${Object.values(facts('?3')).map(predicate => `(${predicate})`).join(' AND ')})`,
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
  sql: 'SELECT cursor_received,cursor_project,cursor_session,rest_until,revision FROM session_pack_state WHERE id=1' });
export const packCursorMoved = refusalCode('session_pack_cursor_moved');
const cursorUnchanged = assertion<[revision: number]>({ name: 'sessionPacks.cursorUnchanged', refusal: packCursorMoved,
  when: 'EXISTS(SELECT 1 FROM session_pack_state WHERE id=1 AND revision=?1)' });
const cursorAdvance = write<[received: number, project: string, session: string, restUntil: number, revision: number], { revision: number }>({
  name: 'sessionPacks.cursorAdvance',
  sql: `UPDATE session_pack_state SET cursor_received=?1,cursor_project=?2,cursor_session=?3,rest_until=?4,revision=revision+1
    WHERE id=1 AND revision=?5 RETURNING revision`,
});
const workPage = read<[], SessionPack>({ name: 'sessionPacks.workPage',
  sql: `SELECT * FROM session_packs INDEXED BY idx_session_packs_work WHERE (${SESSION_PACK_WORK_V1})
    AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(session_packs.project_id,session_packs.session_id))
    ORDER BY stale DESC,updated_at,project_id,pack_id LIMIT ${SESSION_PACK_WORK_PAGE}` });
const totals = read<[], { kind: 'temperature' | 'pack'; state: string; count: number }>({ name: 'sessionPacks.totals',
  sql: `SELECT 'temperature' AS kind,temperature AS state,sessions AS count FROM session_temperature_totals
    UNION ALL SELECT 'pack',state,packs FROM session_pack_totals
    UNION ALL SELECT 'temperature','all',COALESCE(SUM(session_count),0) FROM project_session_counts` });

const advance = (revision: number, next: Position) => cursorAdvance.bind(next.cursor_received, next.cursor_project,
  next.cursor_session, next.rest_until, revision);

/** Discovery, resumable work and derived counts for a Deployment-wide pack pass. */
export const sessionPacks = {
  candidatesAfter: (db: RelationalStore, cursor: Position, cutoff: number) => rows(db,
    candidatesAfter.bind(cursor.cursor_received, cursor.cursor_project, cursor.cursor_session, cutoff)),
  eligibility: (db: RelationalStore, keys: readonly SessionKey[], cutoff: number | null) => rows(db,
    eligibility.bind(JSON.stringify(keys.map(key => [key.project_id, key.session_id])), cutoff)),
  state: (db: RelationalStore) => first(db, state.bind()),
  async cursorAdvance(db: RelationalStore, revision: number, next: Position) {
    const [, result] = await commit(db, cursorUnchanged.bind(revision), advance(revision, next));
    return result.results[0]!;
  },
  workPage: (db: RelationalStore) => rows(db, workPage.bind()),
  totals: (db: RelationalStore) => rows(db, totals.bind()),
};

type ClaimResult = { status: 'claimed'; pack: Claim } | { status: 'refused'; code: typeof ineligible | typeof packCursorMoved };

/** Claims one observed session and advances discovery in the same transaction. */
export async function claimSessionPack(db: RelationalStore, input: {
  observed: Observation; now: number; cursor: Cursor; through: PackCandidate;
}): Promise<ClaimResult> {
  const { observed, now, cursor, through } = input;
  const { fact, guard } = await observeTranscriptRetention(db);
  if (fact.state !== 'days') return { status: 'refused', code: ineligible };
  const { project_id: project, session_id: session, last_received_at: received, generation } = observed;
  const pack = crypto.randomUUID();
  try {
    const result = await commitNamed(db, {
      eligibility: claimEligible.bind(project, session, packCutoff(now, fact.days), received, generation),
      policy: guard.assertion,
      cursor: cursorUnchanged.bind(cursor.revision),
      pack: claim.bind(project, session, pack, generation, now),
      position: advance(cursor.revision, { cursor_received: through.last_received_at, cursor_project: through.project_id,
        cursor_session: through.session_id, rest_until: cursor.rest_until }),
      transition: recordTransition.bind(project, pack),
    });
    return { status: 'claimed', pack: result.pack.results[0]! };
  } catch (error) {
    if (refused(error, ineligible) || refused(error, SETTINGS_REVISION_CONFLICT)) return { status: 'refused', code: ineligible };
    if (refused(error, packCursorMoved)) return { status: 'refused', code: packCursorMoved };
    throw error;
  }
}
