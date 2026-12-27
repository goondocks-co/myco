import { operateServer } from '@myco/upgrade/server-operator.js';
import { operatorState } from '@myco/runtime/operator-state.js';
import { endStatements, feedStatements, newStatementScan } from '@myco-server-worker/db/sql-statements.js';
import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SERVER_SCHEMA_VERSION as TARGET } from '@myco-server-worker/constants.js';
import { MAINTENANCE_CLAIM_KEY, RECOVERY_EXPORT_START_KEY } from '@myco-server-worker/db/meta/write-fence.js';
import { CLOSED_OPERATOR_EXPORT_BOUND_MS, exportStartSql, operatorExportStart } from '@myco-server-worker/db/recovery/export-start.js';
import { recoveryHoldSql } from '@myco-server-worker/db/recovery/holds.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { readDeploymentRecord, writeDeploymentRecord, type CloudflareFetch } from '@myco/server/cloudflare.js';
import { newRunnerBearer } from '@myco/runner/runner-registry.js';
import { cloudflareDeploymentStatus, createCloudflareDeployment, rollbackCloudflareDeployment, updateCloudflareDeployment } from '@myco/server/cloudflare-lifecycle.js';
import type { CommandResult } from '@myco/server/runner.js';
import { VECTOR_METADATA_FIELDS } from '@myco/server/vector-config.js';
import { allocateOwnedFixture } from '../support/owned-fixtures.js';
import { migratedCopy } from '../myco-server/helpers/schema-image.js';
import { schemaSqlite } from '../myco-server/helpers/schema-template.js';
import { envelope, memberHeaders, memberPost, sqliteEnv, uuid } from '../myco-server/helpers/fixtures.js';
import { heldBefore, issueMemberToken } from '../myco-server/helpers/member-token.js';
import { sqliteD1 } from '../myco-server/helpers/d1.js';
import { d1Api } from './helpers/d1-api.js';
import { fakeWranglerRunner, operatorIdentity } from './helpers/wrangler.js';

const { bindingFile } = operatorState('cloudflare');

const START = TARGET - 2;
const OLD = '11111111-2222-4333-8444-555555555555';
const CANDIDATE = '22222222-3333-4444-8555-666666666666';
const POINT = '00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683';
const ACCOUNT = 'a'.repeat(32);
const CALLBACK_AGE_MS = 60_000;
const okay = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
const failed = (stderr: string): CommandResult => ({ code: 1, stdout: '', stderr });
const json = (value: unknown) => okay(JSON.stringify(value));

function rig() {
  const home = allocateOwnedFixture('myco-claim-update-');
  let db = schemaSqlite({ through: START, foreignKeys: false });
  let active = OLD;
  let clock = 0;
  let snapshot: Uint8Array | undefined;
  const log: string[] = [];
  const lines: string[] = [];
  const faults = { claimReply: false, bookmarkReply: false, partialApply: false, activationReply: false, triggersReply: false, lostOwner: false,
    oldWorker: false, noWorker: false, undeclared: false, migrationFailed: false, beforeProbe: undefined as Response | undefined,
    afterProbes: [] as Response[], unanswered: 0,
    /** The statement of a request that stops jobs which fails, counted from the claim; those before it stay. */
    stopFails: undefined as { at: number; always?: boolean } | undefined };
  let probes = 0;
  const during = { point: undefined as (() => void) | undefined, wait: undefined as (() => void) | undefined,
    serving: undefined as (() => Promise<void>) | undefined, activate: undefined as (() => void) | undefined,
    release: undefined as (() => void) | undefined };
  writeDeploymentRecord({
    accountId: ACCOUNT, workerName: 'fixture', databaseName: 'fixture', bucketName: 'fixture-blobs',
    databaseId: OLD, storeId: 'f'.repeat(32), versionId: OLD, url: 'https://fixture.invalid', deployedAt: 'then',
  }, home);
  const schema = () => Number(db.query("SELECT value FROM schema_meta WHERE key='version'").values()[0]?.[0]);
  const claim = (source = db) => source.query('SELECT value FROM schema_meta WHERE key=?').values(MAINTENANCE_CLAIM_KEY)[0]?.[0] as string | undefined;
  const eventRows = (source = db) => source.query('SELECT event_id FROM events').values().flat();
  const runner = fakeWranglerRunner({ async run(_command, args, runOptions) {
    const [product, action] = args.slice(2);
    const reads = product === 'd1' ? args[args.indexOf('--command') + 1]!.startsWith('SELECT') : action === 'status';
    if (faults.unanswered > 0 && reads) { faults.unanswered--; return failed('fetch failed'); }
    if (product === '--version') return okay();
    if (product === 'whoami') return json(operatorIdentity(ACCOUNT));
    if (product === 'd1' && action === 'list') return json([{ name: 'fixture', uuid: OLD }]);
    if (product === 'd1' && action === 'execute') {
      const sql = args[args.indexOf('--command') + 1]!;
      try {
        if (sql.startsWith('DELETE FROM schema_meta') && sql.includes('maintenance_claim')) during.release?.();
        // D1 returns one result envelope per statement in a query request.
        const statements = /^(?:SELECT CASE WHEN|INSERT INTO schema_meta|UPDATE learning_sessions)/.test(sql) ? sql.split(';\n') : [sql];
        if (faults.stopFails !== undefined && statements.length > 1 && !sql.startsWith('SELECT')) {
          const { at, always } = faults.stopFails;
          if (!always) faults.stopFails = undefined;
          const kept = statements.slice(0, sql.startsWith('INSERT') ? at : at - 1);
          for (const statement of kept) db.query(statement).all();
          return failed(`statement ${kept.length + 1} failed`);
        }
        const rows = db.transaction(() => statements.map(statement => ({ success: true, results: db.query(statement).all() })))();
        if (sql.startsWith('INSERT INTO schema_meta (key,value)') && sql.includes('json_object')) {
          log.push(rows[0]!.results.length ? 'claim taken' : 'claim blocked');
          if (faults.claimReply) { faults.claimReply = false; return failed('claim reply lost'); }
        }
        if (sql.startsWith('DELETE FROM schema_meta') && sql.includes('maintenance_claim')) {
          log.push(`release at ${schema()} with ${active}`);
        }
        return json(rows);
      } catch (error) { return failed(String(error)); }
    }
    if (product === 'd1' && action === 'time-travel') {
      log.push('bookmark requested');
      if (faults.bookmarkReply) { faults.bookmarkReply = false; return failed('bookmark reply lost'); }
      during.point?.();
      snapshot = db.serialize();
      return json({ bookmark: POINT });
    }
    if (product === 'd1' && action === 'migrations') {
      log.push('migration sent');
      if (faults.lostOwner) db.run('DELETE FROM schema_meta WHERE key=?', [MAINTENANCE_CLAIM_KEY]);
      if (faults.migrationFailed) return failed('migration SQL refused');
      const root = path.join(runOptions!.cwd!, 'migrations');
      const remaining = fs.readdirSync(root).sort().filter(file => Number.parseInt(file, 10) > schema());
      try {
        for (const file of remaining) {
          const sql = fs.readFileSync(path.join(root, file), 'utf8');
          // One file is one request, applied whole or not at all, as measured on D1. A trigger body holds statements of
          // its own, so a piece runs once SQLite reads it as a complete statement.
          db.transaction(() => {
            const scan = newStatementScan();
            let held = '';
            const execute = (piece: string) => {
              held += piece;
              try { const statement = db.prepare(held); held = ''; statement.all(); }
              catch (error) { if (!String(error).includes('incomplete input')) throw error; }
            };
            feedStatements(scan, sql, 'all', execute);
            endStatements(scan, 'all', execute);
          })();
          if (faults.partialApply) { faults.partialApply = false; return failed('migration connection lost'); }
        }
        return okay();
      } catch (error) { return failed(String(error)); }
    }
    if (product === 'deployments') {
      if (action === 'list') return faults.noWorker && active === OLD ? failed('script_not_found [code: 10007]') : okay(`Version ID: ${active}`);
      if (active === CANDIDATE && during.serving !== undefined) {
        const observe = during.serving;
        during.serving = undefined;
        await observe();
      }
      return json({ versions: [{ version_id: active, percentage: 100 }] });
    }
    if (product === 'versions' && action === 'view') return json({ id: args[4], ...(!faults.undeclared && args[4] === OLD
      ? { annotations: { 'workers/message': `Myco Worker ${JSON.stringify({ schema: START, release: 'fixture', writeFence: true })}` } } : {}) });
    if (product === 'versions' && action === 'upload') { log.push('upload'); return okay(`Worker Version ID: ${CANDIDATE}`); }
    if (product === 'secrets-store') return action === 'secret' && args[4] === 'list' ? failed('List request returned no secrets.') : okay();
    if (product === 'deploy' || (product === 'versions' && action === 'deploy')) {
      log.push('activate');
      active = product === 'deploy' ? CANDIDATE : args[4]!.split('@')[0]!;
      during.activate?.();
      if (faults.activationReply) { faults.activationReply = false; return failed('activation reply lost'); }
      return okay(`Current Version ID: ${active}`);
    }
    if (product === 'rollback') { active = action!; log.push('rollback'); return okay(); }
    if (product === 'triggers') {
      if (faults.triggersReply) { faults.triggersReply = false; return failed('triggers reply lost'); }
      log.push('triggers'); return okay();
    }
    if (product === 'r2') return okay();
    if (product === 'vectorize' && action === 'get') return json({ config: { dimensions: 1536, metric: 'cosine' } });
    if (product === 'vectorize' && action === 'list-metadata-index') {
      return json(VECTOR_METADATA_FIELDS.map(propertyName => ({ propertyName, indexType: propertyName === 'created_at' ? 'number' : 'string' })));
    }
    if (product === 'vectorize' && action.startsWith('list')) return json([]);
    if (product === 'vectorize') return okay();
    if (product === 'secret') return json([]);
    return failed(`unexpected fixture call ${product} ${action}`);
  } });
  const placing = d1Api(() => db);
  const options = {
    placement: placing.operator, accountId: ACCOUNT, mycoHome: home, runner, report: (line: string) => lines.push(line),
    readRetry: { now: () => clock, sleep: async (ms: number) => { clock += ms; } },
    claimRetry: { now: () => clock, sleep: async (ms: number) => { clock += ms; during.wait?.(); } },
    fetchImpl: Object.assign(async () => {
      probes++;
      if (claim() === undefined) return faults.beforeProbe ?? Response.redirect('https://github.com/login/oauth/authorize');
      return faults.afterProbes.shift() ?? (faults.oldWorker ? Response.redirect('https://github.com/login/oauth/authorize')
        : Response.json({ error: 'unavailable' }, { status: 503, headers: { 'retry-after': '30' } }));
    }, { preconnect: () => {} }),
  };
  return { home, options, placing, log, lines, faults, during, schema, claim, eventRows, get clock() { return clock; }, get probes() { return probes; },
    atPoint: () => Database.deserialize(snapshot!), get db() { return db; },
    restore(image = snapshot!) { db.close(); db = Database.deserialize(image); },
    close() { db.close(); } };
}

/** A job from the queue that the runner of `token` holds and keeps renewing. */
function holdJob(f: ReturnType<typeof rig>, token = newRunnerBearer()) {
  const expiresAt = Date.now() + CALLBACK_AGE_MS;
  f.db.run("INSERT OR IGNORE INTO projects(project_id,name,created_at) VALUES('proj_1','fixture',0)");
  f.db.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('fixture','fixture','built-in',1,0)");
  f.db.run("INSERT INTO runners(id,name,created_at) VALUES('rn_fixture','fixture',0)");
  f.db.run(`INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root)
    VALUES('rc_fixture','rn_fixture',?,1,0,?,'rc_fixture')`, [createHash('sha256').update(token).digest('hex'), expiresAt]);
  f.db.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,leased_runner_id,leased_runner_credential_id,lease_expires_at)
    VALUES('proj_1','runner-work','fixture','title-summary','running',1,'rn_fixture','rc_fixture',?)`, [expiresAt]);
  return () => f.db.query("SELECT status,leased_runner_id AS runner FROM agent_runs WHERE id='runner-work'").get();
}
/** Jobs the stages pulled, which hold what their claims reserved, beside one from the queue. */
function holdPulledJobs(f: ReturnType<typeof rig>) {
  const job = holdJob(f);
  const reserved = (attemptId: string, rest: object) => JSON.stringify({ session_id: 'work', learningRetry: { attemptId, failures: 2, eligibleAt: 20, cardFailures: 1, cardRetryAt: 10, revision: 0, turns: [], ...rest } });
  f.db.run("INSERT INTO members(id,label,created_at) VALUES('mem_harness','harness',0)");
  f.db.run(`INSERT INTO learning_sessions(project_id,session_id,init_state,failures,eligible_at,card_failures,card_retry_at) VALUES('proj_1','work','ready',3,900,2,900)`);
  f.db.run("INSERT INTO turn_cards(project_id,session_id,turn_key,created_at,due_at,state) VALUES('proj_1','work','turn',0,900,'pending')");
  f.db.run("INSERT INTO spore_curation_work(project_id,cluster_key,members,due_at,failures,first_started_at,run_id) VALUES('proj_1','group','[]',?,2,5,'curate-spores')", [Date.now() * 2]);
  const { changes, revision } = f.db.query("SELECT c.changes,l.revision FROM turn_cards c JOIN learning_sessions l USING(project_id,session_id)").get() as { changes: number; revision: number };
  for (const task of ['turn-cards', 'extract-curate', 'curate-spores']) {
    const attempt = `attempt-${task}`;
    f.db.run("INSERT INTO member_credentials(id,member_id,machine_id,token_hash,issued_at,expires_at,purpose,lineage_root,lineage_started_at) VALUES(?1,'mem_harness','harness',?1,0,?2,'run',?1,0)", [attempt, Date.now() * 2]);
    f.db.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,dispatched_by,run_context,leased_runner_id,leased_runner_credential_id,lease_expires_at)
      SELECT project_id,?1,agent_id,?1,status,1,?2,?3,leased_runner_id,leased_runner_credential_id,lease_expires_at FROM agent_runs WHERE id='runner-work'`,
    [task, attempt, reserved(attempt, { revision, turns: [{ turnKey: 'turn', changes, dueAt: 7 }] })]);
    f.db.run("INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at) VALUES('proj_1',?,?,'rc_fixture',1)", [task, attempt]);
  }
  const all = (sql: string) => f.db.query(sql).values();
  return () => ({
    job: job(), pulled: all("SELECT DISTINCT status FROM agent_runs WHERE started_at=1").flat(),
    learning: all('SELECT failures,eligible_at,card_failures,card_retry_at FROM learning_sessions').flat(), card: all('SELECT due_at FROM turn_cards').flat(),
    curation: all('SELECT failures,first_started_at FROM spore_curation_work').flat(),
    working: all('SELECT COUNT(*) FROM member_credentials WHERE revoked_at IS NULL').flat(), history: all('SELECT COUNT(*) FROM run_finished').flat(),
  });
}
const RETURNED = { status: 'queued', runner: null }, WORKING = { status: 'running', runner: 'rn_fixture' };

for (const automatic of [false, true]) it(`${automatic ? 'gives running jobs three minutes when it starts by itself, then stops them' : 'stops running jobs at once for a person'}, and leaves them queued when it then fails`, async () => {
  const f = rig();
  try {
    const job = holdJob(f);
    f.during.wait = () => { if (f.clock < 180_000) expect({ job: job(), claim: f.claim() }).toEqual({ job: WORKING, claim: undefined }); };
    // The stop's own answer is lost, and the migration after it is refused.
    f.faults.claimReply = !automatic;
    f.faults.migrationFailed = true;
    await expect(updateCloudflareDeployment({ ...f.options, automatic })).rejects.toThrow('migration');
    expect({ waited: f.clock, job: job() }).toEqual({ waited: automatic ? 180_000 : 0, job: RETURNED });
    expect(f.lines).toContain('1 running job was stopped for this update. It starts again by itself after the update.');
    expect(f.lines.some(line => line.startsWith('Waiting for 1 running job'))).toBe(automatic);
  } finally { f.close(); }
});

it('gives every job back once when the stop fails part way, whichever statement fails, and goes on', async () => {
  for (let at = 1; at <= 8; at++) {
    const f = rig();
    try {
      const jobs = holdPulledJobs(f);
      f.faults.stopFails = { at };
      await updateCloudflareDeployment(f.options);
      expect({ at, schema: f.schema(), claim: f.claim(), ...jobs() }).toEqual({ at, schema: TARGET, claim: undefined, job: RETURNED, pulled: ['skipped'],
        learning: [2, 20, 1, 10], card: [7], curation: [1, 5], working: [0], history: [3] });
      expect(f.lines).toContain('4 running jobs were stopped for this update. They start again by themselves after the update.');
    } finally { f.close(); }
  }
});

it('releases its hold and leaves the jobs running when it cannot stop them, and stops them when it is run again', async () => {
  const f = rig();
  try {
    const jobs = holdPulledJobs(f);
    f.faults.stopFails = { at: 4, always: true };
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('It could not stop 4 running jobs, so the server takes writes again and the work goes on.');
    expect({ claim: f.claim(), schema: f.schema(), ...jobs() }).toMatchObject({ claim: undefined, schema: START, job: WORKING, pulled: ['running'], curation: [2, 5], working: [3], history: [0] });
    expect(f.lines.join()).not.toContain('stopped for this update');
    f.faults.stopFails = undefined;
    await updateCloudflareDeployment(f.options);
    expect({ schema: f.schema(), ...jobs() }).toMatchObject({ schema: TARGET, job: RETURNED, pulled: ['skipped'], learning: [2, 20, 1, 10], curation: [1, 5] });
  } finally { f.close(); }
});

it('waits for a live lease, retains acknowledged capture at the bookmark, and fences requests until the new Worker serves', async () => {
  const f = rig();
  try {
    f.db.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','fixture',0)");
    f.db.run("INSERT INTO members(id,label,created_at) VALUES('mem_machine_1','fixture',0)");
    const env = sqliteEnv({ sqlite: f.db }).serverEnv;
    const server = createServer({ now: Date.now, sourceOf: () => '127.0.0.1', fetchImpl: () => { throw new Error('network forbidden'); } });
    const stamp = (schema: number) => f.db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(schema)]);
    stamp(TARGET);
    const { token, tokenId } = await issueMemberToken(env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    stamp(START);
    const capture = (id: number) => server.handleRequest(memberPost(token, envelope({
      eventId: uuid(id), payload: { promptId: uuid(id + 10), text: 'fixture', origin: 'user' },
    })), env);
    // What the Worker before the update acknowledged.
    f.db.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at)
      VALUES('proj_1',?,'s',?,'prompt','cli','{}','h',1,1)`, [uuid(1), tokenId]);
    const runnerToken = newRunnerBearer();
    holdJob(f, runnerToken);
    f.during.wait = () => {
      expect(f.claim()).toBeUndefined();
      f.db.run("UPDATE agent_runs SET lease_expires_at=1 WHERE id='runner-work'");
    };
    f.during.serving = async () => {
      expect(f.schema()).toBe(TARGET);
      expect(f.claim()).toBeDefined();
      expect((await capture(2)).status).toBe(503);
      const runner = await server.handleRequest(new Request('https://fixture.invalid/worker/claim', {
        method: 'POST', headers: memberHeaders(runnerToken), body: JSON.stringify({ harnesses: [] }),
      }), env);
      expect(runner.status).toBe(503);
    };
    await expect(updateCloudflareDeployment({ ...f.options, automatic: true })).resolves.toMatchObject({ versionId: CANDIDATE });
    const point = f.atPoint();
    try { expect(f.eventRows(point)).toContain(uuid(1)); } finally { point.close(); }
    expect(f.eventRows()).not.toContain(uuid(2));
    expect((await capture(3)).status).toBe(200);
    expect(f.log).toEqual(['upload', 'claim blocked', 'claim taken', 'bookmark requested', 'migration sent',
      'activate', `release at ${TARGET} with ${CANDIDATE}`, 'triggers']);
    expect(f.lines.filter(line => /write hold|Writes are held/.test(line)).map(line => line.slice(0, 26))).toEqual(['Writes are held from here ', 'The write hold is released']);
    expect(f.probes).toBe(0);
  } finally { f.close(); }
});

it('keeps the uploaded candidate and holds no claim when an undeclared fence cannot be verified', async () => {
  const f = rig();
  try {
    f.faults.undeclared = true;
    f.faults.beforeProbe = Response.redirect('https://gate.example.invalid/private');
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('HTTP 302 redirect to https://gate.example.invalid');
    expect(f.claim()).toBeUndefined();
    expect(f.log).not.toContain('claim taken');

    f.faults.beforeProbe = undefined;
    f.faults.afterProbes.push(Response.json({ error: 'unavailable' }, { status: 503, headers: { 'retry-after': '30' } }), new Response(null, { status: 401 }));
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('HTTP 503, then HTTP 401');
    expect(f.claim()).toBeUndefined();
    expect(f.log).not.toContain('bookmark requested');

    await expect(updateCloudflareDeployment(f.options)).resolves.toMatchObject({ versionId: CANDIDATE });
    expect(f.log.filter(entry => entry === 'upload')).toHaveLength(1);
    expect(f.log.filter(entry => entry === 'bookmark requested')).toHaveLength(1);
  } finally { f.close(); }
});

it('reports the active backup export and resumes the same candidate once its closed hold lapses', async () => {
  const f = rig();
  try {
    const hold = uuid(44), job = holdJob(f);
    const reservedAt = Date.now() - CLOSED_OPERATOR_EXPORT_BOUND_MS - CALLBACK_AGE_MS;
    f.db.run(recoveryHoldSql.acquire(hold, reservedAt, 'operator'));
    f.db.query(exportStartSql.reserve).all(operatorExportStart(hold, uuid(45)), hold);
    f.db.run("UPDATE schema_meta SET value = json_set(value, '$.reserved_at', ?) WHERE key = ?", [reservedAt, RECOVERY_EXPORT_START_KEY]);

    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow(`an operator backup since ${new Date(reservedAt).toISOString()}`);
    expect({ claim: f.claim(), job: job() }).toEqual({ claim: undefined, job: WORKING });
    expect(f.log).not.toContain('bookmark requested');

    f.db.run(recoveryHoldSql.releaseOperator(hold, Date.now(), 'abandoned'));
    await expect(updateCloudflareDeployment(f.options)).resolves.toMatchObject({ versionId: CANDIDATE });
    expect(f.log.filter(entry => entry === 'upload')).toHaveLength(1);
    expect(f.log.filter(entry => entry === 'bookmark requested')).toHaveLength(1);
  } finally { f.close(); }
});

it('resumes a lost claim and bookmark answer, a partial migration, and a lost activation response with one candidate and durable point', async () => {
  const f = rig();
  try {
    Object.assign(f.faults, { claimReply: true, bookmarkReply: true, partialApply: true, activationReply: true, triggersReply: true });
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('bookmark is required');
    const foreignHome = allocateOwnedFixture('myco-foreign-update-');
    const { updateReceipts: _receipts, ...copied } = readDeploymentRecord(f.home)!;
    writeDeploymentRecord(copied, foreignHome);
    await expect(updateCloudflareDeployment({ ...f.options, mycoHome: foreignHome })).rejects.toThrow('held by another machine');
    const status = await cloudflareDeploymentStatus(f.options);
    expect(status?.maintenance).toContain('This machine owns the maintenance claim');
    expect(JSON.stringify(status)).not.toContain(JSON.parse(f.claim()!).owner);
    bindingFile.write(f.home, { target: 'cloudflare', origin: 'https://fixture.invalid', worker: 'fixture',
      account: ACCOUNT, database: OLD, databaseName: 'fixture', automaticPickup: true,
      fingerprint: 'bound', generation: 'current', machineId: 'here', memberId: 'owner' });
    await expect(operateServer({ ...f.options, settings: async () => ({}) }, 'manual')).rejects.toThrow('migration connection lost');
    expect(f.schema()).toBe(START + 1);
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('activation reply lost');
    expect(f.claim()).toBeDefined();
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('triggers reply lost');
    expect(f.claim()).toBeUndefined();

    // A database restore to a moment before the release brings the claim back at the target schema: once while this
    // update's last step is still owed, and once after it completed. Update releases it both times.
    const point = f.atPoint();
    const held = f.claim(point)!;
    point.close();
    for (const ending of ['owed', 'completed']) {
      f.db.run('INSERT INTO schema_meta(key,value) VALUES(?,?)', [MAINTENANCE_CLAIM_KEY, held]);
      expect((await cloudflareDeploymentStatus(f.options))?.maintenance, ending).toContain('Run myco server update --target cloudflare.');
      await expect(updateCloudflareDeployment(f.options)).resolves.toMatchObject({ versionId: CANDIDATE });
      expect(f.claim(), ending).toBeUndefined();
    }
    expect(readDeploymentRecord(f.home)?.schemaUpdates?.map(point => point.bookmark)).toEqual([POINT]);
    expect(f.log).toEqual(['upload', 'claim taken', 'bookmark requested', 'bookmark requested', 'migration sent', 'migration sent',
      'activate', `release at ${TARGET} with ${CANDIDATE}`, `release at ${TARGET} with ${CANDIDATE}`, 'triggers', `release at ${TARGET} with ${CANDIDATE}`]);
    f.restore();
    expect(f.claim()).toBeDefined();
    await expect(rollbackCloudflareDeployment(f.options)).resolves.toEqual({ versionId: OLD });
    expect(f.claim()).toBeUndefined();
    expect(f.log.slice(-2)).toEqual(['rollback', `release at ${START} with ${OLD}`]);
  } finally { f.close(); }
});

it('finishes an update whose reads pass unanswered, and names the command that resumes one whose reads stay unanswered', async () => {
  const f = rig();
  try {
    f.during.point = f.during.activate = f.during.release = () => { f.faults.unanswered = 2; };
    await expect(updateCloudflareDeployment(f.options)).resolves.toMatchObject({ versionId: CANDIDATE });
    expect([f.faults.unanswered, f.claim(), f.log.filter(entry => entry === 'activate')]).toEqual([0, undefined, ['activate']]);

    const point = f.atPoint();
    f.db.run('INSERT INTO schema_meta(key,value) VALUES(?,?)', [MAINTENANCE_CLAIM_KEY, f.claim(point)!]);
    point.close();
    f.during.release = () => { f.faults.unanswered = Infinity; };
    const before = f.clock;
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('could not confirm release of the maintenance claim. Run myco server update --target cloudflare.');
    expect(f.clock - before).toBeLessThanOrEqual(60_000);
  } finally { f.close(); }
});

it('leaves D1 unchanged when the migration request meets a released claim', async () => {
  const f = rig();
  try {
    f.faults.lostOwner = true;
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('claim is no longer held');
    expect(f.schema()).toBe(START);
    expect(f.log).not.toContain('activate');
    f.faults.lostOwner = false;
    await expect(updateCloudflareDeployment(f.options)).resolves.toMatchObject({ versionId: CANDIDATE });
    expect(readDeploymentRecord(f.home)?.updateReceipts?.map(receipt => receipt.stage)).toEqual(['abandoned', 'completed']);
    expect(f.log.filter(entry => entry === 'upload')).toHaveLength(1);
  } finally { f.close(); }
});

it('names rollback after a guarded migration refusal and lets capture resume when rollback releases the claim', async () => {
  const f = rig();
  try {
    f.db.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','fixture',0)");
    f.db.run("INSERT INTO members(id,label,created_at) VALUES('mem_machine_1','fixture',0)");
    f.faults.migrationFailed = true;
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('migration SQL refused');
    const output = f.lines.join('\n');
    expect(output).toContain('The Deployment refuses writes until the maintenance claim is released.');
    expect(output).toContain('Run myco server rollback --target cloudflare.');
    expect(output).not.toContain('keeps serving');
    expect((await cloudflareDeploymentStatus(f.options))?.maintenance).toContain('Run myco server rollback --target cloudflare.');
    await expect(rollbackCloudflareDeployment(f.options)).resolves.toEqual({ versionId: OLD });
    expect(f.claim()).toBeUndefined();
    const served = migratedCopy(f.db, START);
    const env = sqliteEnv({ sqlite: served }).serverEnv;
    const { token } = await issueMemberToken(env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const server = createServer({ now: Date.now, sourceOf: () => '127.0.0.1', fetchImpl: () => { throw new Error('network forbidden'); } });
    const capture = memberPost(token, envelope({ eventId: uuid(99), payload: { promptId: uuid(100), text: 'fixture', origin: 'user' } }));
    expect((await server.handleRequest(capture, env)).status).toBe(200);
    served.close();
  } finally { f.close(); }
});

it('keeps the claim if a migration reaches D1 before the rollback release', async () => {
  const f = rig();
  try {
    f.faults.partialApply = true;
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('migration connection lost');
    const migrated = f.db.serialize();
    f.restore();
    f.during.release = () => {
      f.during.release = undefined;
      f.restore(migrated);
    };
    await expect(rollbackCloudflareDeployment(f.options)).rejects.toThrow(`D1 moved from schema ${START} to ${START + 1}`);
    expect(f.claim()).toBeDefined();
    await expect(updateCloudflareDeployment(f.options)).resolves.toMatchObject({ versionId: CANDIDATE });
    expect(f.claim()).toBeUndefined();
  } finally { f.close(); }
});

it('refuses an update whose serving Worker cannot hold writes, with the claim released and the schema untouched', async () => {
  const f = rig();
  try {
    Object.assign(f.faults, { oldWorker: true, undeclared: true });
    for (let run = 1; run <= 2; run++) {
      await expect(updateCloudflareDeployment(f.options)).rejects.toThrow('Update the server with Myco 2.0.0-alpha.42 first');
      expect([f.schema(), f.claim(), f.log.filter(line => line !== 'upload')]).toEqual([START, undefined, Array(run).fill(['claim taken', `release at ${START} with ${OLD}`]).flat()]);
    }
  } finally { f.close(); }
});

it('reports a concurrent schema advance after a Worker-only activation without attempting a rollback', async () => {
  const f = rig();
  try {
    const stamp = (schema: number) => f.db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(schema)]);
    stamp(TARGET);
    f.during.activate = () => { stamp(TARGET + 1); };
    await expect(updateCloudflareDeployment(f.options)).rejects.toThrow(
      `schema is ${TARGET + 1} while Worker ${CANDIDATE} serves schema ${TARGET}. The Deployment refuses writes until a matching Worker serves.`,
    );
    expect(f.log).toEqual(['upload', 'activate']);
    expect(readDeploymentRecord(f.home)?.versionId).toBe(OLD);
  } finally { f.close(); }
});

const placing = (f: ReturnType<typeof rig>) => ({ ...f.placing, options: f.options, get batches() { return f.placing.sent(); },
  record: () => f.db.query('SELECT phase,people,ended_credentials AS ended FROM project_membership_upgrade').get(),
  stage: () => readDeploymentRecord(f.home)?.updateReceipts?.at(-1)?.stage });
async function unplaced(f: ReturnType<typeof rig>) {
  f.db.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','fixture',0)");
  f.db.run("INSERT INTO members(id,label,created_at) VALUES('mem_person','fixture',0)");
  await heldBefore(sqliteD1(f.db), 'mt_before', 'mem_person');
  f.db.run("INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','work','mt_before',1,1)");
  f.db.run("UPDATE project_membership_upgrade SET phase='pending'");
}

it('places everybody before the new Worker serves, whatever the update stopped at', async () => {
  const f = rig();
  try {
    await unplaced(f);
    const p = placing(f), unbegun = { phase: 'pending', people: 0, ended: 0 }, placed = { phase: 'complete', people: 1, ended: 1 };
    p.faults.failAt = 1;
    await expect(updateCloudflareDeployment(p.options)).rejects.toThrow('the machine stopped');
    expect([f.schema(), p.stage(), p.record(), f.log.includes('activate')]).toEqual([TARGET, 'schema-ready', unbegun, false]);
    p.faults.failAt = p.batches + 12;
    await expect(updateCloudflareDeployment(p.options)).rejects.toThrow('the machine stopped');
    expect([p.stage(), p.record(), f.claim() !== undefined]).toEqual(['schema-ready', expect.objectContaining({ phase: 'running' }), true]);
    // The next page commits and its answer is lost: the request is sent again, refused as landed, and the pass goes on.
    p.faults.loseAt = p.batches + 7;
    f.during.activate = () => expect(p.record()).toEqual(placed);
    f.faults.activationReply = true;
    await expect(updateCloudflareDeployment(p.options)).rejects.toThrow('activation reply lost');
    const sent = p.batches;
    await expect(updateCloudflareDeployment(p.options)).resolves.toMatchObject({ versionId: CANDIDATE });
    expect([p.batches, p.stage(), p.record(), f.claim()]).toEqual([sent, 'completed', placed, undefined]);
    expect(f.log).toEqual(['upload', 'claim taken', 'bookmark requested', 'migration sent', 'activate', `release at ${TARGET} with ${CANDIDATE}`, 'triggers']);
  } finally { f.close(); }
}, 60_000);

it.each([['update', updateCloudflareDeployment], ['create', createCloudflareDeployment]] as const)('places everybody before %s starts a Worker over a database none serves', async (_verb, start) => {
  const f = rig();
  try {
    f.faults.noWorker = true;
    await unplaced(f);
    const p = placing(f), started = () => f.log.includes('activate');
    p.faults.failAt = 12;
    await expect(start(p.options)).rejects.toThrow('the machine stopped');
    expect([p.record(), started()]).toEqual([expect.objectContaining({ phase: 'running' }), false]);
    f.during.activate = () => expect(p.record()).toEqual({ phase: 'complete', people: 1, ended: 1 });
    await start(p.options);
    expect([f.db.query('SELECT member_id,project_id FROM project_memberships').values(), started(), f.claim()]).toEqual([[['mem_person', 'proj_1']], true, undefined]);
  } finally { f.close(); }
}, 60_000);

it('starts no Worker over a database at this schema whose people are not placed, and places them by the ordinary update', async () => {
  const f = rig();
  try {
    await updateCloudflareDeployment(f.options);
    await unplaced(f);
    const p = placing(f), begun = f.log.length, other = JSON.stringify({ owner: 'other', operation: 'update', claimed_at: 1 });
    await expect(rollbackCloudflareDeployment({ ...f.options, versionId: CANDIDATE })).rejects.toThrow('not placed in projects yet, so no Worker was started');
    expect([f.log.slice(begun), f.claim()]).toEqual([[], undefined]);
    // Another operation takes the claim while people are being placed.
    const held = f.placing.operator.fetch;
    let sent = 0, own = '';
    const options = { ...f.options, placement: { ...f.placing.operator, fetch: (async (url, init) => {
      if (++sent === 12) {
        own = f.claim()!;
        f.db.run('UPDATE schema_meta SET value=? WHERE key=?', [other, MAINTENANCE_CLAIM_KEY]);
      }
      return held(url, init);
    }) as CloudflareFetch } };
    await expect(updateCloudflareDeployment(options)).rejects.toThrow('D1 no longer holds this update\'s claim');
    expect([p.record(), f.log.slice(begun).includes('activate')]).toEqual([expect.objectContaining({ phase: 'running' }), false]);
    f.db.run('UPDATE schema_meta SET value=? WHERE key=?', [own, MAINTENANCE_CLAIM_KEY]);
    await updateCloudflareDeployment(f.options);
    expect([p.stage(), p.record(), f.claim()]).toEqual(['completed', { phase: 'complete', people: 1, ended: 1 }, undefined]);
  } finally { f.close(); }
}, 60_000);

it('refuses the update where D1 keeps the first write of a batch it refused, and places nobody', async () => {
  const f = rig();
  try {
    await unplaced(f);
    const p = placing(f);
    p.faults.keepsFirst = true;
    await expect(updateCloudflareDeployment(p.options)).rejects.toThrow('D1 kept part of a batch of writes that it refused');
    expect([p.stage(), p.record(), f.log.includes('activate')]).toEqual(['schema-ready', { phase: 'pending', people: 0, ended: 0 }, false]);
    expect(f.db.query("SELECT 1 FROM schema_meta WHERE key='write_batch_proof'").get()).toBeNull();
  } finally { f.close(); }
}, 60_000);
