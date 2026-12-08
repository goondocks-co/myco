import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCHEMA_STEPS } from '../../packages/myco-server/src/db/schema.js';
import { migrationFileName } from '../../packages/myco-server/src/db/migrate.js';
import { SERVER_SCHEMA_VERSION } from '../../packages/myco-server/src/constants.js';
import { restoreCloudflareDatabase } from '@myco/server/cloudflare-recovery-database.js';
import { atomicWriteFileSync } from '@myco/utils/atomic-write.js';
import type { DeploymentRecord } from '@myco/server/cloudflare.js';
import type { CommandRunner } from '@myco/server/runner.js';
import { seedRecoveryBudget, assertRecoveryBudget } from './budget-recovery-fixture.js';
import { schemaSqlite } from '../myco-server/helpers/schema-template.js';
import { runStatements } from './helpers/sql-statements.js';

function fixture(priced=false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-hosted-import-'));
  const databasePath = path.join(root, 'source.sqlite');
  // A priced source holds the current schema; any other is one step behind it, so recovery migrates what it imports.
  if (priced) {
    const current = schemaSqlite({ foreignKeys: false });
    try { fs.writeFileSync(databasePath, current.serialize()); } finally { current.close(); }
  }
  const source = new Database(databasePath);
  const destination = new Database(':memory:');
  if (!priced) for (const step of SCHEMA_STEPS.filter((step) => step.version < SERVER_SCHEMA_VERSION)) source.exec(step.statements.join(';\n'));
  const now=Date.now();
  seedRecoveryBudget(source,priced,now);
  source.exec("INSERT INTO schema_meta(key,value) VALUES('fixture_note','durable knowledge')");
  source.close();
  let loseImportReply = false;
  let refusePart: number | undefined;
  const sentParts: number[] = [];
  let mutations = 0;
  const runner: CommandRunner = { async run(_command, args, options) {
    expect(options?.env?.CLOUDFLARE_ACCOUNT_ID).toBe('fixture-account');
    if (args.includes('--command')) {
      const sql = args[args.indexOf('--command') + 1]!;
      return { code: 0, stdout: JSON.stringify([{ success: true, results: destination.query(sql).all() }]), stderr: '' };
    }
    if (args.includes('time-travel')) return { code: 0, stdout: JSON.stringify({ bookmark: '00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683' }), stderr: '' };
    mutations++;
    if (args.includes('--file')) {
      const file = args[args.indexOf('--file') + 1]!;
      const part = Number(/snapshot-(\d+)\.sql$/.exec(file)?.[1] ?? 0);
      if (part > 0) sentParts.push(part);
      if (part === refusePart) { refusePart = undefined; return { code: 1, stdout: '', stderr: '✘ [ERROR] D1 DB is overloaded. Requests queued for too long. [code: 7429]' }; }
      const sql = fs.readFileSync(file, 'utf8');
      destination.transaction(() => runStatements(destination, sql))();
      if (loseImportReply) { loseImportReply = false; throw new Error('private SQL from interrupted provider response'); }
    } else if (args.includes('migrations')) {
      for (const step of SCHEMA_STEPS) {
        const name = migrationFileName(step);
        if (destination.query('SELECT 1 FROM d1_migrations WHERE name=?').get(name) !== null) continue;
        destination.transaction(() => {
          destination.exec(step.statements.join(';\n'));
          destination.query('INSERT INTO d1_migrations(name) VALUES(?)').run(name);
        })();
      }
    } else throw new Error(`unexpected command ${args.join(' ')}`);
    return { code: 0, stdout: '', stderr: '' };
  } };
  const record: DeploymentRecord = { accountId: 'fixture-account', databaseName: 'fixture-only',
    workerName: 'fixture', bucketName: 'fixture', versionId: null, deployedAt: 'fixture' };
  return {
    root, destination, now,
    options: { mycoHome: root, record, persist: (next: DeploymentRecord) => atomicWriteFileSync(path.join(root, 'journal.json'), JSON.stringify(next), { durable: true }), accountId: 'fixture-account', databaseName: 'fixture-only', configDir: root, databasePath, sourceFingerprint: 'a'.repeat(64), runner },
    interrupt: () => { loseImportReply = true; },
    refuse: (part: number) => { refusePart = part; },
    sentParts,
    mutations: () => mutations,
    cleanup: () => { destination.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

it('resumes a persisted import after a lost reply and migrates once while retaining source data', async () => {
  const f = fixture();
  try {
    const sourceBytes = fs.readFileSync(f.options.databasePath);
    f.interrupt();
    await expect(restoreCloudflareDatabase(f.options)).rejects.toThrow('Cloudflare recovery import did not finish');
    expect(fs.readdirSync(f.root)).toEqual(['source.sqlite']);
    expect(await restoreCloudflareDatabase(f.options)).toEqual({ schemaVersion: SERVER_SCHEMA_VERSION, imported: false });
    await assertRecoveryBudget(f.destination,false,f.now);
    expect(f.destination.query("SELECT value FROM schema_meta WHERE key='fixture_note'").get()).toEqual({ value: 'durable knowledge' });
    expect(f.destination.query('SELECT count(*) AS count FROM d1_migrations').get()).toEqual({ count: SCHEMA_STEPS.length });
    expect(await restoreCloudflareDatabase(f.options)).toEqual({ schemaVersion: SERVER_SCHEMA_VERSION, imported: false });
    expect(f.destination.query('SELECT count(*) AS count FROM d1_migrations').get()).toEqual({ count: SCHEMA_STEPS.length });
    expect(fs.readFileSync(f.options.databasePath)).toEqual(sourceBytes);
  } finally { f.cleanup(); }
});

it('reports the parts before the first upload and, after a refused part, sends only the parts the destination does not record', async () => {
  const f = fixture(true);
  try {
    const reports: string[] = [];
    const options = { ...f.options, partBytes: 1, report: (line: string) => { reports.push(line); } };
    f.refuse(3);
    await expect(restoreCloudflareDatabase(options)).rejects.toThrow('Cloudflare recovery import failed (exit 1)');
    const count = Number(/in (\d+) parts/.exec(reports[0]!)?.[1]);
    expect(count).toBeGreaterThan(4);
    expect(reports[0]).toMatch(/^Importing \d+ tables and \d+ rows into the replacement database: .+ of SQL in \d+ parts, the largest .+ \(Cloudflare accepts up to 5 GB a part\)$/);
    expect(f.sentParts.splice(0)).toEqual([1, 2, 3]);
    await restoreCloudflareDatabase(options);
    expect(f.sentParts).toEqual(Array.from({ length: count - 2 }, (_, index) => index + 3));
    expect(reports).toContain(`The replacement database already holds parts 1 to 2 of ${count}; sending parts 3 to ${count}`);
    await assertRecoveryBudget(f.destination, true, f.now);
    expect(f.destination.query("SELECT name FROM sqlite_master WHERE name GLOB '__myco_recovery_*'").all()).toEqual([]);
  } finally { f.cleanup(); }
});

it('retains priced attempts through hosted full recovery and idempotent completion',async()=>{
  const f=fixture(true);
  try {
    const before=fs.readFileSync(f.options.databasePath);
    await restoreCloudflareDatabase(f.options);
    await assertRecoveryBudget(f.destination,true,f.now);
    await restoreCloudflareDatabase(f.options);
    await assertRecoveryBudget(f.destination,true,f.now);
    expect(fs.readFileSync(f.options.databasePath)).toEqual(before);
  }finally{f.cleanup();}
});

it('refuses an unrelated or incomplete destination before any mutation', async () => {
  const f = fixture();
  try {
    f.destination.exec('CREATE TABLE unrelated(id INTEGER)');
    await expect(restoreCloudflareDatabase(f.options)).rejects.toThrow('empty destination');
    for (const step of SCHEMA_STEPS.filter((step) => step.version <= 36)) f.destination.exec(step.statements.join(';\n'));
    await expect(restoreCloudflareDatabase(f.options)).rejects.toThrow('no matching completed recovery import');
    expect(f.mutations()).toBe(0);
  } finally { f.cleanup(); }
});

it('recovers current learning work without requiring a retired pause marker', async () => {
  const f = fixture(true);
  try {
    const source = new Database(f.options.databasePath);
    try {
      source.exec("INSERT INTO projects(project_id,name,created_at) VALUES('thin','Thin',1); INSERT INTO agents(id,name,source,enabled,created_at) VALUES('thin','Thin','built-in',1,1)");
      source.exec("INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at) VALUES('thin','held','thin','extract-curate','running',1)");
    } finally { source.close(); }
    const before = fs.readFileSync(f.options.databasePath);
    await expect(restoreCloudflareDatabase(f.options)).resolves.toEqual({ schemaVersion: SERVER_SCHEMA_VERSION, imported: true });
    expect(f.destination.query("SELECT key FROM schema_meta WHERE key='learning_paused_at'").get()).toBeNull();
    expect(f.destination.query("SELECT status FROM agent_runs WHERE id='held'").get()).toEqual({ status: 'running' });
    expect(fs.readFileSync(f.options.databasePath)).toEqual(before);
  } finally { f.cleanup(); }
});
