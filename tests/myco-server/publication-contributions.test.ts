import { afterEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { V717 } from '@myco-server-worker/db/schema-v717.js';

import { deferObservedDocumentRead } from '@myco-server-worker/db/documents/failures.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { seededSqlite } from './helpers/d1.js';

const stores: Database[] = [];
afterEach(() => { for (const db of stores.splice(0)) db.close(); });

function fixture(old = false) {
  const sqlite = old ? new Database(':memory:') : seededSqlite();
  stores.push(sqlite);
  if (old) for (const step of SCHEMA_STEPS.filter(step => step.version < V717)) for (const sql of step.statements) sqlite.exec(sql);
  sqlite.exec("INSERT INTO projects(project_id,name,created_at) VALUES('proj_pub','publication',1)");
  sqlite.exec("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_pub','s','m','t',1,1)");
  const db = sqliteRelationalStore(sqlite);
  const transcript = (id: string, bytes = 100, imported: number | null = null) => sqlite.query(`INSERT INTO transcripts
    (project_id,transcript_id,session_id,machine_id,token_id,agent,role,size,segment_count,first_received_at,last_received_at,imported_at)
    VALUES('proj_pub',?,'s','m','t','codex','subagent',?,1,1,1,?)`).run(id, bytes, imported);
  const publish = (id: string, generation: number, offset: number) => sqlite.query(`INSERT INTO transcript_publication
    (project_id,transcript_id,session_id,generation,published_offset,record_scheme,parser_version,updated_at)
    VALUES('proj_pub',?,'s',?,?,'legacy-session-v1',6,1)
    ON CONFLICT(project_id,transcript_id,generation) DO UPDATE SET published_offset=excluded.published_offset`).run(id, generation, offset);
  const facts = () => sqlite.query("SELECT transcripts,bytes,imported FROM document_publication_facts WHERE project_id='proj_pub' AND session_id='s'").get();
  const revision = () => (sqlite.query("SELECT publication_input_revision AS n FROM session_documents WHERE project_id='proj_pub' AND session_id='s'").get() as { n: number }).n;
  return { sqlite, db, transcript, publish, facts, revision };
}

it('keeps unread bytes, pending sources and import membership exact across growth, replay, generations and deletion', () => {
  const r = fixture();
  r.transcript('a', 100, 1); r.transcript('empty', 0, 1);
  expect(r.facts()).toEqual({ transcripts: 1, bytes: 100, imported: 1 });
  r.publish('a', 1, 60);
  expect(r.facts()).toEqual({ transcripts: 1, bytes: 40, imported: 1 });
  const rev = r.revision(); r.publish('a', 1, 60);
  expect(r.revision()).toBe(rev);
  r.publish('a', 1, 100);
  expect(r.facts()).toEqual({ transcripts: 0, bytes: 0, imported: 1 });
  r.sqlite.exec("UPDATE transcripts SET size=150 WHERE transcript_id='a'");
  expect(r.facts()).toEqual({ transcripts: 1, bytes: 50, imported: 1 });
  r.publish('a', 2, 120);
  expect(r.facts()).toEqual({ transcripts: 1, bytes: 50, imported: 1 });
  r.sqlite.exec("UPDATE session_documents SET generation=2 WHERE project_id='proj_pub' AND session_id='s'");
  expect(r.facts()).toEqual({ transcripts: 1, bytes: 30, imported: 1 });
  r.sqlite.exec("UPDATE transcripts SET imported_at=NULL WHERE transcript_id='empty'");
  expect(r.facts()).toEqual({ transcripts: 1, bytes: 30, imported: 0 });
  r.sqlite.exec("UPDATE session_documents SET state='convert' WHERE project_id='proj_pub' AND session_id='s'");
  expect(r.facts()).toEqual({ transcripts: 0, bytes: 0, imported: 0 });
  r.sqlite.exec("UPDATE session_documents SET state='live' WHERE project_id='proj_pub' AND session_id='s'");
  r.sqlite.exec("DELETE FROM transcripts WHERE transcript_id='a'");
  expect(r.facts()).toEqual({ transcripts: 0, bytes: 0, imported: 0 });
  r.sqlite.exec("DELETE FROM transcript_publication WHERE transcript_id='a'");
  expect(r.facts()).toEqual({ transcripts: 0, bytes: 0, imported: 0 });
});

it('settles a current read failure atomically and leaves newer generations, inputs and cards ready', async () => {
  const r = fixture(); r.transcript('a');
  r.sqlite.exec("INSERT INTO turn_cards(project_id,session_id,turn_key,state,changes,settle_at,created_at) VALUES('proj_pub','s','turn','pending',1,0,1)");
  const observed = { project_id: 'proj_pub', session_id: 's', generation: 1, publication_input_revision: r.revision(), turnKey: 'turn', changes: 1 };
  const deadlines = () => [r.sqlite.query("SELECT rollup_due,rollup_failure FROM session_documents WHERE project_id='proj_pub'").get(), r.sqlite.query("SELECT settle_at FROM turn_cards WHERE project_id='proj_pub'").get()];
  const before = deadlines();
  r.sqlite.exec("UPDATE session_documents SET generation=2 WHERE project_id='proj_pub'");
  await deferObservedDocumentRead(r.db, observed, 'document_blob_missing', 100);
  expect(deadlines()).toEqual(before);
  const current = { ...observed, generation: 2, publication_input_revision: r.revision() };
  r.sqlite.exec("UPDATE turn_cards SET changes=2 WHERE project_id='proj_pub'");
  await deferObservedDocumentRead(r.db, current, 'document_blob_missing', 100);
  expect(deadlines()).toEqual(before);
  await deferObservedDocumentRead(r.db, { ...current, changes: 2 }, 'document_blob_missing', 100);
  expect(deadlines()).toEqual([{ rollup_due: 60100, rollup_failure: 'document_blob_missing' }, { settle_at: 60100 }]);
  r.sqlite.exec("CREATE TRIGGER refuse_read_failure BEFORE UPDATE OF rollup_failure ON session_documents BEGIN SELECT RAISE(ABORT,'probe rollback'); END");
  await expect(deferObservedDocumentRead(r.db, { ...current, changes: 2 }, 'document_blob_missing', 60100)).rejects.toThrow('probe rollback');
  expect(deadlines()).toEqual([{ rollup_due: 60100, rollup_failure: 'document_blob_missing' }, { settle_at: 60100 }]);
});

it('retires superseded derived generations and empty totals while preserving publication sources', () => {
  const r=fixture(); r.transcript('a');
  for(let generation=1;generation<=20;generation++) r.publish('a',generation,100);
  const sources=r.sqlite.query('SELECT * FROM transcript_publication ORDER BY generation').all();
  r.sqlite.exec("UPDATE session_documents SET generation=20 WHERE session_id='s'");
  r.sqlite.exec("UPDATE transcripts SET size=110 WHERE transcript_id='a'");
  expect(r.facts()).toEqual({transcripts:1,bytes:10,imported:0});
  expect(r.sqlite.query("SELECT generation FROM document_publication_contributions WHERE kind='frontier'").all()).toEqual([{generation:20}]);
  expect(r.sqlite.query("SELECT generation FROM document_publication_totals WHERE kind='frontier'").all()).toEqual([{generation:20}]);
  expect(r.sqlite.query('SELECT * FROM transcript_publication ORDER BY generation').all()).toEqual(sources);
  r.sqlite.exec("DELETE FROM session_documents WHERE session_id='s'");
  r.sqlite.exec("DELETE FROM transcripts WHERE transcript_id='a'");
  expect(r.sqlite.query('SELECT * FROM document_publication_totals').all()).toEqual([]);
});

it('settles a frontier against the transcript’s current session after it moves', () => {
  const r=fixture(); r.transcript('a'); r.publish('a',1,40);
  r.sqlite.exec("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_pub','other','m','t',1,1)");
  r.sqlite.exec("INSERT INTO session_documents(project_id,session_id,state,generation,updated_at,due_at) VALUES('proj_pub','other','live',1,1,0)");
  r.sqlite.exec("UPDATE transcripts SET session_id='other' WHERE transcript_id='a'");
  r.publish('a',1,60);
  expect(r.sqlite.query("SELECT session_id,bytes FROM document_publication_facts ORDER BY session_id").all())
    .toEqual([{session_id:'other',bytes:40},{session_id:'s',bytes:0}]);
  r.sqlite.exec("DELETE FROM transcript_publication WHERE transcript_id='a'");
  expect(r.sqlite.query("SELECT bytes FROM document_publication_facts WHERE session_id='other'").get()).toEqual({bytes:100});
});

