import { describe, it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SCHEMA_DDL, SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { renderMigrationFiles } from '@myco-server-worker/db/migrate.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { DEPLOYMENT_ACCESS_PATH_INDEXES } from './helpers/access-paths.js';
import { foreignKeyChildren, isForeignKeyChildIndex, leadsWith } from './helpers/foreign-key-indexes.js';
import { ingestEvent } from '@myco-server-worker/ingest/events.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';

const table = (name: string) => SCHEMA_DDL.find((s) => new RegExp(`CREATE TABLE IF NOT EXISTS ${name}\\b`).test(s))!;

/** The tables schema v2 introduces, and the later tables held to its rules; every one is project-scoped and attributed. */
const V2_TABLES = ['blobs', 'plans', 'attachments', 'transcripts', 'transcript_segments', 'tags', 'run_reads'];
const CONTINUED_TABLES = ['plans', 'transcripts'];

function applied(): Database {
  const sqlite = new Database(':memory:');
  for (const f of renderMigrationFiles()) sqlite.exec(f.sql);
  return sqlite;
}
const columns = (sqlite: Database, t: string) => sqlite.query(`PRAGMA table_info(${t})`).all() as { name: string; type: string; notnull: number; pk: number }[];
const indexes = (sqlite: Database, t: string) => (sqlite.query(`PRAGMA index_list(${t})`).all() as { name: string; origin: string }[]).filter((i) => i.origin === 'c');
const indexColumns = (sqlite: Database, i: string) => (sqlite.query(`PRAGMA index_info(${i})`).all() as { name: string }[]).map((c) => c.name);

describe('server schema', () => {
  it('adds empty durable acknowledgements at step 98 without rewriting historical prompt flags', async () => {
    const sqlite = new Database(':memory:');
    try {
      for (const step of SCHEMA_STEPS.filter(step => step.version < 98)) for (const sql of step.statements) sqlite.exec(sql);
      sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('coverage','Coverage',1)");
      const db = sqliteRelationalStore(sqlite);
      sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
        VALUES('coverage','session','machine','capture',1,1)`);
      sqlite.run(`INSERT INTO prompt_batches(project_id,session_id,prompt_id,event_id,text,origin,content_hash,created_at,updated_at,token_id,received_at)
        VALUES('coverage','session','prompt','event','Historical material','user','hash',1,1,'capture',1)`);
      sqlite.run('UPDATE prompt_batches SET processed=1');
      const before = sqlite.query('SELECT * FROM prompt_batches').all();
      const step = SCHEMA_STEPS.find(step => step.version === 98)!;
      for (let repeat = 0; repeat < 2; repeat++) for (const sql of step.statements) sqlite.exec(sql);
      expect(sqlite.query('SELECT * FROM extraction_acks').all()).toEqual([]);
      expect(sqlite.query('SELECT * FROM prompt_batches').all()).toEqual(before);
      expect(columns(sqlite, 'extraction_acks').filter(column => column.pk > 0).map(column => column.name)).toEqual(['project_id', 'ack_id']);
      const declared = new Map(indexes(sqlite, 'extraction_acks').map(index => [index.name, indexColumns(sqlite, index.name)]));
      expect(declared).toEqual(new Map([
        ['idx_extraction_acks_served', ['project_id', 'served_id']],
        ['idx_extraction_acks_session', ['project_id', 'session_id']],
        ['idx_extraction_acks_record', ['project_id', 'record_id']],
        ['idx_extraction_acks_source', ['project_id', 'source_transcript_id', 'source_offset', 'source_end']],
      ]));
      expect(sqlite.query('PRAGMA foreign_key_list(extraction_acks)').all()).not.toContainEqual(expect.objectContaining({ table: 'agent_runs' }));
    } finally { sqlite.close(); }
  });

  it('adds empty receipt snapshots without rewriting retained receipt rows', () => {
    const sqlite = new Database(':memory:');
    try {
      for (const step of SCHEMA_STEPS.filter(step => step.version < 97)) for (const sql of step.statements) sqlite.exec(sql);
      sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('snapshots','Snapshots',1)");
      sqlite.run("INSERT INTO spore_injections(project_id,session_id,id,prompt_id,prompt_hash,spore_ids,plan_ids,created_at) VALUES('snapshots','s','receipt','hint','hash','[]','[\"plan\"]',1)");
      const before = sqlite.query('SELECT * FROM spore_injections').all();
      const step = SCHEMA_STEPS.find(step => step.version === 97)!;
      for (let repeat = 0; repeat < 2; repeat++) for (const sql of step.statements) sqlite.exec(sql);
      expect(sqlite.query('SELECT * FROM injection_served_items').all()).toEqual([]);
      expect(sqlite.query('SELECT * FROM spore_injections').all()).toEqual(before);
      expect(columns(sqlite, 'injection_served_items').filter(column => column.pk > 0).map(column => column.name))
        .toEqual(['project_id', 'receipt_id', 'kind', 'item_id']);
      expect(indexes(sqlite, 'injection_served_items').map(index => index.name)).toEqual(['idx_injection_served_items_source_session']);
      expect(indexColumns(sqlite, 'idx_injection_served_items_source_session')).toEqual(['project_id', 'session_id']);
      expect((sqlite.query("PRAGMA index_list('injection_served_items')").all() as { name: string; partial: number }[])
        .find(index => index.name === 'idx_injection_served_items_source_session')?.partial).toBe(1);
      const plan = sqlite.query("EXPLAIN QUERY PLAN UPDATE injection_served_items SET title=NULL, content_hash=NULL, session_id=NULL, unavailable=1 WHERE project_id='snapshots' AND session_id='s'").all() as { detail: string }[];
      expect(plan.map(row => row.detail).join(' ')).toContain('USING INDEX idx_injection_served_items_source_session');
    } finally { sqlite.close(); }
  });

  it('creates an empty served ledger with indexed authority and an immutable Deployment boundary', () => {
    const sqlite = new Database(':memory:');
    try {
      for (const step of SCHEMA_STEPS.filter(step => step.version < 95)) for (const sql of step.statements) sqlite.exec(sql);
      sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('ledger','Ledger',1)");
      sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a','Agent','built-in',1,1)");
      sqlite.run("INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('ledger','s','t',1,2)");
      sqlite.run("INSERT INTO spores(project_id,id,agent_id,session_id,prompt_id,observation_type,content,created_at) VALUES('ledger','fact','a','s','legacy-prompt','gotcha','kept',1)");
      sqlite.run("INSERT INTO spores(project_id,id,agent_id,prompt_id,observation_type,content,created_at) VALUES('ledger','unpaired','a','legacy-unpaired','gotcha','kept without a session',1)");
      const before = sqlite.query('SELECT * FROM spores').all();
      const step = SCHEMA_STEPS.find(step => step.version === 95)!;
      for (const sql of step.statements) sqlite.exec(sql);
      const boundary = sqlite.query("SELECT value FROM schema_meta WHERE key='ledger_enabled_at'").get() as { value: string };
      expect(Number(boundary.value)).toBeGreaterThan(Date.now() - 60_000);
      expect(sqlite.query('SELECT * FROM run_served_material').all()).toEqual([]);
      for (const sql of step.statements) sqlite.exec(sql);
      expect(sqlite.query("SELECT value FROM schema_meta WHERE key='ledger_enabled_at'").get()).toEqual(boundary);
      expect(sqlite.query('SELECT * FROM spores').all()).toEqual(before);
      for (const statement of step.statements.filter(sql => /CREATE INDEX/.test(sql))) expect(statement).toContain('ON run_served_material');
      const plan = sqlite.query("EXPLAIN QUERY PLAN SELECT 1 FROM run_served_material WHERE project_id='ledger' AND run_id='run' AND session_id='s' LIMIT 1").all() as { detail: string }[];
      expect(plan.map(row => row.detail).join(' ')).toContain('USING COVERING INDEX idx_run_served_material_session');
      expect(columns(sqlite, 'run_served_material').map(column => column.name)).toEqual([
        'project_id', 'served_id', 'run_id', 'session_id', 'instance_id', 'record_id', 'source_transcript_id', 'source_offset', 'source_end', 'served_at',
      ]);
    } finally { sqlite.close(); }
  });

  it('adds the subagent-start access path without changing retained events', () => {
    const sqlite = new Database(':memory:');
    try {
      for (const step of SCHEMA_STEPS.filter(step => step.version < 85)) for (const sql of step.statements) sqlite.exec(sql);
      sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('p','Project',1)");
      sqlite.run("INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('p','s','t',1,2)");
      sqlite.run("INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) VALUES('p','e','s','t','subagent.start','hook','{}','h',1,1)");
      const before = sqlite.query('SELECT * FROM events').all();
      const step = SCHEMA_STEPS.find(step => step.version === 85)!;
      for (let repeat = 0; repeat < 2; repeat++) for (const sql of step.statements) sqlite.exec(sql);
      expect(sqlite.query('SELECT * FROM events').all()).toEqual(before);
      const plan = sqlite.query("EXPLAIN QUERY PLAN SELECT payload FROM events WHERE project_id='p' AND session_id='s' AND kind='subagent.start'").all() as { detail: string }[];
      expect(plan.map(row => row.detail).join(' ')).toContain('USING INDEX idx_events_subagent_start');
    } finally { sqlite.close(); }
  });

  it('indexes every foreign-key child with its complete leading column sequence', () => {
    const sqlite = applied();
    try {
      const tables = sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
      const uncovered = tables.flatMap(({ name }) => {
        const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
        const indexes = sqlite.query(`PRAGMA index_list(${quoted(name)})`).all() as { name: string; partial: number }[];
        const prefixes = indexes.filter(index => index.partial === 0).map(index => indexColumns(sqlite, quoted(index.name)));
        const primary = columns(sqlite, quoted(name)).filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk);
        if (primary.length === 1 && primary[0]!.type === 'INTEGER') prefixes.push([primary[0]!.name]);
        return foreignKeyChildren(sqlite, name).flatMap(fields =>
          prefixes.some(prefix => leadsWith(prefix, fields)) ? [] : [`${name}(${fields.join(', ')})`]);
      });
      expect(uncovered).toEqual([]);
    } finally { sqlite.close(); }
  });

  it('adds the embedding switch, one at a time, without changing the settings or the vectors search holds', () => {
    const sqlite = new Database(':memory:');
    try {
      for (const step of SCHEMA_STEPS.filter((step) => step.version < 64)) for (const sql of step.statements) sqlite.exec(sql);
      sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('embedding.model', '"kept"', 1, 'mem_writer')`);
      sqlite.run(`INSERT INTO embedding_receipts (project_id, model_key, id, type, record_id, revision, ready, updated_at) VALUES ('proj_1', 'm', 'v1', 'spore', 's1', 'r1', 1, 1)`);
      const before = [sqlite.query(`SELECT * FROM deployment_settings`).all(), sqlite.query(`SELECT * FROM embedding_receipts`).all()];
      for (const sql of SCHEMA_STEPS.find((step) => step.version === 64)!.statements) sqlite.exec(sql);
      expect([sqlite.query(`SELECT * FROM deployment_settings`).all(), sqlite.query(`SELECT * FROM embedding_receipts`).all()]).toEqual(before);
      const insert = (id: string, slot = 'deployment') => sqlite.run(`INSERT INTO embedding_switches (slot, id, provider, model, endpoint, model_key, from_model_key, estimated_tokens, estimated_sources, progressed_at, state, reason, started_at, started_by, updated_at)
        VALUES (?, ?, 'workers-ai', 'm2', NULL, 'k2', 'k1', 0, 0, 1, 'building', NULL, 1, 'mem_writer', 1)`, [slot, id]);
      insert('one');
      expect(() => insert('two')).toThrow(/UNIQUE constraint failed/);
      expect(() => insert('three', 'another')).toThrow(/CHECK constraint failed/);
      expect(() => sqlite.run(`UPDATE embedding_switches SET state = 'done'`)).toThrow(/CHECK constraint failed/);
    } finally { sqlite.close(); }
  });

  it('adds a bounded reset audit without changing previously configured leaves', () => {
    const sqlite = new Database(':memory:');
    try {
      for (const step of SCHEMA_STEPS.filter((step) => step.version < 63)) for (const sql of step.statements) sqlite.exec(sql);
      sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('embedding.model', '"kept"', 1, 'mem_writer')`);
      for (const sql of SCHEMA_STEPS.find((step) => step.version === 63)!.statements) sqlite.exec(sql);
      expect(sqlite.query(`SELECT value, updated_by FROM deployment_settings WHERE leaf='embedding.model'`).get())
        .toEqual({ value: '"kept"', updated_by: 'mem_writer' });
      expect(columns(sqlite, 'deployment_setting_resets').map((column) => column.name))
        .toEqual(['leaf', 'reset_at', 'reset_by']);
    } finally { sqlite.close(); }
  });

  it('adds failure codes without changing existing reasons or context', () => {
    const sqlite = new Database(':memory:');
    try {
      for (const step of SCHEMA_STEPS.filter((step) => step.version < 62)) for (const sql of step.statements) sqlite.exec(sql);
      sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_1', 'p', 1)`);
      sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, 1)`);
      sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, status, error, run_context) VALUES ('proj_1', 'old', 'agent_1', 'failed', 'the runtime went away', '{"reason":"kept"}')`);
      for (const sql of SCHEMA_STEPS.find((step) => step.version === 62)!.statements) sqlite.exec(sql);
      expect(sqlite.query(`SELECT error, error_code, run_context FROM agent_runs WHERE id = 'old'`).get()).toEqual({ error: 'the runtime went away', error_code: null, run_context: '{"reason":"kept"}' });
    } finally { sqlite.close(); }
  });

  it('scopes sessions and events by project and attributes every write to a token', () => {
    expect(table('sessions')).toMatch(/PRIMARY KEY \(project_id, session_id\)/);
    expect(table('events')).toMatch(/PRIMARY KEY \(project_id, event_id\)/);
    expect(table('events')).toMatch(/token_id\s+TEXT NOT NULL/);
    expect(table('sessions')).toMatch(/created_by_token_id TEXT NOT NULL/);
  });

  it('gives project_id referential identity, and counts a credential\'s stored bytes without bounding them (#1416)', () => {
    expect(table('projects')).toBeDefined();
    expect(SCHEMA_DDL).toContain('ALTER TABLE projects ADD COLUMN archived_at INTEGER');
    expect(SCHEMA_DDL).toContain('ALTER TABLE projects ADD COLUMN archived_by TEXT');
    expect(table('member_tokens')).toMatch(/REFERENCES projects/);
    expect(table('member_tokens')).toMatch(/bytes_written INTEGER NOT NULL DEFAULT 0/);
    // The v1 table, which nothing writes after v5, keeps its own ceiling.
    expect(table('member_tokens')).toMatch(/CONSTRAINT member_tokens_quota CHECK \(bytes_written <= 1073741824\)/);
    expect(table('events')).toMatch(/envelope_hash TEXT NOT NULL/);
    const sqlite = applied();
    const credentials = (sqlite.query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'member_credentials'`).get() as { sql: string }).sql;
    expect(credentials).toMatch(/bytes_written\s+INTEGER NOT NULL DEFAULT 0/);
    expect(credentials).not.toMatch(/CHECK|quota/i);
    sqlite.close();
  });

  it('adds producer identity, the spill key, and payload bytes to events, and only facts and receipts to sessions', () => {
    const sqlite = applied();
    const events = columns(sqlite, 'events').map((c) => c.name);
    expect(events).toEqual(expect.arrayContaining(['producer_adapter', 'producer_version', 'blob_key', 'payload_bytes']));
    const sessions = columns(sqlite, 'sessions').map((c) => c.name);
    expect(sessions).toEqual(['project_id', 'session_id', 'machine_id', 'created_by_token_id', 'first_received_at', 'last_received_at', 'agent', 'branch', 'started_at', 'ended_at', 'origin_path', 'parent_session_id', 'parent_reason', 'facts_event_id', 'title', 'summary', 'titled_at', 'titled_by', 'titling_requested_at', 'ended_by', 'occurred_started_at', 'occurred_ended_at', 'titling_attempts', 'working_since', 'last_turn_end_at', 'last_live_received_at', 'title_material_at', 'launch_parent_session_id', 'last_trust_start_at', 'latest_activity_at', 'title_through_turn_key', 'title_attempt_turn_key', 'title_through_turn_revision', 'title_attempt_turn_revision', 'holds_content']);
    expect(sessions.some((c) => /count|canopy|transport|injection/.test(c))).toBe(false);
  });

  it('keeps every v2 table project-led, attributed, receipt-stamped, and free of BLOB columns', () => {
    const sqlite = applied();
    for (const t of V2_TABLES) {
      const cols = columns(sqlite, t);
      const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
      expect({ t, first: pk[0] }).toEqual({ t, first: 'project_id' });
      const byName = new Map(cols.map((c) => [c.name, c]));
      expect({ t, projectNotNull: byName.get('project_id')!.notnull }).toEqual({ t, projectNotNull: 1 });
      if (t !== 'tags') {
        expect({ t, tokenNotNull: byName.get('token_id')?.notnull }).toEqual({ t, tokenNotNull: 1 });
        expect({ t, receiptNotNull: byName.get('received_at')?.notnull ?? byName.get('first_received_at')?.notnull }).toEqual({ t, receiptNotNull: 1 });
      }
      for (const c of cols) {
        expect({ t, c: c.name, blob: c.type === 'BLOB' }).toEqual({ t, c: c.name, blob: false });
        if (c.name.endsWith('_at')) expect({ t, c: c.name, type: c.type }).toEqual({ t, c: c.name, type: 'INTEGER' });
      }
      for (const i of indexes(sqlite, t)) {
        if (DEPLOYMENT_ACCESS_PATH_INDEXES.has(i.name) || isForeignKeyChildIndex(sqlite, t, i.name)) continue;
        expect({ t, i: i.name, first: indexColumns(sqlite, i.name)[0] }).toEqual({ t, i: i.name, first: 'project_id' });
      }
    }
    for (const t of CONTINUED_TABLES) {
      const machine = columns(sqlite, t).find((c) => c.name === 'machine_id')!;
      expect({ t, machineNotNull: machine.notnull }).toEqual({ t, machineNotNull: 1 });
    }
    for (const s of SCHEMA_DDL) expect(s).not.toMatch(/\bgrove_id\b/);
  });

  it('guards permanent creates and drops scratch guard tables before creation and after checking', () => {
    const statements = SCHEMA_STEPS.flatMap((x) => x.statements);
    const scratch = /^CREATE TABLE (\w*_guard_\w+)/;
    for (const s of statements) {
      if (!/^CREATE /.test(s) || /^CREATE TABLE \w+ AS SELECT /.test(s)) continue;
      const guard = scratch.exec(s);
      if (guard) {
        expect(statements.filter((x) => x === `DROP TABLE IF EXISTS ${guard[1]}`).length).toBe(1);
        expect(statements.filter((x) => x === `DROP TABLE ${guard[1]}`).length).toBe(1);
        continue;
      }
      expect(s).toMatch(/IF NOT EXISTS/);
    }
  });

  it('runs every step inside one transaction on both targets: no step opens or ends one, vacuums, attaches, or sets a pragma but deferring foreign keys', () => {
    // D1 applies a migration file atomically and `migrateOnly` wraps each step in BEGIN IMMEDIATE … COMMIT.
    for (const { version, statements } of SCHEMA_STEPS) {
      for (const sql of statements) {
        const unsafe = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|VACUUM|ATTACH|DETACH)\b/i.test(sql)
          || (/^\s*PRAGMA\b/i.test(sql) && sql.trim() !== 'PRAGMA defer_foreign_keys = ON');
        expect({ version, sql: sql.slice(0, 60), unsafe }).toEqual({ version, sql: sql.slice(0, 60), unsafe: false });
      }
    }
  });

  it('holds at most one live successor per predecessor through a partial unique index, and indexes credentials by lineage root', () => {
    const sqlite = applied();
    const cols = columns(sqlite, 'member_credentials').map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['predecessor_id', 'lineage_root', 'lineage_started_at', 'first_used_at']));
    expect(indexes(sqlite, 'member_credentials').map((i) => i.name).sort())
      .toEqual(['idx_member_credentials_hash', 'idx_member_credentials_lineage', 'idx_member_credentials_live_lineage', 'idx_member_credentials_live_successor', 'idx_member_credentials_machine', 'idx_member_credentials_member', 'idx_member_credentials_member_started', 'idx_member_credentials_person_lineage', 'idx_member_credentials_started']);
    expect(indexColumns(sqlite, 'idx_member_credentials_lineage')).toEqual(['lineage_root']);
    expect(indexColumns(sqlite, 'idx_member_credentials_machine')).toEqual(['machine_id', 'issued_at', 'id']);
    expect(indexColumns(sqlite, 'idx_member_credentials_live_successor')).toEqual(['predecessor_id']);
    expect(SCHEMA_DDL.find((s) => s.includes('idx_member_credentials_live_successor')))
      .toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS idx_member_credentials_live_successor\s+ON member_credentials \(predecessor_id\) WHERE revoked_at IS NULL/);
    sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_1', 'one', 0)`).run();
    sqlite.query(`INSERT INTO members (id, label, created_at, revoked_at) VALUES ('mem_m', 'm', 0, NULL)`).run();
    const insert = (id: string, predecessor: string | null, revokedAt: number | null) => {
      sqlite.query(`INSERT INTO member_credentials (id, member_id, machine_id, token_hash, issued_at, expires_at, revoked_at, bytes_written, predecessor_id, lineage_root, lineage_started_at)
                    VALUES (?, 'mem_m', 'm', ?, 0, 9, ?, 0, ?, 'mt_root', 0)`).run(id, `h_${id}`, revokedAt, predecessor);
    };
    insert('mt_root', null, null);
    insert('mt_root2', null, null);
    insert('mt_s1', 'mt_root', 1);
    insert('mt_s2', 'mt_root', null);
    expect(() => insert('mt_s3', 'mt_root', null)).toThrow(/UNIQUE constraint failed: member_credentials.predecessor_id/);
    insert('mt_s4', 'mt_root', 2);
    expect((sqlite.query(`SELECT COUNT(*) c FROM member_credentials WHERE predecessor_id = 'mt_root'`).get() as any).c).toBe(3);
  });

  it('records the build version last and applies into real SQLite', () => {
    const sqlite = applied();
    expect((sqlite.query(`SELECT value FROM schema_meta WHERE key='version'`).get() as any).value).toBe(String(SERVER_SCHEMA_VERSION));
    expect(SCHEMA_STEPS[SCHEMA_STEPS.length - 1].version).toBe(SERVER_SCHEMA_VERSION);
  });
});
