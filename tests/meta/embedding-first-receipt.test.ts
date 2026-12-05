import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';

const SERVER_SRC = join(import.meta.dir, '..', '..', 'packages', 'myco-server', 'src');

const writesFirstReceipt = (source: string): boolean =>
  /(?:\bSET\s+|,\s*)first_received_at\s*=|\bSET\s*\([^)]*\bfirst_received_at\b[^)]*\)\s*=/i.test(source);

describe('embedding revisions follow the values a vector is built from', () => {
  it('distinguishes first-receipt assignments from reads in projection updates', () => {
    for (const sql of [
      'UPDATE sessions SET first_received_at = ? WHERE session_id = ?',
      'UPDATE sessions SET agent = ?, first_received_at = ?',
      'UPDATE sessions SET (agent, first_received_at) = (?, ?)',
    ]) expect(writesFirstReceipt(sql)).toBe(true);
    for (const sql of [
      'UPDATE kpi_fact SET (day,harness)=(excluded.day,excluded.harness) WHERE day IN (SELECT first_received_at FROM sessions)',
      'UPDATE sessions SET last_received_at = first_received_at WHERE first_received_at = ?',
    ]) expect(writesFirstReceipt(sql)).toBe(false);
  });

  it('holds each named exception to the reason it gives', () => {
    using sqlite = sqliteEnv().sqlite;
    // The presented session dates are followed by their own trigger.
    const occurred = (sqlite.query(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'sessions_embedding_occurred'`).get() as { sql: string }).sql;
    for (const column of ['occurred_started_at', 'occurred_ended_at']) {
      expect(occurred).toContain(`new.${column} IS NOT old.${column}`);
      expect(occurred).toMatch(new RegExp(`AFTER UPDATE OF [\\w\\s,]*\\b${column}\\b`));
    }
    // Nothing under src writes a session's first receipt after inserting the row.
    const writers = [...new Bun.Glob('**/*.ts').scanSync(SERVER_SRC)]
      .filter((file) => writesFirstReceipt(readFileSync(join(SERVER_SRC, file), 'utf8')));
    expect(writers).toEqual([]);
  });
});
