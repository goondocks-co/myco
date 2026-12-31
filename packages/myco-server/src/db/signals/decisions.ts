/** What people decided of the signals that needed them, and which of it still holds. */
import type { SignalChoice, SignalKind } from '@goondocks/myco-shared/signals';
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, first, read, refusalCode, refused, rows, write, type Bound } from '../index.js';

export interface DecisionRow {
  id: string; projectId: string | null; kind: SignalKind; key: string;
  /** The facts that name the signal and those its declaration keeps, as they were when it was decided. */
  facts: Record<string, unknown>;
  choice: SignalChoice;
  /**
   * What the decision did: the repair a yes started, by which its owner says how it went, or the revision a switch was left
   * at. `STARTING` until that is known, and null where there is nothing to look up.
   */
  ref: string | null;
  at: number; by: string; undoneAt: number | null;
}
/** The reference of a decision whose repair has not answered yet. */
export const STARTING = 'starting';
type Stored = Omit<DecisionRow, 'facts'> & { facts: string };

const COLUMNS = `d.id,d.project_id AS projectId,d.kind,d.signal_key AS key,d.facts,d.choice,d.ref,d.decided_at AS at,d.decided_by AS by,d.undone_at AS undoneAt`;
const decoded = ({ facts, ...row }: Stored): DecisionRow => ({ ...row, facts: JSON.parse(facts) as Record<string, unknown> });

const standing = read<[signals: string], Stored>({ name: 'signalDecisions.standing', sql: `SELECT ${COLUMNS} FROM json_each(?1) j
  JOIN signal_decisions d ON d.id=(SELECT id FROM signal_decisions WHERE kind=json_extract(j.value,'$[0]') AND signal_key=json_extract(j.value,'$[1]')
    ORDER BY decided_at DESC,id DESC LIMIT 1)` });
/** The newest decision of each of these signals. One taken back leaves its signal without any: an earlier one does not come back. */
export const latestDecisions = async (db: RelationalStore, signals: ReadonlyArray<{ kind: SignalKind; key: string }>): Promise<DecisionRow[]> =>
  signals.length === 0 ? [] : (await rows(db, standing.bind(JSON.stringify(signals.map(({ kind, key }) => [kind, key]))))).map(decoded);

const newest = read<[own: string, person: string | null, project: string | null, limit: number, machine: string | null], Stored & { byLabel: string | null; last: number }>({ name: 'signalDecisions.newest', sql: `SELECT ${COLUMNS},m.label AS byLabel,
    d.undone_at IS NULL AND NOT EXISTS (SELECT 1 FROM signal_decisions n WHERE n.kind=d.kind AND n.signal_key=d.signal_key AND (n.decided_at,n.id)>(d.decided_at,d.id)) AS last
  FROM signal_decisions d LEFT JOIN members m ON m.id=d.decided_by
  WHERE IIF(?2 IS NULL,d.kind NOT IN (SELECT value FROM json_each(?1)),d.decided_by=?2 AND json_extract(d.facts,'$.machineId')=?5 AND d.kind IN (SELECT value FROM json_each(?1))) AND (?3 IS NULL OR d.project_id=?3)
  ORDER BY d.decided_at DESC,d.id DESC LIMIT ?4` });
/**
 * The newest decisions, each with who made it and whether it is the one its signal still follows: those the member of
 * `machine` made about it, which are signals of the kinds in `own`, or with no machine those about everything else, of
 * one Project where one is named.
 */
export const newestDecisions = async (db: RelationalStore, { own, machine, projectId }: { own: readonly SignalKind[]; machine: { memberId: string; machineId: string } | null; projectId: string | null }, limit: number): Promise<Array<DecisionRow & { byLabel: string | null; follows: boolean }>> =>
  (await rows(db, newest.bind(JSON.stringify(own), machine?.memberId ?? null, projectId, limit, machine?.machineId ?? null))).map(({ byLabel, last, ...row }) => ({ ...decoded(row), byLabel, follows: last === 1 }));

const one = read<[id: string], Stored>({ name: 'signalDecisions.one', sql: `SELECT ${COLUMNS} FROM signal_decisions d WHERE d.id=?1` });
export async function decisionById(db: RelationalStore, id: string): Promise<DecisionRow | null> {
  const row = await first(db, one.bind(id));
  return row === null ? null : decoded(row);
}

const LATEST = '(SELECT id FROM signal_decisions WHERE kind=?3 AND signal_key=?4 ORDER BY decided_at DESC,id DESC LIMIT 1)';
const keep = write<[id: string, project: string | null, kind: string, key: string, facts: string, choice: string, ref: string | null, at: number, by: string, after: string | null], { id: string }>({ name: 'signalDecisions.keep',
  sql: `INSERT INTO signal_decisions(id,project_id,kind,signal_key,facts,choice,ref,decided_at,decided_by)
    SELECT ?1,?2,?3,?4,?5,?6,?7,MAX(?8,COALESCE((SELECT decided_at+1 FROM signal_decisions WHERE id=?10),?8)),?9 WHERE ${LATEST} IS ?10 RETURNING id` });
type NewDecision = Omit<DecisionRow, 'undoneAt'>;
const kept = ({ id, projectId, kind, key, facts, choice, ref, at, by }: NewDecision, after: string | null) =>
  keep.bind(id, projectId, kind, key, JSON.stringify(facts), choice, ref, at, by, after);
/** Keeps a decision about a signal whose newest one is `after`, or which has none; false where somebody else decided meanwhile, and nothing is kept. */
export async function keepDecision(db: RelationalStore, decision: NewDecision, after: string | null): Promise<boolean> {
  const [row] = await commit(db, kept(decision, after));
  return row.results.length > 0;
}

const DECIDED_MEANWHILE = refusalCode('signal_decided_meanwhile');
/** Whether a change was refused because somebody else decided about its signal meanwhile. */
export const decidedMeanwhile = (error: unknown): boolean => refused(error, DECIDED_MEANWHILE);
const isKept = assertion<[id: string]>({ name: 'signalDecisions.isKept', refusal: DECIDED_MEANWHILE, when: 'EXISTS (SELECT 1 FROM signal_decisions WHERE id=?1)' });
/** Keeps a decision in the same commit as the change it makes, which stands or falls with it. */
export const keptWith = (decision: NewDecision, after: string | null): Bound[] => [kept(decision, after), isKept.bind(decision.id)];

const settle = write<[id: string, ref: string | null]>({ name: 'signalDecisions.settle', sql: `UPDATE signal_decisions SET ref=?2 WHERE id=?1 AND ref='${STARTING}'` });
/** Records what the decision did, once it is done. */
export const settleDecision = async (db: RelationalStore, id: string, ref: string | null): Promise<void> => { await commit(db, settle.bind(id, ref)); };

const drop = write<[id: string]>({ name: 'signalDecisions.drop', sql: `DELETE FROM signal_decisions WHERE id=?1 AND ref='${STARTING}'` });
/** Forgets a decision whose repair was refused, so nothing came of it. */
export const dropDecision = async (db: RelationalStore, id: string): Promise<void> => { await commit(db, drop.bind(id)); };

const isUndone = assertion<[id: string, at: number, by: string]>({ name: 'signalDecisions.isUndone', refusal: DECIDED_MEANWHILE, when: 'EXISTS (SELECT 1 FROM signal_decisions WHERE id=?1 AND undone_at=?2 AND undone_by=?3)' });
const undo = write<[id: string, at: number, by: string], { id: string }>({ name: 'signalDecisions.undo', sql: `UPDATE signal_decisions AS d SET undone_at=?2,undone_by=?3
  WHERE d.id=?1 AND d.undone_at IS NULL AND NOT EXISTS (SELECT 1 FROM signal_decisions n WHERE n.kind=d.kind AND n.signal_key=d.signal_key AND (n.decided_at,n.id)>(d.decided_at,d.id)) RETURNING id` });
/** Takes a decision back; false where somebody else already has, or has decided again since. */
export async function undoDecision(db: RelationalStore, id: string, by: string, at: number): Promise<boolean> {
  const [undone] = await commit(db, undo.bind(id, at, by));
  return undone.results.length > 0;
}
/** Takes a decision back in the same commit as the change that reverses it. */
export const undoneWith = (id: string, by: string, at: number): Bound[] => [undo.bind(id, at, by), isUndone.bind(id, at, by)];
