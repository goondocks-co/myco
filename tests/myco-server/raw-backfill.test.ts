import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { RETIREMENT_SCHEMA_STEPS } from '@myco-server-worker/db/schema-v117.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { RAW_BACKFILL_BATCH, rawBackfill } from '@myco-server-worker/core/raw-backfill.js';
import { RawResourceReader } from '@myco-server-worker/core/raw-resources.js';

import { sha256Hex } from '@myco-server-worker/hash.js';
import { sqliteD1 } from './helpers/d1.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { BACKFILL_PROJECTS, historicalBackfillSql, HISTORICAL_BLOBS, HISTORICAL_EVENTS, HISTORICAL_PLANS, HISTORICAL_TRANSCRIPTS } from './helpers/raw-backfill-fixture.js';
import { applySchemaSteps } from './helpers/migrate.js';

import { changingAtStatement, observing } from './helpers/store-faults.js';

const NOW = Date.parse('2026-10-04T12:00:00Z');
const MAX_PASSES = 3;

function historical(): Database {
  const sqlite = new Database(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const step of SCHEMA_STEPS.filter((step) => step.version < 71)) for (const statement of step.statements) sqlite.exec(statement);
  for (const statement of historicalBackfillSql(NOW)) sqlite.exec(statement);
  return sqlite;
}

async function currentReader(sqlite: Database): Promise<RawResourceReader> {
  const db = sqliteD1(sqlite);
  await applySchemaSteps(db, SCHEMA_STEPS.filter((step) => step.version < RETIREMENT_SCHEMA_STEPS[0]!.version));
  // Relational content retirement requires published documents for sessions with retained transcripts.
  sqlite.run("UPDATE session_documents SET state='live',generation=1 WHERE state='convert'");
  await applySchemaSteps(db);
  return new RawResourceReader({ db, blobs: memoryBlobStore() }, { projectId: BACKFILL_PROJECTS[0] }, { kind: 'member', memberId: 'member_backfill' });
}

const count = (sqlite: Database, table: string): number => (sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
async function sourceSnapshot(sqlite: Database, table: string) {
  const columns = sqlite.query(`SELECT * FROM ${table}`).columnNames.join(',');
  const fingerprint = (db: Database) => sha256Hex(JSON.stringify(db.query(`SELECT ${columns} FROM ${table} ORDER BY rowid`).all()));
  return { fingerprint, hash: await fingerprint(sqlite) };
}

describe('bounded raw provenance backfill correction gates', () => {

  it('attests the selected page before advancing past a concurrent earlier insertion', async () => {
    const sqlite = historical();
    try {
      for (const statement of SCHEMA_STEPS.find((step) => step.version === 71)!.statements) sqlite.exec(statement);
      const db = sqliteD1(sqlite);
      const selected = sqlite.query(`SELECT project_id, key FROM blobs ORDER BY project_id, key LIMIT ${RAW_BACKFILL_BATCH}`).all();
      const injectedKey = '0'.repeat(63) + '-';
      const concurrent = changingAtStatement(db, 'raw.backfillAttributeBlob', () => sqlite.run(`INSERT INTO blobs (project_id, key, size, media_type, token_id, received_at, generation)
        VALUES (?, ?, 1, 'text/plain', 'credential_backfill', ?, '00000000-0000-4000-8000-000000000001')`, [BACKFILL_PROJECTS[0], injectedKey, NOW]));
      const { rawBackfill } = await import('@myco-server-worker/core/raw-backfill.js');
      expect(await rawBackfill(concurrent.store, NOW, { budget: { calls: 6, wallMs: 2_000 } })).toEqual({ changed: RAW_BACKFILL_BATCH, more: true });
      expect(concurrent.landed()).toBe(true);
      for (const row of selected as Array<{ project_id: string; key: string }>) {
        expect(sqlite.query(`SELECT owner_member_id FROM raw_resources WHERE kind = 'blob' AND project_id = ? AND resource_id = ?`).get(row.project_id, row.key)).toEqual({ owner_member_id: 'member_backfill' });
      }
      const last = selected.at(-1) as { project_id: string; key: string };
      expect(sqlite.query('SELECT cursor_project, cursor_id FROM raw_provenance_backfill').get()).toEqual({ cursor_project: last.project_id, cursor_id: last.key });
    } finally { sqlite.close(); }
  });

  it('resumes an interrupted run from its committed page and keeps first attribution on replay', async () => {
    let sqlite = historical();
    try {
      for (const sql of SCHEMA_STEPS.find(s => s.version === 71)!.statements) sqlite.exec(sql);
      const db = sqliteD1(sqlite);
      const interrupted = observing(db, (_call, moment) => {
        if (moment === 'before' && count(sqlite, 'raw_resources') > 0) throw new Error('interrupted between pages');
      });
      await expect(rawBackfill(interrupted.store, NOW)).rejects.toThrow('interrupted between pages');
      expect(count(sqlite, 'raw_resources')).toBe(RAW_BACKFILL_BATCH);
      const checkpoint = sqlite.query('SELECT * FROM raw_provenance_backfill').all();
      const committed = sqlite.query('SELECT * FROM raw_resources ORDER BY rowid').all();
      const image = sqlite.serialize(); sqlite.close(); sqlite = Database.deserialize(image);
      sqlite.exec('PRAGMA foreign_keys = ON');
      expect(sqlite.query('SELECT * FROM raw_provenance_backfill').all()).toEqual(checkpoint);
      sqlite.exec("UPDATE machine_claims SET member_id = 'member_backfill_other' WHERE machine_id = 'machine_backfill'");
      sqlite.exec("UPDATE member_credentials SET member_id = 'member_backfill_other' WHERE id = 'credential_backfill'");
      expect((await rawBackfill(sqliteD1(sqlite), NOW + 1, { budget: { calls: 6, wallMs: 2_000 } })).changed).toBe(RAW_BACKFILL_BATCH);
      expect(sqlite.query(`SELECT * FROM raw_resources ORDER BY rowid LIMIT ${RAW_BACKFILL_BATCH}`).all()).toEqual(committed);
      sqlite.exec("UPDATE raw_provenance_backfill SET source = 0, cursor_project = '', cursor_id = '' WHERE id = 1");
      expect((await rawBackfill(sqliteD1(sqlite), NOW + 2, { budget: { calls: 6, wallMs: 2_000 } })).changed).toBe(0);
      expect(sqlite.query(`SELECT * FROM raw_resources ORDER BY rowid LIMIT ${RAW_BACKFILL_BATCH}`).all()).toEqual(committed);
      let done = false;
      for (let pass = 0; pass < MAX_PASSES; pass++) if (!(await rawBackfill(sqliteD1(sqlite), NOW + 3 + pass)).more) { done = true; break; }
      expect(done).toBe(true);
      expect(count(sqlite, 'raw_resources')).toBe(HISTORICAL_BLOBS + HISTORICAL_TRANSCRIPTS);
      expect(sqlite.query(`SELECT * FROM raw_resources ORDER BY rowid LIMIT ${RAW_BACKFILL_BATCH}`).all()).toEqual(committed);
    } finally { sqlite.close(); }
  });

  it('adds schema without copying the historical event log or granting pending raw references', async () => {
    const sqlite = historical();
    try {
      const events = await sourceSnapshot(sqlite, 'events');
      for (const statement of SCHEMA_STEPS.find((step) => step.version === 71)!.statements) sqlite.exec(statement);
      expect(count(sqlite, 'raw_resources')).toBe(0);
      expect(count(sqlite, 'processed_resources')).toBe(0);
      expect(count(sqlite, 'events')).toBe(HISTORICAL_EVENTS + HISTORICAL_PLANS);
      const current = sqlite.query(`SELECT complete FROM raw_provenance_backfill WHERE id = 1`).get();
      expect(current).toEqual({ complete: 0 });
      const reader = await currentReader(sqlite);
      expect(await reader.allows({ kind: 'blob', id: '0'.repeat(64) }, 'read')).toBe(false);
      expect(await reader.allows({ kind: 'transcript', id: 'retained' }, 'read')).toBe(false);
      expect(await reader.event('raw-event-00000')).toBeNull();
      expect(await events.fingerprint(sqlite)).toBe(events.hash);
    } finally { sqlite.close(); }
  });
});
