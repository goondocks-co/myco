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
import { commit, first, pickedRows, read, readSet, rows, write } from '../index.js';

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
/** A Project takes work until it is archived; an archived one has no check to show, ask for or run. */
const LIVE = 'EXISTS (SELECT 1 FROM projects p WHERE p.project_id=c.project_id AND p.archived_at IS NULL)';
const check = read<[project: string], StoredCheck>({ name: 'searchCheck.check', sql: `SELECT ${CHECK} FROM search_checks c WHERE project_id=?1 AND ${LIVE}` });
const newestDay = read<[project: string], CheckDay>({ name: 'searchCheck.newestDay',
  sql: `SELECT ${DAY} FROM search_check_days WHERE project_id=?1 ORDER BY day DESC LIMIT 1` });
/** The newest day that asked anything, at least a week before the newest one and less than two. */
const weekBefore = read<[project: string], CheckDay>({ name: 'searchCheck.weekBefore',
  sql: `SELECT ${DAY} FROM search_check_days WHERE project_id=?1 AND day<=date((${NEWEST_DAY}),'-7 days') AND day>date((${NEWEST_DAY}),'-14 days') AND asked>0 ORDER BY day DESC LIMIT 1` });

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
  sql: `UPDATE search_checks AS c SET asked_at=COALESCE(asked_at,?2),due_at=MIN(due_at,?2) WHERE project_id=?1 AND ${LIVE} RETURNING project_id` });
/** Asks for a check now: `joined` where one was already asked for or under way, null where the Project keeps no question or is archived. */
export async function askSearchCheck(db: RelationalStore, { projectId }: ProjectKey, now: number): Promise<{ joined: boolean } | null> {
  const [before, asked] = await commit(db, check.bind(projectId), askNow.bind(projectId, now));
  const [held] = before.results;
  return held === undefined || asked.results.length === 0 ? null : { joined: held.asked_at !== null || held.check_id !== null };
}

const nextDue = read<[now: number], StoredCheck>({ name: 'searchCheck.nextDue',
  sql: `SELECT ${CHECK} FROM search_checks c WHERE due_at<=?1 AND ${LIVE} ORDER BY asked_at IS NULL,due_at,project_id LIMIT 1` });
/** The check to go on with at `now`, in a Project that takes work: one a person asked for first, then the one due longest. */
export const dueSearchCheck = (db: RelationalStore, now: number) => first(db, nextDue.bind(now));

const askedAndDue = read<[now: number], { found: number }>({ name: 'searchCheck.askedAndDue',
  sql: `SELECT 1 AS found FROM search_checks c WHERE due_at<=?1 AND waiting_since IS NULL AND (asked_at IS NOT NULL OR check_id IS NOT NULL) AND ${LIVE} LIMIT 1` });
/** Whether a check a person asked for, or one under way, can go on at `now`. One that waits for search by meaning holds nothing awake. */
export const searchCheckAwaited = async (db: RelationalStore, now: number) => await first(db, askedAndDue.bind(now)) !== null;

const claim = write<[project: string, id: string, now: number, day: number, until: number], { check_id: string }>({ name: 'searchCheck.claim',
  sql: `UPDATE search_checks SET due_at=?5,check_id=CASE WHEN check_id IS NULL OR started_at<?4 THEN ?2 ELSE check_id END,
    started_at=CASE WHEN check_id IS NULL OR started_at<?4 THEN ?3 ELSE started_at END WHERE project_id=?1 AND due_at<=?3 RETURNING check_id` });
/**
 * Takes the Project's next step: the id of the check under way, or `id` where there is none or it began before `day`.
 * The check is due again only at `until`, so a step that fails, however it fails, has already given way. Null where another took it.
 */
export const claimSearchCheck = async (db: RelationalStore, projectId: string, { id, now, day, until }: { id: string; now: number; day: number; until: number }) =>
  (await first(db, claim.bind(projectId, id, now, day, until)))?.check_id ?? null;

const goOn = write<[project: string, check: string, now: number]>({ name: 'searchCheck.goOn', sql: 'UPDATE search_checks SET due_at=?3 WHERE project_id=?1 AND check_id=?2' });
/** Makes the check due at once, after a step that left questions to ask. */
export const continueSearchCheck = (db: RelationalStore, projectId: string, checkId: string, now: number) => commit(db, goOn.bind(projectId, checkId, now));

const unasked = read<[project: string, check: string, limit: number], StoredQuestion>({ name: 'searchCheck.unasked',
  sql: `SELECT ${QUESTION} FROM search_questions WHERE project_id=?1 AND check_id IS NOT ?2 ORDER BY id LIMIT ?3` });
export const unaskedQuestions = (db: RelationalStore, projectId: string, checkId: string, limit: number) => rows(db, unasked.bind(projectId, checkId, limit));

type PlaceSlots = [project: string, check: string, id: string, outcome: StoredOutcome | null, place: number | null, now: number, kind: SearchAnswerKind, answer: string, section: string | null];
const recordPlace = write<PlaceSlots>({ name: 'searchCheck.recordPlace',
  sql: `UPDATE search_questions SET check_id=?2,outcome=?4,place=?5,checked_at=?6 WHERE project_id=?1 AND id=?3 AND answer_kind=?7 AND answer_id=?8 AND answer_section IS ?9
    AND EXISTS (SELECT 1 FROM search_checks WHERE project_id=?1 AND check_id=?2)` });
const endWait = write<[project: string, check: string]>({ name: 'searchCheck.endWait',
  sql: 'UPDATE search_checks SET waiting_since=NULL WHERE project_id=?1 AND check_id=?2 AND waiting_since IS NOT NULL' });
/** Keeps where a question's answer came; no outcome is a question this check could not ask, which counts in no total. */
export const recordSearchPlace = (db: RelationalStore, projectId: string, checkId: string, { id, answer_kind, answer_id, answer_section }: StoredQuestion, found: { outcome: StoredOutcome | null; place: number | null }, now: number) =>
  commit(db, recordPlace.bind(projectId, checkId, id, found.outcome, found.place, now, answer_kind, answer_id, answer_section), endWait.bind(projectId, checkId));

const wait = write<[project: string, check: string, now: number]>({ name: 'searchCheck.wait',
  sql: 'UPDATE search_checks SET waiting_since=COALESCE(waiting_since,?3) WHERE project_id=?1 AND check_id=?2' });
/** Marks the check as waiting for search by meaning, keeping what it has measured. */
export const waitSearchCheck = (db: RelationalStore, projectId: string, checkId: string, now: number) => commit(db, wait.bind(projectId, checkId, now));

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
  sql: `DELETE FROM search_check_days WHERE ${pickedRows('search_check_days', ['project_id', 'day'],
    'SELECT project_id,day FROM search_check_days WHERE day<?1 ORDER BY day LIMIT ?2')} RETURNING 1 AS gone` });
/** Up to `limit` days past their retention at `now`, oldest first. */
export const pruneSearchCheckDays = (now: number, limit: number) => prune.bind(new Date(now - SEARCH_CHECK_DAY_RETENTION_MS).toISOString().slice(0, 10), limit);
