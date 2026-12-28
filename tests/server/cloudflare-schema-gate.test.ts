import { expect, it } from 'bun:test';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { deploymentRecordPath, readDeploymentRecord, writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { readBudgetStatus } from '@myco-server-worker/db/runs/budget.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { atomicWriteFileSync } from '@myco/utils/atomic-write.js';
import { Database } from 'bun:sqlite';
import { applyCloudflareSchema } from '@myco/server/cloudflare-schema.js';
import { restoreCloudflareDatabase } from '@myco/server/cloudflare-recovery-database.js';
import { THIN_LEARNING_STEPPING_STONE_REQUIRED, THIN_LEARNING_STEPPING_STONE_REMEDY, THIN_LEARNING_UPGRADE_REMEDY } from '@myco-server-worker/db/thin-learning-admission.js';
import { ACCOUNT, BOOKMARK, OLD_WORKER, copySchemaDatabase, fixture } from './fixtures/cloudflare-schema-update.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { migrationFileName } from '@myco-server-worker/db/migrate.js';
import fs from 'node:fs';
import path from 'node:path';

for(const failure of ['empty','error'])it(`publishes the Worker with a visible inactive budget after an unreadable ${failure} preflight and activates on retry`,async()=>{
  await fixture({budgetCountFailure:failure},async({root,home,state,update,calls,reports})=>{
    const file=path.join(root,'schema.sqlite');
    const source=new Database(file);
    source.exec("INSERT INTO fixture_population VALUES(7); INSERT INTO projects(project_id,name,created_at) VALUES('kept','Kept',1); INSERT INTO agents(id,name,source,enabled,created_at) VALUES('fixture','Fixture','built-in',1,1); INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,dispatch_spec) VALUES('kept','waiting','fixture','title-summary','queued',1,'{\"actor\":\"clock\"}')");
    source.close();
    expect((await update()).summary.worker).toBe('applied');
    expect(readDeploymentRecord(home)).toMatchObject({versionId:'22222222-2222-4333-8444-555555555555',schemaUpdates:[{schemaAfter:SERVER_SCHEMA_VERSION,appliedAt:expect.any(String)}]});
    const db=new Database(file);
    try {
      expect(db.query("SELECT value FROM schema_meta WHERE key='version'").get()).toEqual({value:String(SERVER_SCHEMA_VERSION)});
      expect(db.query('SELECT * FROM fixture_population').all()).toEqual([{id:7}]);
      expect(db.query("SELECT status,origin FROM agent_runs WHERE id='waiting'").get()).toEqual({status:'queued',origin:'automatic'});
      expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('idx_attempts_claimed','idx_agent_runs_queue_head')").all()).toEqual([]);
      expect(await readBudgetStatus(sqliteRelationalStore(db),Date.now())).toMatchObject({active:false,reason:expect.stringContaining('preflight')});
      expect(db.query("SELECT value FROM schema_meta WHERE key='budget_enabled_at'").get()).toBeNull();
    }finally{db.close();}
    expect(reports.join('\n')).toContain('Budget governor inactive:');
    fs.writeFileSync(state,JSON.stringify({...JSON.parse(fs.readFileSync(state,'utf8')),budgetCountFailure:null}));
    expect((await update()).summary.worker).toBe('applied');
    const restored=new Database(file);
    try {
      expect(await readBudgetStatus(sqliteRelationalStore(restored),Date.now())).toMatchObject({active:true,reason:null});
      expect(restored.query("SELECT value FROM schema_meta WHERE key='budget_activation_refusal'").get()).toBeNull();
    }finally{restored.close();}
    expect(calls().filter(({args})=>args[0]==='d1'&&args[1]==='migrations')).toHaveLength(1);
  });
}, 90_000);

for (const schema of ['', String(SERVER_SCHEMA_VERSION + 1)]) {
  it(`refuses unreadable or newer live schemas before requesting recovery or changing remote resources (${JSON.stringify(schema)})`, async () => {
    await fixture({ schema }, async ({ home, update, calls }) => {
      const before = readDeploymentRecord(home);
      await expect(update()).rejects.toThrow();
      expect(readDeploymentRecord(home)).toEqual(before);
      expect(calls().some(({ args }) => args.includes('time-travel') || args[0] === 'vectorize' || args[0] === 'deploy')).toBe(false);
    });
  }, 60_000);
}

for (const mode of ['recorded', 'adopted', 'retry'] as const) {
  it(`GATE: recorded create, adopted create and interrupted-create retries admit migrations through the same durable gate (${mode})`, async () => {
    await fixture({ workerBefore: mode === 'adopted' ? null : OLD_WORKER, migrationExit: mode === 'retry' ? 1 : 0 }, async ({ home, create, calls }) => {
      if (mode === 'adopted') fs.rmSync(deploymentRecordPath(home));
      if (mode === 'retry') {
        await expect(create()).rejects.toThrow();
        await expect(create()).rejects.toThrow();
      } else await create();
      const gates = readDeploymentRecord(home)!.schemaUpdates!;
      expect(gates).toHaveLength(mode === 'retry' ? 2 : 1);
      expect(gates[0]).toMatchObject({ bookmark: BOOKMARK, schemaBefore: SERVER_SCHEMA_VERSION - 1, schemaAfter: SERVER_SCHEMA_VERSION });
      const commands = calls().map(({ args }) => args.slice(0, 3).join(' '));
      expect(commands.indexOf('d1 migrations apply')).toBeGreaterThan(commands.indexOf('d1 time-travel info'));
    });
  }, 60_000);
}

it('GATE: interrupted recovery imports and migration resumes record a bookmark before ledger or migration work', async () => {
  await fixture({}, async ({ root, home, runner, state, calls }) => {
    const databasePath = path.join(root, 'source.sqlite');
    // The source predates the session-view tables (step 105), so the resumed migration applies every later step.
    const sourceVersion = 104;
    copySchemaDatabase(sourceVersion, databasePath);
    const source = new Database(databasePath);
    source.exec("INSERT INTO schema_meta VALUES('fixture_note','preserved')"); source.close();
    const destination = path.join(root, 'replacement.sqlite');
    const journal = path.join(root, 'recovery.json');
    const record = readDeploymentRecord(home)!;
    const initial = JSON.parse(fs.readFileSync(state, 'utf8'));
    const saveState = (extra: Record<string, unknown>) => fs.writeFileSync(state, JSON.stringify({ ...initial, destination, schema: String(sourceVersion), ...extra }));
    const restore = (failPersistence = false) => restoreCloudflareDatabase({
      accountId: ACCOUNT, mycoHome: home, configDir: path.join(home, 'server/cloudflare/deploy'), configFile: 'wrangler.deploy.toml',
      databaseName: record.databaseName, databasePath, sourceFingerprint: 'a'.repeat(64), runner,
      record: fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, 'utf8')) : record,
      persist: (next) => {
        if (failPersistence) throw new Error('fixture durable write refused');
        atomicWriteFileSync(journal, JSON.stringify(next), { durable: true });
      },
    });
    fs.mkdirSync(path.join(home, 'server/cloudflare/deploy'), { recursive: true });
    const previous = process.env.FAKE_RECORD;
    process.env.FAKE_RECORD = journal;
    try {
      saveState({ loseImportReply: true });
      await expect(restore()).rejects.toThrow('Cloudflare recovery import failed');
      expect(calls().some(({ args }) => args.includes('time-travel') || args.includes('migrations'))).toBe(false);
      saveState({ bookmarkExit: 1 });
      await expect(restore()).rejects.toThrow('a current D1 Time Travel bookmark is required');
      const imported = fs.readFileSync(destination);
      const atRefusal = calls().length;
      saveState({ bookmarkOutput: '{}' });
      await expect(restore()).rejects.toThrow('a current D1 Time Travel bookmark is required');
      saveState({});
      await expect(restore(true)).rejects.toThrow('could not durably record');
      expect(fs.readFileSync(destination)).toEqual(imported);
      expect(calls().slice(atRefusal).some(({ args }) => args.includes('--file') || args.includes('migrations'))).toBe(false);
      saveState({ migrationExit: 1 });
      await expect(restore()).rejects.toThrow();
      expect(JSON.parse(fs.readFileSync(journal, 'utf8')).schemaUpdates).toHaveLength(1);
      saveState({});
      await expect(restore()).resolves.toEqual({ schemaVersion: SERVER_SCHEMA_VERSION, imported: false });
      expect(JSON.parse(fs.readFileSync(journal, 'utf8')).schemaUpdates).toHaveLength(2);
      const data = new Database(destination, { readonly: true });
      try { expect(data.query("SELECT value FROM schema_meta WHERE key='fixture_note'").get()).toEqual({ value: 'preserved' }); }
      finally { data.close(); }
    } finally { process.env.FAKE_RECORD = previous; }
  });
}, 60_000);

for (const verb of ['update', 'create'] as const) {
  it(`GATE: a failed durable deployment-record write refuses migrations after obtaining the bookmark (${verb})`, async () => {
    await fixture({ persistFail: true }, async (f) => {
      await expect(f[verb]()).rejects.toThrow('could not durably record');
      expect(f.calls().some(({ args }) => args.includes('time-travel'))).toBe(true);
      expect(f.calls().some(({ args }) => args.includes('migrations') || args[0] === 'deploy')).toBe(false);
    });
  });
}

it('GATE: a fresh provisioning receipt cannot exempt a populated database', async () => {
  await fixture({ fresh: true, freshPopulated: true }, async ({ home, create, calls }) => {
    fs.rmSync(deploymentRecordPath(home));
    await expect(create()).rejects.toThrow('the destination is not empty');
    expect(calls().some(({ args }) => args.includes('migrations'))).toBe(false);
  });
});

it('GATE: a populated database stamped zero is refused rather than treated as empty provisioning', async () => {
  await fixture({ fresh: true, freshPopulated: true, schema: '0' }, async ({ home, create, calls }) => {
    fs.rmSync(deploymentRecordPath(home));
    await expect(create()).rejects.toThrow('no valid schema version');
    expect(readDeploymentRecord(home)?.databaseId).toBe(OLD_WORKER);
    expect(calls().some(({ args }) => args.includes('migrations') || ((args[0] === 'vectorize' || args[0] === 'r2') && !args.includes('list')))).toBe(false);
  });
});

it('refuses hosted 94 before a concurrent old-Worker dispatch can prepare', async () => {
  await fixture({ schema: '94' }, async ({ root, home, runner, reports }) => {
    let prepared = false;
    const live = path.join(root, 'schema.sqlite');
    await expect(applyCloudflareSchema({
      accountId: ACCOUNT, mycoHome: home, configDir: root, runner, record: readDeploymentRecord(home)!,
      persist: (record) => writeDeploymentRecord(record, home), report: (line) => reports.push(line),
      prepare: async (record) => {
        prepared = true;
        const db = new Database(live);
        try { db.exec("INSERT INTO projects(project_id,name,created_at) VALUES('race','Race',1); INSERT INTO agents(id,name,source,enabled,created_at) VALUES('race','Race','built-in',1,1); INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,started_at) VALUES('race','late','race','extract-curate','running',1,2)"); }
        finally { db.close(); }
        return record;
      },
    })).rejects.toThrow(THIN_LEARNING_STEPPING_STONE_REQUIRED);
    expect(prepared).toBe(false);
    expect(reports).toEqual([THIN_LEARNING_STEPPING_STONE_REMEDY]);
    const db = new Database(live, { readonly: true });
    try { expect(db.query('SELECT * FROM agent_runs').all()).toEqual([]); }
    finally { db.close(); }
  });
});

it('retains the recovery point and transition after activation', async () => {
  await fixture({}, async ({ home, update, reports }) => {
    await update();
    const saved = readDeploymentRecord(home)!.schemaUpdates!;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ bookmark: BOOKMARK, schemaBefore: SERVER_SCHEMA_VERSION - 1,
      schemaAfter: SERVER_SCHEMA_VERSION, workerVersionBefore: OLD_WORKER });
    expect(Number.isFinite(Date.parse(saved[0]!.recordedAt))).toBe(true);
    expect(reports.join('\n')).toContain(`--bookmark=${BOOKMARK}`);
    expect(reports.join('\n')).toContain(`CLOUDFLARE_ACCOUNT_ID='${ACCOUNT}' npx --no-install wrangler d1 time-travel restore 'myco-server'`);
    expect(reports.join('\n')).toContain(`--version='${OLD_WORKER}'`);
    expect(reports.join('\n')).toContain('code depends on the new schema');
    expect(reports.join('\n')).not.toContain('Schema 83 rollback');
  });
}, 60_000);

for (const [failure, overrides] of [
  ['failed', { bookmarkExit: 1 }],
  ['invalid characters', { bookmarkOutput: JSON.stringify({ bookmark: `${BOOKMARK}; echo invalid` }) }],
] as const) it(`GATE: ${failure} bookmarks leave deployment data and remote resources unchanged`, async () => {
  await fixture(overrides, async ({ home, update, calls }) => {
    const before = fs.readFileSync(deploymentRecordPath(home), 'utf8');
    await expect(update()).rejects.toThrow('a current D1 Time Travel bookmark is required');
    expect(fs.readFileSync(deploymentRecordPath(home), 'utf8')).toBe(before);
    expect(calls().every(({ args }) => args[0] === '--version' || args[0] === 'whoami'
      || (args[0] === 'deployments' && args[1] === 'list')
      || (args[0] === 'd1' && ['execute', 'time-travel'].includes(args[1]!)))).toBe(true);
  });
});

it('retains recovery history when migrations fail and when an update is retried', async () => {
  await fixture({ migrationExit: 1 }, async ({ home, state, update, calls }) => {
    const db = new Database(JSON.parse(fs.readFileSync(state, 'utf8')).schemaDatabase);
    try { db.exec("DELETE FROM schema_meta WHERE key IN ('learning_paused_at','learning_resumed_at')"); }
    finally { db.close(); }
    await expect(update()).rejects.toThrow('exited 1');
    expect(readDeploymentRecord(home)!.versionId).toBe(OLD_WORKER);
    expect(readDeploymentRecord(home)!.schemaUpdates).toHaveLength(1);
    await expect(update()).rejects.toThrow();
    expect(readDeploymentRecord(home)!.schemaUpdates).toHaveLength(2);
    expect(calls().some(({ args }) => args[0] === 'deploy')).toBe(false);
  });
});

/** One case per outcome: before the stepping stone, each undrained status after it, and a drained catalogue. */
const ADMISSION_CASES = [[101, 'running'], [102, 'pending'], [103, 'completed']] as const;

for (const [from, status] of ADMISSION_CASES) it(`admits or refuses hosted ${from} activation before any schema step with ${status} extraction`, async () => {
  await fixture({schema:String(from)}, async ({ root, home, update, calls, reports }) => {
    if (status === 'pending') writeDeploymentRecord({...readDeploymentRecord(home)!,schemaUpdates:[{
      bookmark:BOOKMARK,schemaBefore:from-1,schemaAfter:from,recordedAt:new Date(0).toISOString(),workerVersionBefore:OLD_WORKER,
    }]},home);
    const recordBefore = readDeploymentRecord(home)!;
    const db = new Database(path.join(root, 'schema.sqlite'));
    try {
      db.exec("INSERT INTO projects(project_id,name,created_at) VALUES('thin','Thin',1); INSERT INTO agents(id,name,source,enabled,created_at) VALUES('thin','Thin','built-in',1,1)");
      db.query("INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,started_at) VALUES('thin','held','thin','extract-curate',?,1,2)").run(status);
    } finally { db.close(); }
    if (from >= 102 && status === 'completed') {
      expect((await update()).summary.worker).toBe('applied');
      return;
    }
    await expect(update()).rejects.toThrow(from < 102 ? THIN_LEARNING_STEPPING_STONE_REQUIRED : 'thin_learning_not_drained');
    expect(readDeploymentRecord(home)!.versionId).toBe(OLD_WORKER);
    expect(readDeploymentRecord(home)).toEqual(recordBefore);
    expect(readDeploymentRecord(home)!.schemaUpdates).toEqual(recordBefore.schemaUpdates);
    expect(calls().some(({ args }) => args.includes('time-travel'))).toBe(false);
    expect(calls().some(({ args }) => args[0] === 'deploy')).toBe(false);
    expect(calls().some(({ args }) => args.includes('migrations'))).toBe(false);
    expect(reports.filter(line => line === (from < 102 ? THIN_LEARNING_STEPPING_STONE_REMEDY : THIN_LEARNING_UPGRADE_REMEDY))).toHaveLength(1);
    expect(reports.join('\n')).not.toMatch(/D1 Time Travel bookmark recorded|Database rollback:|Roll back the Worker|Schema 83 rollback|Confirm the restore prompt/);
    const held = new Database(path.join(root, 'schema.sqlite'));
    try {
      expect(held.query("SELECT value FROM schema_meta WHERE key='version'").get()).toEqual({ value: String(from) });
      expect(held.query("SELECT status FROM agent_runs WHERE id='held'").get()).toEqual({ status });
    } finally { held.close(); }
  });
});

const T = SERVER_SCHEMA_VERSION;
it('after two stopped updates against one Worker, recommends the bookmark at the schema that Worker serves', async () => {
  const second = '00000086-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683';
  const repeated = Array.from({ length: 5 }, () => ({ at: T - 1 }));
  await fixture({ schema: String(T - 3), liveSchema: true, overloadAt: repeated }, async ({ home, state, update, reports }) => {
    const file = migrationFileName(SCHEMA_STEPS.find((step) => step.version === T - 1)!);
    await expect(update()).rejects.toThrow(`migration ${file} failed twice`);
    const saved = JSON.parse(fs.readFileSync(state, 'utf8'));
    fs.writeFileSync(state, JSON.stringify({ ...saved, schema: String(T - 2), expectedBookmark: second, bookmarkOutput: JSON.stringify({ bookmark: second }) }));
    const firstRun = reports.length;
    await expect(update()).rejects.toThrow(`migration ${file} failed twice`);
    expect(readDeploymentRecord(home)!.schemaUpdates).toMatchObject([
      { bookmark: BOOKMARK, schemaBefore: T - 3, workerVersionBefore: OLD_WORKER },
      { bookmark: second, schemaBefore: T - 2, workerVersionBefore: OLD_WORKER },
    ]);
    const text = reports.slice(firstRun).join('\n');
    expect(text).toContain(`It serves schema ${T - 3} only, so it refuses requests while the live schema is ${T - 2}.`);
    expect(text).toContain(`To put the database back on schema ${T - 3}, which the old Worker serves, restore bookmark ${BOOKMARK}`);
    expect(text).toContain(`This update's own recovery point, bookmark ${second}, returns the database to schema ${T - 2}, which the old Worker does not serve`);
    expect(text).not.toContain(`schema ${T - 3}, which the old Worker serves, restore bookmark ${second}`);
  });
});
