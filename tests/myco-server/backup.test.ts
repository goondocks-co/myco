/** The export and additive restore engine: round trips, refusal gates, and retention. */
import { consolidateSpores } from '@myco-server-worker/db/spores/lifecycle.js';
import { getSpore } from '@myco-server-worker/db/spores/records.js';
import { sporeCurationUndo,undoSporeCuration } from '@myco-server-worker/core/spore-curation-undo.js';
import { readCurationCoverage } from '@myco-server-worker/db/spores/curation-answer.js';
import { restoreStoredBackup } from './helpers/stored-restore.js';
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { BACKUP_FORMAT, backupArtifact, BackupIntegrityError, BackupLineageError, BackupSchemaError, BackupTooLargeError, MAX_BACKUP_BYTES, createBackup, deploymentId, previewRestore, setBackupPinned, verifyBackup, type BackupIndexRow } from '@myco-server-worker/core/backup.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import {
  RelationalSnapshotAdmissionError as BackupAdmissionError,
} from '@myco-server-worker/core/relational-snapshot.js';
import { pruneBackups } from '@myco-server-worker/core/backup-retention.js';
import { listBackupPage } from '@myco-server-worker/db/storage/backup-list.js';
import { EXPORT_ORDER } from '@myco-server-worker/db/table-declarations.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { renderMigrationFile } from '@myco-server-worker/db/migrate.js';
import { journaled, sqliteEnv } from './helpers/fixtures.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { tombstoneSession } from './helpers/session-deletion.js';

const seeded = () => {
  const fixture = sqliteEnv();
  const now = Date.now();
  fixture.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_bk', 'proj_bk', ?)`).run(now);
  fixture.sqlite.query(`INSERT OR IGNORE INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_bk', 'sess_1', 'm1', 'mt_seed', ?, ?)`).run(now, now);
  fixture.sqlite.query(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_bk', 'a', 'built-in', 1, ?)`).run(now);
  return { ...fixture, now };
};

describe('served material lifecycle', () => {
  it('restores served rows after their run, removes a tombstoned session, and cascades run deletion', async () => {
    const source = seeded();
    const target = seeded();
    try {
      source.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, status, started_at)
        VALUES ('proj_bk', 'run_served', 'agent_bk', 'completed', ?)`, [source.now]);
      source.sqlite.run(`INSERT INTO run_served_material
        (project_id, served_id, run_id, session_id, instance_id, record_id, source_transcript_id, source_offset, source_end, served_at)
        VALUES ('proj_bk', 'served_1', 'run_served', 'sess_1', NULL, 'record_1', NULL, NULL, NULL, ?)`, [source.now]);

      const header = { format: BACKUP_FORMAT, deploymentId: await deploymentId(target.db),
        schemaVersion: Number((target.sqlite.query(`SELECT value FROM schema_meta WHERE key = 'version'`).get() as { value: string }).value),
        createdAt: source.now, producer: 'test', counts: { agent_runs: 1, run_served_material: 1 } };
      const artifact = [header, ...(['agent_runs', 'run_served_material'] as const).map((table) => ({
        t: table, r: source.sqlite.query(`SELECT * FROM ${table}`).get(),
      }))].map((row) => JSON.stringify(row)).join('\n') + '\n';
      await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text: artifact });
      const rows = () => target.sqlite.query(`SELECT served_id FROM run_served_material WHERE project_id = 'proj_bk'`).all();
      expect(rows()).toEqual([{ served_id: 'served_1' }]);

      await tombstoneSession({ db: target.db }, { projectId: 'proj_bk' }, 'sess_1', 'test', source.now + 1);
      expect(rows()).toEqual([]);
      expect(target.sqlite.query(`SELECT id FROM agent_runs WHERE project_id = 'proj_bk'`).all()).toEqual([{ id: 'run_served' }]);

      target.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
        VALUES ('proj_bk', 'sess_2', 'm1', 'mt_seed', ?, ?)`, [source.now, source.now]);
      target.sqlite.run(`INSERT INTO run_served_material
        (project_id, served_id, run_id, session_id, instance_id, record_id, source_transcript_id, source_offset, source_end, served_at)
        VALUES ('proj_bk', 'served_2', 'run_served', 'sess_2', NULL, 'record_2', NULL, NULL, NULL, ?)`, [source.now]);
      target.sqlite.run(`DELETE FROM agent_runs WHERE project_id = 'proj_bk' AND id = 'run_served'`);
      expect(rows()).toEqual([]);
    } finally {
      source.sqlite.close();
      target.sqlite.close();
    }
  });
});

describe('portable machine identities', () => {
  it('silently skips a retired search index and its shadow while restoring retained rows', async () => {
    const target = sqliteEnv();
    try {
      const header = { format: BACKUP_FORMAT, deploymentId: await deploymentId(target.db), schemaVersion: 85,
        createdAt: 1, producer: 'test', counts: { search_blob_chunks_fts: 1, search_blob_chunks_fts_data: 1, projects: 1 } };
      const rows = [
        { t: 'search_blob_chunks_fts', r: { rowid: 1 } },
        { t: 'search_blob_chunks_fts_data', r: { id: 1 } },
        { t: 'projects', r: { project_id: 'proj_search_backup', name: 'Retained project', created_at: 1 } },
      ];
      const text = [header, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n';
      const outcome = await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text });
      expect(outcome.tables.projects).toEqual({ rows: 1, inserted: 1 });
      expect(outcome.tables.search_blob_chunks_fts).toBeUndefined();
      expect(outcome.tables.search_blob_chunks_fts_data).toBeUndefined();
      expect(outcome.retiredNotice).toBeUndefined();
    } finally { target.sqlite.close(); }
  });

  it('discards retired worker and telemetry lineage report tables from an older backup and restores the project', async () => {
    const target = sqliteEnv();
    try {
      const header = { format: BACKUP_FORMAT, deploymentId: await deploymentId(target.db), schemaVersion: 872,
        createdAt: 1, producer: 'test', counts: { worker_contacts: 1, worker_model_catalogs: 1, telemetry_lineage_reports: 1, projects: 1 } };
      const project = { project_id: 'proj_worker_backup', name: 'Retained project', created_at: 1 };
      const text = [
        header,
        { t: 'worker_contacts', r: { credential_id: 'mt_old', machine_id: 'old', last_seen_at: 1, updated_at: 1 } },
        { t: 'worker_model_catalogs', r: { machine_id: 'old', harness: 'codex', catalog: '{}', resolutions: '{}', fetched_at: 1, received_at: 1 } },
        { t: 'telemetry_lineage_reports', r: { key_id: 'tk_old', project_id: 'proj_worker_backup', session_id: 's1', parent_project_id: 'proj_worker_backup', parent_session_id: 's0', matched_by: 'exact', service_name: 'sender', trace_id: '1'.repeat(32), span_id: '1'.repeat(16) } },
        { t: 'projects', r: project },
      ].map(row => JSON.stringify(row)).join('\n') + '\n';
      const outcome = await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text });
      expect([outcome.tables.worker_contacts, outcome.tables.worker_model_catalogs, outcome.tables.telemetry_lineage_reports, outcome.retiredNotice]).toEqual([undefined, undefined, undefined, undefined]);
      expect(target.sqlite.query('SELECT * FROM projects WHERE project_id=?').get(project.project_id)).toMatchObject(project);
    } finally { target.sqlite.close(); }
  });

  it('refuses unknown artifact tables in rows and header counts before restoring retained rows', async () => {
    const target = sqliteEnv();
    try {
      for (const headerOnly of [false, true]) {
        const header = { format: BACKUP_FORMAT, deploymentId: await deploymentId(target.db), schemaVersion: 85,
          createdAt: 1, producer: 'test', counts: { projects: 1, ...(headerOnly ? { proejcts: 1 } : {}) } };
        const rows = [{ t: 'projects', r: { project_id: 'unknown_backup', name: 'kept out', created_at: 1 } },
          ...(headerOnly ? [] : [{ t: 'proejcts', r: {} }])];
        const text = [header, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n';
        await expect(restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text }))
          .rejects.toThrow('unknown artifact table');
        const key = `backups/unknown-${headerOnly}.jsonl`;
        await target.bucket.put(key, new Response(text).body);
        target.sqlite.run(`INSERT INTO backups(id,key,created_at,size_bytes,counts_json,schema_version,producer,pinned)
          VALUES(?,?,1,?,'{}',85,'test',0)`, [key, key, new TextEncoder().encode(text).byteLength]);
        await expect(previewRestore(target.db, target.bucket, key)).rejects.toThrow('unknown artifact table');
        expect(target.sqlite.query("SELECT project_id FROM projects WHERE project_id='unknown_backup'").all()).toEqual([]);
      }
    } finally { target.sqlite.close(); }
  });

  it('restores retained rows twice from a pre-v86 artifact carrying retired skill and digest rows', async () => {
    const source = new Database(':memory:');
    const target = sqliteEnv();
    try {
      for (const step of SCHEMA_STEPS.filter(({ version }) => version <= 85)) source.exec(renderMigrationFile(step));
      source.exec(`INSERT INTO projects(project_id,name,created_at) VALUES('proj_bk','Project',1);
        INSERT INTO agents(id,name,source,enabled,created_at) VALUES('agent_old_backup','Agent','built-in',1,1);
        INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_bk','sess_1','t',1,1);
        INSERT INTO skill_candidates(project_id,id,agent_id,topic,rationale,created_at,updated_at)
          VALUES('proj_bk','c','agent_old_backup','topic','reason',1,1);
        INSERT INTO skill_records(project_id,id,agent_id,name,display_name,description,candidate_id,path,created_at,updated_at)
          VALUES('proj_bk','r','agent_old_backup','name','Name','description','c','skills/name',1,1);
        INSERT INTO skill_lineage(project_id,id,skill_id,generation,action,rationale,content_snapshot,created_at)
          VALUES('proj_bk','l','r',1,'create','reason','content',1);
        INSERT INTO skill_usage(project_id,id,skill_id,session_id,detected_at) VALUES('proj_bk','u','r','sess_1',1);
        INSERT INTO digest_extracts(project_id,id,agent_id,tier,content,generated_at)
          VALUES('proj_bk','d','agent_old_backup',1,'digest',1);
        INSERT INTO digest_extract_revisions(project_id,agent_id,tier,content,created_at)
          VALUES('proj_bk','agent_old_backup',1,'digest',1);
        INSERT INTO cortex_instructions(project_id,id,agent_id,content,input_hash,generated_at)
          VALUES('proj_bk','instructions','agent_old_backup','old instructions','hash',1);`);
      source.exec(`INSERT INTO knowledge_release_state(project_id,id,identity_key,namespace,record_id,state,confidence,checked_at,created_at)
        VALUES('proj_bk','old_skill_release','old_skill_release','skill_records','r','released','high',1,1),
              ('proj_bk','old_digest_release','old_digest_release','digest_extracts','d','released','high',1,1),
              ('proj_bk','kept_release','kept_release','sessions','sess_1','released','high',1,1);`);
      const retained = ['projects', 'agents', 'sessions', 'knowledge_release_state'];
      const retired = ['skill_candidates', 'skill_records', 'skill_lineage', 'skill_usage', 'digest_extracts', 'digest_extract_revisions', 'cortex_instructions'];
      const tables = [...retained, ...retired];
      const rows = tables.flatMap((table) => source.query(`SELECT * FROM ${table} WHERE ${table === 'agents' ? "id='agent_old_backup'" : "project_id='proj_bk'"}`).all().map((r) => ({ t: table, r })));
      expect(rows).toHaveLength(tables.length + 2);
      const header = {
        format: BACKUP_FORMAT, deploymentId: await deploymentId(target.db), schemaVersion: 85,
        createdAt: 1, producer: 'pre-v86', counts: Object.fromEntries(tables.map((table) => [table, table === 'knowledge_release_state' ? 3 : 1])),
      };
      const oldArtifact = [header, ...rows].map((row) => JSON.stringify(row)).join('\n') + '\n';
      const expectedSkips = Object.fromEntries(retired.map((table) => [table, { rows: 1, inserted: 0, skipped: 'retired' }]));
      const key = 'backups/pre-v86.jsonl';
      await target.bucket.put(key, new Response(oldArtifact).body);
      target.sqlite.run(`INSERT INTO backups(id,key,created_at,size_bytes,counts_json,schema_version,producer,pinned)
        VALUES('pre-v86',?,1,?,? ,85,'pre-v86',0)`, [key, new TextEncoder().encode(oldArtifact).byteLength, JSON.stringify(header.counts)]);
      expect((await previewRestore(target.db, target.bucket, 'pre-v86'))).toMatchObject({
        tables: { ...expectedSkips, knowledge_release_state: { rows: 2, inserted: 0, skipped: 'retired' } },
        retiredNotice: "This export includes older data this version no longer keeps (generated skills, digests, old instructions). It won't be imported.",
      });
      for (let repeat = 0; repeat < 2; repeat++) {
        const outcome = await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text: oldArtifact, allowForeignLineage: true });
        expect(outcome.tables).toMatchObject({
          ...expectedSkips, knowledge_release_state: { rows: 3, inserted: repeat === 0 ? 1 : 0, skipped: 'retired' },
        });
        expect(target.sqlite.query("SELECT namespace FROM knowledge_release_state WHERE project_id='proj_bk'").all()).toEqual([{ namespace: 'sessions' }]);
        expect(target.sqlite.query(`SELECT project_id FROM projects WHERE project_id='proj_bk'`).all()).toEqual([{ project_id: 'proj_bk' }]);
        expect(target.sqlite.query(`SELECT session_id FROM sessions WHERE project_id='proj_bk'`).all()).toEqual([{ session_id: 'sess_1' }]);
        expect(target.sqlite.query(`SELECT id FROM agents WHERE id='agent_old_backup'`).all()).toEqual([{ id: 'agent_old_backup' }]);
      }
    } finally { source.close(); target.sqlite.close(); }
  });

  it('restores prompt answer outcomes, skips and coded contributor failures', async () => {
    const source = seeded();
    const target = seeded();
    try {
      source.sqlite.query(`INSERT INTO prompt_context_answers
        (project_id, session_id, prompt_id, id, outcome, context_chars, parts, skipped, failures, selection, created_at)
        VALUES ('proj_bk', 'sess_1', 'prompt_1', 'answer_1', 'empty', 0, '[]', '["spores"]', '[{"contributor":"spores","error":"constraint","operation":"record"}]', '{"budgetKept":0}', ?)`).run(source.now);
      source.sqlite.run("INSERT INTO spore_curation_work(project_id,cluster_key,members,decision,reason,decided_at) VALUES('proj_bk','review','[]','keep','Distinct guidance.',1)");
      source.sqlite.run("INSERT INTO spore_curation_receipts(project_id,spore_id,revision,cluster_key) VALUES('proj_bk','reviewed',0,'review')");
      for (const id of ['reviewed', 'unconsidered']) source.sqlite.run("INSERT INTO spores(project_id,id,agent_id,observation_type,content,created_at) VALUES('proj_bk',?,'agent_bk','gotcha','Retain this guidance.',1)", [id]);
      expect(await readCurationCoverage(source.db, 'proj_bk')).toEqual({unconsidered:1,unevaluated:0});
      await consolidateSpores(source.db,{projectId:'proj_bk'},{wisdom:{id:'wisdom-backup',agentId:'agent_bk',sessionId:null,observationType:'wisdom',content:'Combined guidance.',agentLine:'When changing capture, preserve history.',context:null,filePath:null,tags:null,contentHash:null,properties:null,author:null,createdAt:source.now},sources:[{id:'unconsidered',revision:0}],event:{agentId:'agent_bk',author:null,reason:'One situation.',sessionId:null,createdAt:source.now},now:source.now});
      const saved = await createBackup(source.db, source.bucket, { producer: 'test', now: source.now });
      const artifact = (await backupArtifact(source.db, source.bucket, saved.id))!;
      await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text: artifact.text, allowForeignLineage: true });
      expect((await sporeCurationUndo(target.db,{projectId:'proj_bk'},'unconsidered'))!.unit.id).toBe('wisdom-backup');
      expect(await undoSporeCuration(target.db,{projectId:'proj_bk',unitId:'wisdom-backup',actor:'mem_machine_1',now:source.now+1})).toMatchObject({ok:true});
      expect((await getSpore(target.db,{projectId:'proj_bk'},'unconsidered'))!.status).toBe('active');
      expect(target.sqlite.query('SELECT * FROM prompt_context_answers').all())
        .toEqual(source.sqlite.query('SELECT * FROM prompt_context_answers').all());
    } finally { source.sqlite.close(); target.sqlite.close(); }
  });

  it('exports and restores no cached settings confirmation or sent snapshots', async () => {
    const source = seeded();
    const target = seeded();
    try {
      source.sqlite.query(`INSERT INTO members (id, label, created_at) VALUES ('mem_backup_cache', 'Machine owner', 1)`).run();
      source.sqlite.query(`INSERT INTO machine_claims (machine_id, member_id, claimed_at, settings_cached_revision, settings_cached_values, settings_report_order, settings_contract_supported)
        VALUES ('machine_backup_cache', 'mem_backup_cache', 1, 'm1', '{"capture.plan_dirs":["notes"]}', 5, 1)`).run();
      source.sqlite.query(`INSERT INTO machine_settings_snapshots (machine_id, revision, leaves, sent_order)
        VALUES ('machine_backup_cache', 'm1', '{"capture.plan_dirs":["notes"]}', 1)`).run();
      source.sqlite.run("INSERT INTO spore_curation_work(project_id,cluster_key,members,decision,reason,decided_at) VALUES('proj_bk','review','[]','keep','Distinct guidance.',1)");
      source.sqlite.run("INSERT INTO spore_curation_receipts(project_id,spore_id,revision,cluster_key) VALUES('proj_bk','reviewed',0,'review')");
      for (const id of ['reviewed', 'unconsidered']) source.sqlite.run("INSERT INTO spores(project_id,id,agent_id,observation_type,content,created_at) VALUES('proj_bk',?,'agent_bk','gotcha','Retain this guidance.',1)", [id]);
      expect(await readCurationCoverage(source.db, 'proj_bk')).toEqual({unconsidered:1,unevaluated:0});
      const saved = await createBackup(source.db, source.bucket, { producer: 'test', now: source.now });
      const artifact = (await backupArtifact(source.db, source.bucket, saved.id))!;
      const lines = artifact.text.trim().split('\n').map((line) => JSON.parse(line) as { t?: string; r?: Record<string, unknown> });
      const identity = lines.find((line) => line.t === 'machine_claims' && line.r?.machine_id === 'machine_backup_cache')!;
      expect(identity.r).not.toHaveProperty('settings_cached_values');
      expect(identity.r).not.toHaveProperty('settings_cached_revision');
      expect(identity.r).not.toHaveProperty('settings_report_order');
      expect(identity.r).not.toHaveProperty('settings_contract_supported');
      expect(lines.some((line) => line.t === 'machine_settings_snapshots')).toBe(false);
      identity.r = { ...identity.r, settings_cached_revision: 'm1', settings_cached_values: '{"capture.plan_dirs":["notes"]}', settings_report_order: 5, settings_contract_supported: 1 };
      await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text: lines.map((line) => JSON.stringify(line)).join('\n'), allowForeignLineage: true });
      expect(target.sqlite.query(`SELECT settings_cached_revision, settings_cached_values, settings_report_order, settings_contract_supported FROM machine_claims WHERE machine_id = 'machine_backup_cache'`).get())
        .toEqual({ settings_cached_revision: null, settings_cached_values: null, settings_report_order: -1, settings_contract_supported: 0 });
      expect(target.sqlite.query(`SELECT * FROM machine_settings_snapshots WHERE machine_id = 'machine_backup_cache'`).all()).toEqual([]);
    } finally { source.sqlite.close(); target.sqlite.close(); }
  });
});

describe('artifact keys', () => {
  it('keys every artifact by its own id, so same-instant creates never share an object', async () => {
    const { db, bucket, now } = seeded();
    const first = await createBackup(db, bucket, { producer: 'test', now });
    const second = await createBackup(db, bucket, { producer: 'test', now });
    expect(first.key === second.key).toBe(false);
    expect(bucket.objects.has(first.key) && bucket.objects.has(second.key)).toBe(true);
  });
});

describe('create, list, preview', () => {
  it('records the SHA-256 of the exact bytes stored, and catalogues nothing when the store receives other bytes', async () => {
    const { db, bucket, sqlite, now } = seeded();
    const backup = await createBackup(db, bucket, { producer: 'test', now });
    const stored = bucket.objects.get(backup.key)!.bytes;
    expect(backup.sha256).toBe(createHash('sha256').update(stored).digest('hex'));
    expect(sqlite.query('SELECT sha256, size_bytes FROM backups WHERE id = ?').get(backup.id))
      .toEqual({ sha256: backup.sha256, size_bytes: stored.byteLength });
    expect((await listBackupPage(db)).backups.map((row) => row.sha256)).toEqual([backup.sha256]);

    const sameLengthChange = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { const changed = chunk.slice(); changed[0] ^= 1; controller.enqueue(changed); },
    });
    const altering = { ...bucket, put: (key: string, value: ReadableStream | null, options?: { sha256?: string }) =>
      bucket.put(key, value === null ? null : value.pipeThrough(sameLengthChange), options) };
    await expect(createBackup(db, altering, { producer: 'test', now })).rejects.toThrow('SHA-256 checksum');
    expect(sqlite.query('SELECT id FROM backups').all()).toEqual([{ id: backup.id }]);
  });

  it('refuses multibyte records past the byte limit without writing an artifact or index', async () => {
    const { db, bucket, sqlite, now } = seeded();
    sqlite.query(`UPDATE projects SET name = ? WHERE project_id = 'proj_bk'`)
      .run('界'.repeat(Math.ceil(MAX_BACKUP_BYTES / 3)));
    await expect(createBackup(db, bucket, { producer: 'test', now })).rejects.toThrow(BackupAdmissionError);
    expect(bucket.objects.size).toBe(0);
    expect((await listBackupPage(db)).backups).toEqual([]);
    sqlite.close();
  });

  it('counts the serialized rows when a source row disappears after its snapshot is read', async () => {
    const { db, bucket, sqlite, now } = seeded();
    const liveDb = {
      ...db,
      async batch(statements: Parameters<typeof db.batch>[0]) {
        const results = await db.batch(statements);
        if (results.some((one) => one.results.some((row) => 'snapshot_count' in (row as Record<string, unknown>)))) {
          sqlite.query(`DELETE FROM sessions WHERE session_id = 'sess_1'`).run();
        }
        return results;
      },
    };
    const backup = await createBackup(liveDb, bucket, { producer: 'test', now });
    const text = new TextDecoder().decode(bucket.objects.get(backup.key)!.bytes);
    const [header, ...rows] = text.trimEnd().split('\n').map((line) => JSON.parse(line));
    const actual = Object.fromEntries(EXPORT_ORDER.map((table) => [table, rows.filter((row) => row.t === table).length]));
    expect(header.counts).toEqual(actual);
    expect(JSON.parse(backup.counts_json)).toEqual(actual);
    expect(actual.sessions).toBe(1);
    expect(sqlite.query(`SELECT COUNT(*) AS n FROM sessions WHERE session_id = 'sess_1'`).get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it('writes the artifact and its index row, lists it verified, and previews without executing rows', async () => {
    const { db, bucket, now } = seeded();
    const row = await createBackup(db, bucket, { producer: 'test', now });
    expect(row.key.startsWith('backups/')).toBe(true);
    const counts = JSON.parse(row.counts_json) as Record<string, number>;
    expect(counts.projects).toBeGreaterThanOrEqual(1);
    expect(counts.sessions).toBe(1);

    const listed = (await listBackupPage(db)).backups;
    expect(listed.map((l) => ({ id: l.id, state: l.verification.state }))).toEqual([{ id: row.id, state: 'verified' }]);

    const preview = await previewRestore(db, bucket, row.id);
    expect({ foreign: preview!.foreignLineage, sessions: preview!.header.counts.sessions }).toEqual({ foreign: false, sessions: 1 });

    bucket.objects.delete(row.key);
    expect(await verifyBackup(db, bucket, row.id, now + 1)).toEqual({ state: 'failed', checkedAt: now + 1, detail: 'absent' });
    const gone = (await listBackupPage(db)).backups;
    expect(gone[0]!.verification).toEqual({ state: 'failed', checkedAt: now + 1, detail: 'absent' });
  });
});

describe('stored artifact integrity', () => {
  /** The stored bytes with one ASCII field changed, byte length unchanged. */
  const sameLengthChange = (bytes: Uint8Array): Uint8Array => {
    const changed = new TextEncoder().encode(new TextDecoder().decode(bytes).replace('"producer":"test"', '"producer":"TEST"'));
    expect(changed.byteLength).toBe(bytes.byteLength);
    expect(changed).not.toEqual(bytes);
    return changed;
  };

  it('refuses a same-length change to a digest-bearing artifact, recording only the failed check on its row, and reads it again once intact', async () => {
    const { db, bucket, sqlite, now } = seeded();
    const backup = await createBackup(db, bucket, { producer: 'test', now });
    const original = bucket.objects.get(backup.key)!;
    sqlite.query(`DELETE FROM sessions WHERE session_id = 'sess_1'`).run();
    bucket.objects.set(backup.key, { ...original, bytes: sameLengthChange(original.bytes) });

    await expect(previewRestore(db, bucket, backup.id)).rejects.toThrow(BackupIntegrityError);
    await expect(restoreStoredBackup(db, bucket, { authorization: { kind: 'recovery' }, id: backup.id })).rejects.toThrow(`the stored export ${backup.id} does not match the SHA-256 digest recorded when it was created`);
    await expect(backupArtifact(db, bucket, backup.id)).rejects.toThrow(BackupIntegrityError);
    expect(sqlite.query(`SELECT verification_state, verification_detail FROM backups WHERE id = ?`).get(backup.id)).toEqual({ verification_state: 'failed', verification_detail: 'sha256' });
    expect(sqlite.query(`SELECT COUNT(*) AS n FROM sessions`).get()).toEqual({ n: 0 });
    expect(sqlite.query(`SELECT * FROM backup_restore_progress`).all()).toEqual([]);
    expect(bucket.deletes).toEqual([]);
    expect((await listBackupPage(db)).backups.map((row) => ({ id: row.id, sha256: row.sha256 })))
      .toEqual([{ id: backup.id, sha256: backup.sha256 }]);

    bucket.objects.set(backup.key, original);
    const read = await backupArtifact(db, bucket, backup.id);
    expect(createHash('sha256').update(read!.text).digest('hex')).toBe(backup.sha256!);
    expect((await previewRestore(db, bucket, backup.id))!.foreignLineage).toBe(false);
    expect((await restoreStoredBackup(db, bucket, { authorization: { kind: 'recovery' }, id: backup.id }))!.tables.sessions).toEqual({ rows: 1, inserted: 1 });
  });

  it('holds every read to the recorded size, counting delivered bytes rather than the declared size, whether or not the row recorded a digest', async () => {
    const { db, bucket, sqlite, now } = seeded();
    const backup = await createBackup(db, bucket, { producer: 'test', now });
    const original = bucket.objects.get(backup.key)!;
    const sizeRefusal = 'does not match the size recorded when it was created';
    const truncated = original.bytes.slice(0, original.bytes.byteLength - 1);
    bucket.objects.set(backup.key, { ...original, bytes: truncated, size: truncated.byteLength });
    await expect(previewRestore(db, bucket, backup.id)).rejects.toThrow(sizeRefusal);

    const longer = new Uint8Array(original.bytes.byteLength + 4096);
    longer.set(original.bytes);
    for (const declared of [original.size, original.bytes.byteLength - 1]) {
      bucket.objects.set(backup.key, { ...original, bytes: longer.subarray(0, declared === original.size ? longer.byteLength : declared), size: declared });
      await expect(restoreStoredBackup(db, bucket, { authorization: { kind: 'recovery' }, id: backup.id })).rejects.toThrow(sizeRefusal);
    }

    sqlite.query(`UPDATE backups SET sha256 = NULL WHERE id = ?`).run(backup.id);
    bucket.objects.set(backup.key, { ...original, bytes: longer, size: original.size });
    await expect(backupArtifact(db, bucket, backup.id)).rejects.toThrow(sizeRefusal);

    sqlite.query(`UPDATE backups SET size_bytes = ? WHERE id = ?`).run(MAX_BACKUP_BYTES + 1, backup.id);
    await expect(backupArtifact(db, bucket, backup.id)).rejects.toThrow(BackupTooLargeError);
    expect(bucket.deletes).toEqual([]);
  });

  it('reads an artifact whose row recorded no digest after its size check alone, as it did before digests were recorded', async () => {
    const { db, bucket, sqlite, now } = seeded();
    const backup = await createBackup(db, bucket, { producer: 'test', now });
    sqlite.query(`UPDATE backups SET sha256 = NULL WHERE id = ?`).run(backup.id);
    sqlite.query(`DELETE FROM sessions WHERE session_id = 'sess_1'`).run();
    const original = bucket.objects.get(backup.key)!;
    expect((await backupArtifact(db, bucket, backup.id))!.text).toBe(new TextDecoder().decode(original.bytes));
    expect((await previewRestore(db, bucket, backup.id))!.foreignLineage).toBe(false);
    expect((await restoreStoredBackup(db, bucket, { authorization: { kind: 'recovery' }, id: backup.id }))!.tables.sessions).toEqual({ rows: 1, inserted: 1 });
    // No digest exists to hold a same-length change to; the size is the only evidence such a row carries.
    bucket.objects.set(backup.key, { ...original, bytes: sameLengthChange(original.bytes) });
    expect((await previewRestore(db, bucket, backup.id))!.header.producer).toBe('TEST');
  });
});

describe('restore', () => {
  it('round-trips into a foreign store under explicit adoption, is additive with the target winning, and a re-run converges', async () => {
    const source = seeded();
    const backup = await createBackup(source.db, source.bucket, { producer: 'test', now: source.now });
    const artifact = source.bucket.objects.get(backup.key)!;

    const target = sqliteEnv();
    target.bucket.objects.set(backup.key, artifact);
    target.sqlite.query(`INSERT INTO backups (id, key, created_at, size_bytes, counts_json, schema_version, producer, pinned)
        VALUES (?, ?, ?, ?, ?, ?, 'copied', 0)`)
      .run(backup.id, backup.key, backup.created_at, backup.size_bytes, backup.counts_json, backup.schema_version);

    await expect(restoreStoredBackup(target.db, target.bucket, { authorization: { kind: 'recovery' }, id: backup.id })).rejects.toThrow(BackupLineageError);

    // The target's own row under the same key stays as it is: additive, target wins.
    target.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_bk', 'THEIRS', 1)`).run();
    const outcome = await restoreStoredBackup(target.db, target.bucket, { authorization: { kind: 'recovery' }, id: backup.id, allowForeignLineage: true });
    expect(outcome!.tables.sessions).toEqual({ rows: 1, inserted: 1 });
    expect(outcome!.tables.projects!.inserted).toBeLessThan(outcome!.tables.projects!.rows);
    const kept = target.sqlite.query(`SELECT name FROM projects WHERE project_id = 'proj_bk'`).get() as { name: string };
    expect(kept.name).toBe('THEIRS');
    expect((await deploymentId(target.db)) === (await deploymentId(source.db))).toBe(false);

    const again = await restoreStoredBackup(target.db, target.bucket, { authorization: { kind: 'recovery' }, id: backup.id, allowForeignLineage: true });
    expect(Object.values(again!.tables).every((t) => t.inserted === 0)).toBe(true);
  });

  it('refuses a dump from a newer schema, and skips an insertion-ordered table that already holds rows, by name', async () => {
    const source = seeded();
    source.sqlite.query(`INSERT INTO agent_runs (project_id, id, agent_id, status, started_at) VALUES ('proj_bk', 'run_bk', 'agent_bk', 'completed', ?)`).run(source.now);
    source.sqlite.query(`INSERT INTO agent_reports (project_id, run_id, agent_id, action, summary, created_at) VALUES ('proj_bk', 'run_bk', 'agent_bk', 'note', 's', ?)`).run(source.now);
    const backup = await createBackup(source.db, source.bucket, { producer: 'test', now: source.now });

    const artifactText = new TextDecoder().decode(source.bucket.objects.get(backup.key)!.bytes);
    const lines = artifactText.split('\n');
    const header = JSON.parse(lines[0]!) as { schemaVersion: number };
    header.schemaVersion = header.schemaVersion + 1;
    const doctored = [JSON.stringify(header), ...lines.slice(1)].join('\n');
    const doctoredKey = 'backups/doctored.jsonl';
    const doctoredBytes = new TextEncoder().encode(doctored);
    source.bucket.objects.set(doctoredKey, { ...source.bucket.objects.get(backup.key)!, bytes: doctoredBytes, size: doctoredBytes.byteLength });
    source.sqlite.query(`INSERT INTO backups (id, key, created_at, size_bytes, counts_json, schema_version, producer, pinned)
        VALUES ('bk_doctored', ?, 1, ?, '{}', 999, 'test', 0)`).run(doctoredKey, doctoredBytes.byteLength);
    await expect(restoreStoredBackup(source.db, source.bucket, { authorization: { kind: 'recovery' }, id: 'bk_doctored' })).rejects.toThrow(BackupSchemaError);

    // agent_reports already holds a row, so its restore is a named skip, never a silent drop.
    const outcome = await restoreStoredBackup(source.db, source.bucket, { authorization: { kind: 'recovery' }, id: backup.id });
    expect(outcome!.tables.agent_reports!.skipped).toContain('insertion-ordered');
    expect(outcome!.tables.agent_reports!.inserted).toBe(0);
  });
});

describe('retention', () => {
  const DAY = 24 * 60 * 60 * 1000;
  it('prunes through the release owner: the victim\'s object is journaled with its row removed, and the drain deletes it only once the store acknowledges', async () => {
    const { db, bucket, sqlite, now } = seeded();
    await db.prepare(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by)
      VALUES('backup.retention.keep_daily','1',0,'test'),('backup.retention.keep_weekly','1',0,'test')`).run();
    const old = await createBackup(db, bucket, { producer: 'test', now: now - 40 * DAY });
    const fresh = await createBackup(db, bucket, { producer: 'test', now });
    const pruned = await pruneBackups(db, now);
    expect(pruned.state).toBe('pruned');
    if (pruned.state !== 'pruned') throw new Error('backup retention failed');
    expect({ pruned: pruned.pruned, journal: journaled(sqlite), deleted: bucket.deletes }).toEqual({ pruned: 1, journal: [old.key], deleted: [] });
    expect((await listBackupPage(db)).backups.map((l) => l.id)).toEqual([fresh.id]);
    expect((await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs: bucket }, now)).deleted).toBe(1);
    expect({ journal: journaled(sqlite), deleted: bucket.deletes }).toEqual({ journal: [], deleted: [old.key] });

    const again = await createBackup(db, bucket, { producer: 'test', now: now - 40 * DAY });
    expect(await pruneBackups(db, now)).toMatchObject({state:'pruned',pruned:1});
    const failing = { ...bucket, delete: async () => { throw new Error('store outage'); } };
    expect(await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs: failing }, now)).toEqual({ expired: 0, deleted: 0, decided: 0, unacknowledged: 1 });
    expect({ journal: journaled(sqlite), stored: bucket.objects.has(again.key) }).toEqual({ journal: [again.key], stored: true });
  });

  it('pin exempts a row from retention until unpinned', async () => {
    const { db, bucket, now } = seeded();
    await db.prepare(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by)
      VALUES('backup.retention.keep_daily','1',0,'test'),('backup.retention.keep_weekly','1',0,'test')`).run();
    const old = await createBackup(db, bucket, { producer: 'test', now: now - 40 * DAY });
    await createBackup(db, bucket, { producer: 'test', now });
    expect(await setBackupPinned(db, old.id, true)).toBe(true);
    expect(await pruneBackups(db, now)).toMatchObject({state:'pruned',pruned:0});
    expect(await setBackupPinned(db, old.id, false)).toBe(true);
    expect(await pruneBackups(db, now)).toMatchObject({state:'pruned',pruned:1});
  });
});

describe('apply refusals', () => {
  it('names the table when an artifact row cannot be applied, and refuses a column name outside the grammar', async () => {
    const { db, bucket, now } = seeded();
    const header = JSON.stringify({ format: 'myco-backup/1', deploymentId: await deploymentId(db), schemaVersion: 13, createdAt: now, producer: 'test', counts: {} });
    const orphanReport = JSON.stringify({ t: 'agent_reports', r: { project_id: 'proj_bk', run_id: 'run_ghost', agent_id: 'agent_bk', action: 'a', summary: 's', created_at: now } });
    const { BackupApplyError } = await import('@myco-server-worker/core/backup.js');
    await expect(restoreArtifact(db, { authorization: { kind: 'recovery' }, text: `${header}\n${orphanReport}\n` })).rejects.toThrow(BackupApplyError);
    await expect(restoreArtifact(db, { authorization: { kind: 'recovery' }, text: `${header}\n${orphanReport}\n` })).rejects.toThrow(/agent_reports/);

    const crafted = JSON.stringify({ t: 'projects', r: { 'project_id, name) VALUES (1,2); --': 'x' } });
    await expect(restoreArtifact(db, { authorization: { kind: 'recovery' }, text: `${header}\n${crafted}\n` })).rejects.toThrow(/column name outside the store grammar/);
  });
});

describe('spore revision recovery', () => {
  it('restores spore revisions and curation coverage, including older artifacts without consideration receipts', async () => {
    const source = seeded(), target = seeded(), legacy = seeded();
    try {
      source.sqlite.run("INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,revision,created_at) VALUES ('proj_bk','revision','agent_bk','gotcha','superseded','kept',7,1)");
      source.sqlite.run("INSERT INTO spore_curation_work(project_id,cluster_key,members,decision,reason,decided_at) VALUES('proj_bk','review','[]','keep','Distinct guidance.',1)");
      source.sqlite.run("INSERT INTO spore_curation_receipts(project_id,spore_id,revision,cluster_key) VALUES('proj_bk','reviewed',0,'review')");
      for (const id of ['reviewed', 'unconsidered']) source.sqlite.run("INSERT INTO spores(project_id,id,agent_id,observation_type,content,created_at) VALUES('proj_bk',?,'agent_bk','gotcha','Retain this guidance.',1)", [id]);
      expect(await readCurationCoverage(source.db, 'proj_bk')).toEqual({unconsidered:1,unevaluated:0});
      const saved = await createBackup(source.db, source.bucket, { producer: 'test', now: source.now });
      const artifact = (await backupArtifact(source.db, source.bucket, saved.id))!;
      await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text: artifact.text, allowForeignLineage: true });
      expect(target.sqlite.query("SELECT status,content,revision FROM spores WHERE id='revision'").get())
        .toEqual({ status: 'superseded', content: 'kept', revision: 7 });
      expect(await readCurationCoverage(target.db, 'proj_bk')).toEqual({unconsidered:1,unevaluated:0});
      const rows = artifact.text.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.t !== 'spore_curation_considerations');
      delete rows[0].counts.spore_curation_considerations;
      rows[0].schemaVersion = 100;
      for (const row of rows) if (row.t === 'spores') delete row.r.revision;
      await restoreArtifact(legacy.db, { authorization: { kind: 'recovery' }, text: rows.map(row => JSON.stringify(row)).join('\n') + '\n', allowForeignLineage: true });
      expect(legacy.sqlite.query("SELECT status,content,revision FROM spores WHERE id='revision'").get())
        .toEqual({ status: 'superseded', content: 'kept', revision: 0 });
      expect(await readCurationCoverage(legacy.db, 'proj_bk')).toEqual({unconsidered:1,unevaluated:0});
    } finally { source.sqlite.close(); target.sqlite.close(); legacy.sqlite.close(); }
  });
});
