/**
 * A plan held by a deleted session, whose rows its cleanup has yet to remove. A save of that plan from a live session
 * moves it there: the held row and its tags go first, so the save lands as a new row of the live session whatever its
 * time, the plan is found and read again, and nothing of the deleted session is kept but who worked on the plan.
 */
import { write, type Bound } from '../index.js';
import { notTombstonedSql } from '../session-read-model.js';

/** The two statements that take the plans `keys` names from deleted sessions, while `live` holds. They run before the save, in its batch. */
export function fromDeletedSessions<P extends readonly [project: string, ...unknown[]]>(name: string, keys: string, live: string): (...values: P) => Bound<{ applied: number }>[] {
  const held = `SELECT h.plan_key FROM plans h WHERE h.project_id=?1 AND h.plan_key IN (${keys}) AND NOT ${notTombstonedSql('h')} AND ${live}`;
  const statements = [
    write<P, { applied: number }>({ name: `${name}Tags`, sql: `DELETE FROM tags WHERE project_id=?1 AND entity_kind='plan' AND entity_id IN (${held}) RETURNING 1 AS applied` }),
    write<P, { applied: number }>({ name: `${name}Rows`, sql: `DELETE FROM plans WHERE project_id=?1 AND plan_key IN (${held}) RETURNING 1 AS applied` }),
  ];
  return (...values) => statements.map(statement => statement.bind(...values));
}
