import type { Database } from 'bun:sqlite';

/**
 * Run an import file one statement at a time, as D1 does, so the first failing statement throws. Bun's multi-statement
 * exec reports only the last statement's outcome. A piece SQLite reports as incomplete (a trigger body) is joined to
 * the next.
 */
export function runStatements(db: Database, sql: string): void {
  let pending = '';
  for (const piece of sql.split(';\n')) {
    pending += piece;
    if (pending.trim() === '') { pending = ''; continue; }
    let statement;
    try { statement = db.prepare(pending); }
    catch (error) {
      if (/incomplete input/.test(String(error))) { pending += ';\n'; continue; }
      throw error;
    }
    try { statement.run(); } finally { statement.finalize(); }
    pending = '';
  }
  if (pending.trim() !== '') throw new Error('import file ends inside a statement');
}
