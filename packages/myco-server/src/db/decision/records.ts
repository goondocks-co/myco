/**
 * What Myco decided with a decision model, one row a decision, and what a person said of it. A row names the records it
 * compared, and a prompt it chose notes for, by their own ids and holds none of their text, so an erased or deleted record
 * leaves only its id. A search's question is held, masked. A decision nobody answered goes after `DECISION_RECORD_RETENTION_MS`; an answered one stays
 * as a test for the next model until a person removes the answer.
 */
import type { SavedDecision } from '@goondocks/myco-shared/decision-contract';
import type { DecisionProvider, DecisionUse, DecisionVerdict } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import type { ProjectKey } from '../../read/scope.js';
import { read, readSet, rows, write } from '../index.js';
import { liveGenerationSql } from '../documents/live-generation.js';
import { notTombstonedSql } from '../session-read-model.js';
import { sporeOpeningSql } from '../search/spore-opening.js';

export const DECISION_RECORD_RETENTION_MS = 14 * 24 * 3_600_000;

/** One compared record: what it is, its place before the decision (from 0), and the model's probability. */
export interface DecisionItemRecord { kind: 'session' | 'plan' | 'spore' | 'card' | 'chunk'; id: string; /** A search result's search document. */ doc?: number; was: number; likely: number; /** A prompt's note: whether the prompt was given it. */ attached?: boolean }
/** `items` stand in the order decided. `question` is a search's; `subject` is the saved spore's id, or a prompt's session and id. `acted` where it changed what came first, found a spore already there or gave a prompt a note. */
export interface DecisionRecord { id: string; use: DecisionUse; provider: DecisionProvider; model: string; question: string | null; subject: string | null; items: readonly DecisionItemRecord[]; acted: boolean }

const add = write<[project: string, id: string, at: number, use: DecisionUse, provider: DecisionProvider, model: string, question: string | null, subject: string | null, items: string, acted: number]>({
  name: 'decision.addRecord',
  sql: `INSERT INTO decision_records(project_id,id,decided_at,decision_use,provider,model,question,subject,items,acted)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 WHERE EXISTS (SELECT 1 FROM projects WHERE project_id=?1 AND removed_at IS NULL)`,
});
/** A decision that is over only once its Project was removed is not kept. */
export const addDecisionRecord = ({ projectId }: ProjectKey, { id, use, provider, model, question, subject, items, acted }: DecisionRecord, now: number) =>
  add.bind(projectId, id, now, use, provider, model, question, subject, JSON.stringify(items), acted ? 1 : 0);

interface DecisionRow {
  project_id: string; id: string; decided_at: number; use: DecisionUse; provider: DecisionProvider; model: string; question: string | null; subject: string | null;
  items: string; acted: number; verdict: DecisionVerdict | null; pick: number | null;
}
const COLUMNS = 'project_id,id,decided_at,decision_use AS use,provider,model,question,subject,items,acted,verdict,pick';
const newest = read<[use: string | null, before: number, beforeId: string, limit: number], DecisionRow>({
  name: 'decision.records',
  sql: `SELECT ${COLUMNS} FROM decision_records WHERE (?1 IS NULL OR decision_use=?1) AND (decided_at,id)<(?2,?3) ORDER BY decided_at DESC,id DESC LIMIT ?4`,
});
const newestRecords = (db: RelationalStore, { use, before, limit }: { use: DecisionUse | null; before: { at: number; id: string } | null; limit: number }) =>
  rows(db, newest.bind(use, before?.at ?? Number.MAX_SAFE_INTEGER, before?.id ?? '', limit));

/** Records what a person says of one decision, or takes it back; `pick` is the place in `items` that should have come first, -1 for none of them. */
export const answerDecision = write<[id: string, verdict: DecisionVerdict | null, pick: number | null, member: string | null, now: number | null], { id: string }>({
  name: 'decision.answerRecord',
  sql: `UPDATE decision_records SET verdict=?2,pick=?3,answered_by=?4,answered_at=?5 WHERE id=?1 AND (?3 IS NULL OR ?3<json_array_length(items)) RETURNING id`,
});

const tests = read<[before: number, beforeId: string, limit: number], DecisionRow>({
  name: 'decision.tests',
  sql: `SELECT ${COLUMNS} FROM decision_records WHERE verdict IS NOT NULL AND (decision_use='same_lesson' OR decision_use='search_order' AND (verdict='right' OR pick>=0)) AND (decided_at,id)<(?1,?2) ORDER BY decided_at DESC,id DESC LIMIT ?3`,
});
/** The decisions whose right answer a person gave, newest first. A search where none of the results was right is no test: whichever a model puts first is wrong. Nor is a prompt's notes, which only one model is asked about. */
export const decisionTests = async (db: RelationalStore, before: { at: number; id: string } | null, limit: number) =>
  (await rows(db, tests.bind(before?.at ?? Number.MAX_SAFE_INTEGER, before?.id ?? '', limit))).map((row) => ({ ...row, items: JSON.parse(row.items) as DecisionItemRecord[] }));

const expired = write<[before: number, limit: number], { gone: number }>({
  name: 'decision.pruneRecords',
  sql: `DELETE FROM decision_records WHERE id IN (SELECT id FROM decision_records WHERE verdict IS NULL AND decided_at<?1 ORDER BY decided_at LIMIT ?2) RETURNING 1 AS gone`,
});
/** Up to `limit` unanswered decisions older than their retention at `now`, oldest first. */
export const pruneDecisionRecords = (now: number, limit: number) => expired.bind(now - DECISION_RECORD_RETENTION_MS, limit);

const titles = read<[wanted: string], { kind: string; project_id: string; id: string; doc: number | null; title: string | null }>({
  name: 'decision.titles',
  sql: `WITH wanted(kind,project_id,id,doc) AS (SELECT DISTINCT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?1))
    SELECT w.kind,w.project_id,w.id,w.doc,COALESCE(s.agent_line,${sporeOpeningSql('s.content')}) AS title FROM wanted w CROSS JOIN spores s ON s.project_id=w.project_id AND s.id=w.id WHERE w.kind='spore'
    UNION ALL SELECT w.kind,w.project_id,w.id,w.doc,p.title||COALESCE(' / '||NULLIF(d.section_heading,''),'') FROM wanted w CROSS JOIN plans p ON p.project_id=w.project_id AND p.plan_key=w.id
      LEFT JOIN search_documents d ON d.doc_id=w.doc AND d.project_id=w.project_id AND d.section_plan=w.id WHERE w.kind IN ('plan','chunk') AND ${notTombstonedSql('p')}
    UNION ALL SELECT w.kind,w.project_id,w.id,w.doc,c.headline FROM wanted w CROSS JOIN search_documents d ON d.doc_id=w.doc AND d.project_id=w.project_id AND d.kind='card'
      CROSS JOIN turn_cards c ON c.project_id=d.project_id AND c.session_id=d.session_id AND c.turn_key=w.id WHERE w.kind='card' AND ${notTombstonedSql('c')}
    UNION ALL SELECT w.kind,w.project_id,w.id,w.doc,s.title FROM wanted w CROSS JOIN sessions s ON s.project_id=w.project_id AND s.session_id=w.id WHERE w.kind='session' AND ${notTombstonedSql('s')}`,
});
/** The prompts notes were chosen for, by what is held of them now; a deleted session's hold nothing. */
const prompts = read<[wanted: string], { id: string; preview: string | null }>({
  name: 'decision.prompts',
  sql: `WITH wanted(id,project_id,session_id,prompt_id) AS (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?1))
    SELECT w.id,p.preview FROM wanted w CROSS JOIN session_prompts p ON p.project_id=w.project_id AND p.session_id=w.session_id
      AND p.generation=${liveGenerationSql('w.project_id', 'w.session_id')} AND p.prompt_id=w.prompt_id WHERE ${notTombstonedSql('p')}`,
});
/** How much of a title a list shows. */
const TITLE_CHARS = 200;

/** One page of decisions, newest first, each compared record titled as it reads now; one that is gone, or that has no title, has none. */
export async function listDecisions(db: RelationalStore, ask: Parameters<typeof newestRecords>[1]): Promise<SavedDecision[]> {
  const page = (await newestRecords(db, ask)).map((row) => ({ ...row, items: JSON.parse(row.items) as DecisionItemRecord[],
    prompt: row.use === 'prompt_notes' ? JSON.parse(row.subject!) as [session: string, prompt: string | null] : null }));
  const wanted = page.flatMap((row) => [...(row.subject === null || row.prompt !== null ? [] : [['spore', row.project_id, row.subject, null]]), ...row.items.map((item) => [item.kind, row.project_id, item.id, item.doc ?? null])]);
  const [titled, asked] = await readSet(db, titles.bind(JSON.stringify(wanted)), prompts.bind(JSON.stringify(page.flatMap((row) => row.prompt === null ? [] : [[row.id, row.project_id, ...row.prompt]]))));
  const live = new Map(asked.map((row) => [row.id, row.preview]));
  const found = new Map(titled.map((row) => [JSON.stringify([row.kind, row.project_id, row.id, row.doc]), row.title]));
  const titleOf = (kind: string, project: string, id: string, doc: number | null = null): string | null => found.get(JSON.stringify([kind, project, id, doc]))?.split('\n', 1)[0]!.slice(0, TITLE_CHARS) || null;
  return page.map((row) => ({
    id: row.id, projectId: row.project_id, at: row.decided_at, use: row.use, provider: row.provider, model: row.model, acted: row.acted === 1, verdict: row.verdict, pick: row.pick,
    about: row.prompt !== null ? { spore: null, ...(live.has(row.id) ? { turn: { session: row.prompt[0], prompt: row.prompt[1]! } } : {}), text: live.get(row.id)?.slice(0, TITLE_CHARS) ?? null }
      : row.subject === null ? { spore: null, text: row.question } : { spore: row.subject, text: titleOf('spore', row.project_id, row.subject) },
    items: row.items.map(({ kind, id, doc, was, likely, attached }) => ({ kind, id, was, likely, ...(attached === undefined ? {} : { attached }), title: titleOf(kind, row.project_id, id, doc) })),
  }));
}

const counts = read<[since: number], { use: DecisionUse; made: number; acted: number }>({
  name: 'decision.recentCounts',
  sql: 'SELECT decision_use AS use,COUNT(*) AS made,SUM(acted) AS acted FROM decision_records WHERE decided_at>=?1 GROUP BY decision_use ORDER BY decision_use',
});
export const decisionCounts = (db: RelationalStore, since: number) => rows(db, counts.bind(since));

const agreement = read<[], { provider: DecisionProvider; model: string; right: number; answered: number }>({
  name: 'decision.agreement',
  sql: `SELECT provider,model,SUM(verdict='right') AS right,COUNT(*) AS answered FROM decision_records WHERE verdict IS NOT NULL GROUP BY provider,model ORDER BY provider,model`,
});
/** How often each model's own decisions were called right, over every answered one. */
export const decisionAgreement = (db: RelationalStore) => rows(db, agreement.bind());
