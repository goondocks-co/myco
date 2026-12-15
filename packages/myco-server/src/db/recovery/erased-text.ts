import { REPORT_TEXT } from '../runs/session-deletion-reports.js';

const ERASABLE: Readonly<Record<string, typeof REPORT_TEXT>> = { agent_reports: REPORT_TEXT };

/**
 * Whether `held` (a row of `table`) agrees with an artifact's `value` for `column`. A text column whose row was erased here agrees with whatever text the
 * artifact carries, since a restore keeps it erased; every other column of the row still has to match.
 */
export const heldAgreesSql = (table: string, held: string, column: string, value: string): string => {
  const text = ERASABLE[table];
  const same = `${held}.${column} IS ${value}`;
  return text?.columns.includes(column) ? `(${same} OR ${text.erased(held)})` : `(${same})`;
};
