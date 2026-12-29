/**
 * The questions a Project keeps to check its search with, the check that asks them, and what each day found.
 *
 * A check is one id on the Project's row. A question is measured by a check once its row carries that id, so a check cut
 * off part-way goes on with the questions that do not, and two passes over the same one write the same thing. Nothing is
 * recorded for a check another has replaced, nor for an answer that was changed while it was looked for.
 */
import { SEARCH_CHECK_NEAR, SEARCH_QUESTION_LIMIT, type SearchAnswerKind } from '@goondocks/myco-shared/search-check';
import type { RelationalStore } from '../../core/adapters.js';
import type { ProjectKey } from '../../read/scope.js';
import { commit, first, read, readSet, rows, write } from '../index.js';

const DAY_MS = 24 * 3_600_000;
export const SEARCH_CHECK_DAY_RETENTION_MS = 90 * DAY_MS;

/** What should answer a question: a note, or a plan with the digest of a section's heading; no digest names the whole plan. */
export interface StoredAnswer { answer_kind: SearchAnswerKind; answer_id: string; answer_section: string | null }
export type StoredOutcome = 'found' | 'missed' | 'gone';
export interface StoredQuestion extends StoredAnswer {
  id: string; question: string; check_id: string | null; checked_at: number | null; outcome: StoredOutcome | null; place: number | null;
}
export interface StoredCheck { project_id: string; due_at: number; asked_at: number | null; check_id: string | null; started_at: number | null; waiting_since: number | null }
export interface CheckDay { day: string; measured_at: number; asked: number; in_first: number; in_three: number; in_twenty: number; gone: number }

const QUESTION = 'id,question,answer_kind,answer_id,answer_section,check_id,checked_at,outcome,place';
const CHECK = 'project_id,due_at,asked_at,check_id,started_at,waiting_since';
const DAY = 'day,measured_at,asked,in_first,in_three,in_twenty,gone';
const NEWEST_DAY = 'SELECT MAX(day) FROM search_check_days WHERE project_id=?1';

const questions = read<[project: string], StoredQuestion>({ name: 'searchCheck.questions',
  sql: `SELECT ${QUESTION} FROM search_questions WHERE project_id=?1 ORDER BY question` });
const check = read<[project: string], StoredCheck>({ name: 'searchCheck.check', sql: `SELECT ${CHECK} FROM search_checks WHERE project_id=?1` });
const newestDay = read<[project: string], CheckDay>({ name: 'searchCheck.newestDay',
  sql: `SELECT ${DAY} FROM search_check_days WHERE project_id=?1 ORDER BY day DESC LIMIT 1` });
/** The newest day at least a week before the newest one, and less than two. */
const weekBefore = read<[project: string], CheckDay>({ name: 'searchCheck.weekBefore',
  sql: `SELECT ${DAY} FROM search_check_days WHERE project_id=?1 AND day<=date((${NEWEST_DAY}),'-7 days') AND day>date((${NEWEST_DAY}),'-14 days') ORDER BY day DESC LIMIT 1` });

export async function readSearchCheck(db: RelationalStore, { projectId }: ProjectKey) {
  const [asked, [state], [newest], [week]] = await readSet(db, questions.bind(projectId), check.bind(projectId), newestDay.bind(projectId), weekBefore.bind(projectId));
  return { questions: asked, check: state ?? null, newest: newest ?? null, week: week ?? null };
}

const saveQuestion = write<[project: string, id: string, question: string, kind: SearchAnswerKind, answer: string, section: string | null, now: number], { id: string }>({
  name: 'searchCheck.saveQuestion',
  sql: `INSERT INTO search_questions(project_id,id,question,answer_kind,answer_id,answer_section,created_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE (SELECT COUNT(*) FROM search_questions WHERE project_id=?1)<${SEARCH_QUESTION_LIMIT}
      OR EXISTS (SELECT 1 FROM search_questions WHERE project_id=?1 AND question=?3)
    ON CONFLICT(project_id,question) DO UPDATE SET answer_kind=excluded.answer_kind,answer_id=excluded.answer_id,answer_section=excluded.answer_section,
      check_id=NULL,checked_at=NULL,outcome=NULL,place=NULL RETURNING id`,
});
/** A check still to come moves to `due`, so questions added together are asked together; one due sooner keeps its time. */
const planCheck = write<[project: string, due: number, now: number]>({ name: 'searchCheck.plan',
  sql: `INSERT INTO search_checks(project_id,due_at) SELECT ?1,?2 WHERE EXISTS (SELECT 1 FROM search_questions WHERE project_id=?1)
    ON CONFLICT(project_id) DO UPDATE SET due_at=CASE WHEN due_at>?3 AND waiting_since IS NULL THEN excluded.due_at ELSE due_at END` });

/** Keeps a question with its answer, or gives one already kept another answer and clears where its last one was found; null where the Project keeps as many as it may. */
export async function saveSearchQuestion(db: RelationalStore, { projectId }: ProjectKey, { id, question, answer, now, due }: { id: string; question: string; answer: StoredAnswer; now: number; due: number }): Promise<string | null> {
  const [saved] = await commit(db, saveQuestion.bind(projectId, id, question, answer.answer_kind, answer.answer_id, answer.answer_section, now), planCheck.bind(projectId, due, now));
  return saved.results[0]?.id ?? null;
}

const removeQuestion = write<[project: string, id: string], { id: string }>({ name: 'searchCheck.removeQuestion',
  sql: 'DELETE FROM search_questions WHERE project_id=?1 AND id=?2 RETURNING id' });
const endWithoutQuestions = write<[project: string]>({ name: 'searchCheck.endWithoutQuestions',
  sql: 'DELETE FROM search_checks WHERE project_id=?1 AND NOT EXISTS (SELECT 1 FROM search_questions WHERE project_id=?1)' });
export async function removeSearchQuestion(db: RelationalStore, { projectId }: ProjectKey, id: string): Promise<boolean> {
  const [removed] = await commit(db, removeQuestion.bind(projectId, id), endWithoutQuestions.bind(projectId));
  return removed.results.length > 0;
}

const askNow = write<[project: string, now: number], { project_id: string }>({ name: 'searchCheck.askNow',
  sql: 'UPDATE search_checks SET asked_at=COALESCE(asked_at,?2),due_at=MIN(due_at,?2) WHERE project_id=?1 RETURNING project_id' });
/** Asks for a check now: `joined` where one was already asked for or under way, null where the Project keeps no question. */
export async function askSearchCheck(db: RelationalStore, { projectId }: ProjectKey, now: number): Promise<{ joined: boolean } | null> {
  const [before, asked] = await commit(db, check.bind(projectId), askNow.bind(projectId, now));
  const [held] = before.results;
  return held === undefined || asked.results.length === 0 ? null : { joined: held.asked_at !== null || held.check_id !== null };
}

const LIVE = 'EXISTS (SELECT 1 FROM projects p WHERE p.project_id=c.project_id AND p.archived_at IS NULL)';
const longestDue = read<[now: number], StoredCheck>({ name: 'searchCheck.longestDue',
  sql: `SELECT ${CHECK} FROM search_checks c WHERE due_at<=?1 AND ${LIVE} ORDER BY due_at,project_id LIMIT 1` });
/** The check that has been due longest at `now`, in a Project that takes work. */
export const dueSearchCheck = (db: RelationalStore, now: number) => first(db, longestDue.bind(now));

const askedAndDue = read<[now: number], { found: number }>({ name: 'searchCheck.askedAndDue',
  sql: `SELECT 1 AS found FROM search_checks c WHERE due_at<=?1 AND waiting_since IS NULL AND (asked_at IS NOT NULL OR check_id IS NOT NULL) AND ${LIVE} LIMIT 1` });
/** Whether a check a person asked for, or one under way, can go on at `now`. One that waits for search by meaning holds nothing awake. */
export const searchCheckAwaited = async (db: RelationalStore, now: number) => await first(db, askedAndDue.bind(now)) !== null;

const start = write<[project: string, id: string, now: number, stale: number], { check_id: string }>({ name: 'searchCheck.start',
  sql: `UPDATE search_checks SET check_id=CASE WHEN check_id IS NULL OR started_at<=?4 THEN ?2 ELSE check_id END,
    started_at=CASE WHEN check_id IS NULL OR started_at<=?4 THEN ?3 ELSE started_at END WHERE project_id=?1 RETURNING check_id` });
/** The id of the Project's check: the one under way, or `id` where there is none or it began before `stale`. */
export const startSearchCheck = async (db: RelationalStore, projectId: string, { id, now, stale }: { id: string; now: number; stale: number }) =>
  (await first(db, start.bind(projectId, id, now, stale)))?.check_id ?? null;

const unasked = read<[project: string, check: string, limit: number], StoredQuestion>({ name: 'searchCheck.unasked',
  sql: `SELECT ${QUESTION} FROM search_questions WHERE project_id=?1 AND check_id IS NOT ?2 ORDER BY id LIMIT ?3` });
export const unaskedQuestions = (db: RelationalStore, projectId: string, checkId: string, limit: number) => rows(db, unasked.bind(projectId, checkId, limit));

type PlaceSlots = [project: string, check: string, id: string, outcome: StoredOutcome, place: number | null, now: number, answer: string, section: string | null];
const recordPlace = write<PlaceSlots>({ name: 'searchCheck.recordPlace',
  sql: `UPDATE search_questions SET check_id=?2,outcome=?4,place=?5,checked_at=?6 WHERE project_id=?1 AND id=?3 AND answer_id=?7 AND answer_section IS ?8
    AND EXISTS (SELECT 1 FROM search_checks WHERE project_id=?1 AND check_id=?2)` });
const endWait = write<[project: string, check: string]>({ name: 'searchCheck.endWait',
  sql: 'UPDATE search_checks SET waiting_since=NULL WHERE project_id=?1 AND check_id=?2 AND waiting_since IS NOT NULL' });
export const recordSearchPlace = (db: RelationalStore, projectId: string, checkId: string, { id, answer_id, answer_section }: StoredQuestion, found: { outcome: StoredOutcome; place: number | null }, now: number) =>
  commit(db, recordPlace.bind(projectId, checkId, id, found.outcome, found.place, now, answer_id, answer_section), endWait.bind(projectId, checkId));

const wait = write<[project: string, until: number, since: number | null]>({ name: 'searchCheck.wait',
  sql: 'UPDATE search_checks SET due_at=?2,waiting_since=CASE WHEN ?3 IS NULL THEN waiting_since ELSE COALESCE(waiting_since,?3) END WHERE project_id=?1' });
/** Puts the Project's check off until `until`, keeping what it has measured; `since` marks it as waiting for search by meaning. */
export const putOffSearchCheck = (db: RelationalStore, projectId: string, until: number, since: number | null) => commit(db, wait.bind(projectId, until, since));

const ALL_ASKED = `EXISTS (SELECT 1 FROM search_checks WHERE project_id=?1 AND check_id=?2)
  AND NOT EXISTS (SELECT 1 FROM search_questions WHERE project_id=?1 AND check_id IS NOT ?2)`;
const saveDay = write<[project: string, check: string, day: string, now: number]>({ name: 'searchCheck.saveDay',
  sql: `INSERT INTO search_check_days(project_id,day,measured_at,asked,in_first,in_three,in_twenty,gone)
    SELECT ?1,?3,?4,COUNT(*) FILTER (WHERE outcome<>'gone'),COUNT(*) FILTER (WHERE place=1),COUNT(*) FILTER (WHERE place<=${SEARCH_CHECK_NEAR}),COUNT(place),COUNT(*) FILTER (WHERE outcome='gone')
    FROM search_questions WHERE project_id=?1 HAVING COUNT(*)>0 AND ${ALL_ASKED}
    ON CONFLICT(project_id,day) DO UPDATE SET measured_at=excluded.measured_at,asked=excluded.asked,in_first=excluded.in_first,in_three=excluded.in_three,
      in_twenty=excluded.in_twenty,gone=excluded.gone` });
const finish = write<[project: string, check: string, next: number], { project_id: string }>({ name: 'searchCheck.finish',
  sql: `UPDATE search_checks SET check_id=NULL,started_at=NULL,asked_at=NULL,waiting_since=NULL,due_at=?3 WHERE project_id=?1 AND ${ALL_ASKED} RETURNING project_id` });
/** Keeps the day's totals and sets the next check, once every question carries this one; false while one does not. */
export async function finishSearchCheck(db: RelationalStore, projectId: string, checkId: string, { day, now, next }: { day: string; now: number; next: number }): Promise<boolean> {
  const [, finished] = await commit(db, saveDay.bind(projectId, checkId, day, now), finish.bind(projectId, checkId, next));
  return finished.results.length > 0;
}

const prune = write<[before: string, limit: number], { gone: number }>({ name: 'searchCheck.pruneDays',
  sql: 'DELETE FROM search_check_days WHERE (project_id,day) IN (SELECT project_id,day FROM search_check_days WHERE day<?1 ORDER BY day LIMIT ?2) RETURNING 1 AS gone' });
/** Up to `limit` days past their retention at `now`, oldest first. */
export const pruneSearchCheckDays = (now: number, limit: number) => prune.bind(new Date(now - SEARCH_CHECK_DAY_RETENTION_MS).toISOString().slice(0, 10), limit);
