import { spawnSync } from 'node:child_process';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import type { Database } from 'bun:sqlite';
import { expect, it, setSystemTime } from 'bun:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  acceptServerUpdateSql, reportServerUpdateSql, bindOperatorSql, operatorSnapshotSql, personRequest, renderOperatorSql, REQUEST_SCHEMA, SERVER_UPDATE_PROTOCOL, type Observation,
} from '@goondocks/myco-shared/server-update';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { migrationFileAfter } from '@goondocks/myco-server/hosted';
import { runnerRelease, shellBinary, withoutRunnerContact } from '../helpers/runner-update.js';
import { runnerProgramVersion } from '@myco/runner/program.js';
import { createRunnerUpdateController, outsideRunnerUpdate, withRunnerUpdateState } from '@myco/runner/update.js';
import { workerServiceSpec } from '@myco/runner/service.js';
import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { run as loginMember } from '@myco/cli/login.js';
import { fetchMycoReleases } from '@myco/upgrade/release-resolver.js';
import { kickOperator, kickTarget } from '@myco/upgrade/operator-kick.js';
import { createHostedServer, operatorCommand } from '@myco/cli/server-operator.js';
import { cloudflareClaimedMigrationLocation } from '@myco/server/cloudflare-stage.js';
import { operatorAccess, operatorTarget } from '@myco/server/cloudflare-operator.js';
import { withCloudflareOperation } from '@myco/server/cloudflare-operation.js';
import { operatorFor } from '@myco/upgrade/operator-target.js';
import { rollbackServer, settleAttempt } from '@myco/upgrade/server-program.js';
import { readDeploymentRecord, writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { deploySource, operateServer } from '@myco/upgrade/server-operator.js';
import { operatorState } from '@myco/runtime/operator-state.js';
import { getPluginVersion, setPluginVersion } from '@myco/version.js';
import { allocateOwnedFixture } from '../support/owned-fixtures.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { envelope, memberPost, sqliteEnv, uuid } from '../myco-server/helpers/fixtures.js';
import { schemaSqlite } from '../myco-server/helpers/schema-template.js';
import { budgetD1Database } from './helpers/budget-d1.js';
import { account, candidate, old, origin, provider, published, release } from './helpers/operator-program.js';

const { attemptFile, operatorRecovery, bindingFile, operatorProgram, operatorNotice, operatorKick } = operatorState('cloudflare');

/** The wait behind the runner's own update, on a clock that has already run out. */
const noWait = () => { let clock = 0; return { now: () => { clock += 3_600_000; return clock; }, sleep: async () => {}, say: () => {} }; };

function fixtureOptions(root: string, home: string, db: Database) {
  writeDeploymentRecord({ workerName: 'fixture', accountId: account, url: origin, versionId: old, deployedAt: 'then',
    databaseName: 'fixture', databaseId: old, bucketName: 'fixture', storeId: 'f'.repeat(32) }, home);
  writeDeploymentMembership({ serverUrl: origin, machineId: path.basename(home), memberId: 'operator',
    token: 'A'.repeat(43), joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  return { ...provider(root, home, db), setAutomatic: async () => {}, ask: async (question: string) => question.startsWith('Should') ? 'y' : 'n',
    ...published(root) };
}

it('keeps capture writable for code-only updates and resumes accepted work only with local evidence', async () => {
  const root = allocateOwnedFixture('settlement-');
  const previous = getPluginVersion();
  setPluginVersion(release);
  process.env.CLOUDFLARE_API_TOKEN = 'fixture';
  try {
    // Server, local journal, receipt, traffic, outcome, remaining journal, settled receipt, stored result.
    for (const [state, journal, stage, traffic, outcome, kept, settled, result] of [
      ['code only', true, undefined, old, 'stop', false, true, 'updated'],
      ['preparation', true, undefined, old, 'permission denied', false, true, 'failed'],
      ['upload', true, undefined, old, 'during upload', false, true, 'failed'],
      ['migration', true, undefined, old, 'migration SQL refused', false, true, 'failed'],
      ['triggers', true, undefined, old, 'during triggers', true, false, 'recovery_needed'],
      ['accepted', false, 'failed', old, 'stop', false, true, 'failed'],
      ['accepted', true, 'abandoned', old, 'stop', false, true, 'abandoned'],
      ['accepted', false, 'completed', candidate, 'resume', true, false, null],
      ['accepted', true, 'rollback-serving', old, 'rollback', true, false, null],
      ['accepted', false, 'uploaded', old, 'resume', true, false, null],
      ['accepted', true, undefined, old, 'resume', true, false, null],
      ['accepted', false, undefined, old, 'Machine here', false, false, null],
      ['accepted', false, undefined, candidate, 'Machine here', false, false, null],
      ['different attempt', true, 'prepared', old, 'Machine here', true, false, null],
      ['another generation', true, 'prepared', old, 'Machine here', false, true, null],
      ['pending', true, undefined, old, 'resume', true, false, null],
      ['rebound', true, 'abandoned', old, 'continue', false, true, 'abandoned'],
      ['empty', false, 'completed', old, 'continue', false, true, null],
      ['changed target', true, undefined, old, 'no longer matches', true, false, null],
    ] as const) {
      const home = fs.mkdtempSync(path.join(root, 'home-'));
      const db = traffic === candidate ? budgetD1Database(path.join(home, 'database')) : schemaSqlite();
      try {
        const options = fixtureOptions(home, home, db);
        const record = readDeploymentRecord(home)!;
        const owner = { ...operatorTarget(record), memberId: 'operator', machineId: 'here', fingerprint: 'bound',
          servingVersion: old, servingRelease: '2.0.0', automaticPickup: true };
        const bind = () => db.run(renderOperatorSql(bindOperatorSql(owner, Date.now(), observe().generation ? observe() : null)));
        const observe = () => db.query<Observation, []>(renderOperatorSql(operatorSnapshotSql())).get()!;
        bind();
        const binding = { ...owner, generation: observe().generation };
        bindingFile.write(home, binding);
        const id = 'request', attempt = randomUUID(), channel = 'stable';
        const job = { ...binding, v: 1 as const, id, attempt, channel, protocol: SERVER_UPDATE_PROTOCOL, release,
          program: operatorProgram(home, release), digest: 'missing' } as const;
        if (journal) attemptFile.write(home, job);
        if (state === 'another generation') bind();
        if (state !== 'empty') db.run(renderOperatorSql(personRequest(observe(), { release, channel }, id, Date.now(), owner.memberId)));
        if (state !== 'empty' && state !== 'pending') {
          db.run(renderOperatorSql(acceptServerUpdateSql({ ...job, ...observe(),
            attempt: state === 'different attempt' ? randomUUID() : attempt }, Date.now())!));
          if (state === 'rebound') {
            db.run(renderOperatorSql(reportServerUpdateSql(job, { result: 'abandoned', reason: 'abandoned' }, Date.now())));
            bind();
          }
        }
        if (stage) record.updateReceipts = [{ stage, requestId: id, owner: attempt, generation: job.generation, operation: 'update',
          release, candidate, predecessor: old, databaseId: old, start: SERVER_SCHEMA_VERSION, target: SERVER_SCHEMA_VERSION,
          deploymentId: db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='deployment_id'").get()!.value }];
        if (state === 'changed target') record.url = 'https://changed.invalid';
        writeDeploymentRecord(record, home);
        if (traffic === candidate) fs.writeFileSync(path.join(home, 'switched'), '');
        if (state === 'preparation') fs.writeFileSync(path.join(home, 'denied'), 'vectorize');
        if (state === 'code only') {
          db.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','fixture',0)");
          db.run("INSERT INTO members(id,label,created_at) VALUES('mem_machine_1','fixture',0)");
          const env = sqliteEnv({ sqlite: db }).serverEnv;
          const server = createServer({ now: Date.now, sourceOf: () => '127.0.0.1', fetchImpl: () => { throw new Error('network forbidden'); } });
          const { token } = await issueMemberToken(env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
          const runner = options.runner;
          options.runner = { async run(command, args, where) {
            const answer = await runner.run(command, args, where);
            await options.settings();
            if (args[2] === 'versions' && (args[3] === 'upload' || args[3] === 'deploy')) {
              const id = args[3] === 'upload' ? 1 : 2;
              const response = await server.handleRequest(memberPost(token, envelope({
                eventId: uuid(id), payload: { promptId: uuid(id + 10), text: 'fixture', origin: 'user' },
              })), env);
              expect(response.status).toBe(200);
            }
            return answer;
          } };
        }
        if (stage === 'completed' && state === 'accepted') {
          const kicks: string[] = [];
          kickOperator(home, 'contact', origin, (_cmd, args) => { kicks.push(args.at(-3)!); return { started: true, pid: process.pid }; });
          expect(kicks).toEqual(['recover']);
        }
        const failure = state === 'preparation' || state === 'upload' || state === 'migration' || state === 'triggers';
        if (state === 'migration') db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION - 1)]);
        const settle = () => {
          if (failure) fs.writeFileSync(path.join(home, state), '');
          return withCloudflareOperation(home, () => settleAttempt(operatorFor(options), options, failure || state === 'code only' ? 'apply' : 'recover'))
            .then(value => !value.stop ? 'continue' : value.job ? 'resume' : 'stop', error => String(error));
        };
        const answer = await settle();
        expect(answer).toContain(outcome);
        if (state === 'code only') expect(db.query('SELECT event_id FROM events').values().flat()).toEqual(expect.arrayContaining([uuid(1), uuid(2)]));
        expect(!!attemptFile.read(home)).toBe(kept);
        expect(!!readDeploymentRecord(home)?.updateReceipts?.[0]?.settled).toBe(settled);
        expect(db.query<{ result: string | null }, []>('SELECT result FROM server_update_requests').get()?.result ?? null).toBe(result);
        if (state === 'accepted' && !journal && !stage && traffic === candidate) {
          await expect(createHostedServer(options)).rejects.toThrow('myco server update');
          await expect(operateServer({ ...options, ask: async () => 'n' }, 'manual')).rejects.toThrow('Machine here');
          await operateServer({ ...options, ask: async () => 'yes', releases: async () => (await options.releases()).slice(0, 1) }, 'manual');
          expect(db.query('SELECT result FROM server_update_requests ORDER BY rowid').values()).toEqual([['abandoned'], ['no_update']]);
          expect(observe().servingVersion).toBe(candidate);
        }
        if (process.platform !== 'win32' && stage === 'completed' && state === 'accepted') {
          // Only the staged release can make the authenticated read.
          await operateServer({ ...options, settings: async () => { throw new Error('protocol_version_unsupported'); } }, 'recover');
          expect(db.query("SELECT result FROM server_update_requests").get()).toEqual({ result: 'updated' });
          expect(readDeploymentRecord(home)?.updateReceipts?.at(-1)).toMatchObject({ stage: 'completed', settled: true });
        }
        if (failure) {
          const kicks: string[] = [];
          const kick = () => kickOperator(home, 'recover', origin, (_cmd, args) => {
            kicks.push(args.at(-3)!);
            return { started: true, pid: process.pid };
          });
          const advance = () => setSystemTime(Date.now() + 31 * 60_000);
          if (state === 'triggers') {
            const errors: string[] = [];
            expect(await loginMember([origin], { mycoHome: home, stderr: line => errors.push(line),
              fetch: Object.assign(async () => { throw new Error('still fenced'); }, { preconnect() {} }) })).toBe(false);
            expect(errors.join(' ')).toContain('myco server update --target cloudflare');
            kick();
            expect(kicks).toEqual([]);
            advance();
            kick();
            expect(kicks).toEqual(['recover']);
            expect(await settle()).toContain(outcome);
            advance();
            kick();
            expect(kicks).toEqual(['recover']);
            advance();
            kick();
            expect(kicks).toEqual(['recover', 'recover']);
          } else {
            expect(db.query("SELECT state,reason FROM server_update_requests").get()).toEqual({ state: 'settled', reason: 'update_failed' });
            expect(db.query("SELECT value FROM schema_meta WHERE key='maintenance_claim'").get()).toBeNull();
            advance();
            kick();
            expect(kicks).toEqual([]);
          }
        }
      } finally { setSystemTime(); db.close(); }
    }
  } finally {
    setPluginVersion(previous);
    delete process.env.CLOUDFLARE_API_TOKEN;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('only one operator deploys the requested release through login changes, races and interrupted migration', async () => {
  const root = allocateOwnedFixture('operator-');
  const file = (name: string) => path.join(root, name);
  const db = budgetD1Database(file('database'));
  const previous = getPluginVersion();
  const login = (id: string, permissions = ['workers_scripts:write', 'workers:write', 'd1:write', 'workers_routes:write']) => {
    const identity = { loggedIn: !!id, accounts: [{ id, name: 'fixture' }], tokenPermissions: permissions };
    fs.writeFileSync(file('wrangler'), `#!/bin/sh
if [ -t 0 ] || [ -t 1 ] || [ -t 2 ]; then exit 9; fi
if [ -f expired ]; then /bin/rm expired || exit 1; fi
echo '${JSON.stringify(identity)}'
`, { mode: 0o755 });
  };
  const options = (name: string) => fixtureOptions(root, file(name), db);
  try {
    setPluginVersion('2.1.0');
    const a = options('one'), b = options('two');
    login('');
    await expect(operateServer(a, 'setup')).rejects.toThrow('signed in to no Cloudflare account');
    login('b'.repeat(32));
    await expect(operateServer(a, 'setup')).rejects.toThrow('Wrong Cloudflare account');
    login(account, ['d1:write']);
    await expect(operateServer(a, 'setup')).rejects.toThrow('Workers');
    expect(db.query('SELECT * FROM server_operator').all()).toEqual([]);
    process.env.CLOUDFLARE_API_TOKEN = 'fixture';
    try {
      login('');
      await operateServer(b, 'setup');
      expect(bindingFile.read(b.mycoHome)?.machineId).toBe('two');
    } finally { delete process.env.CLOUDFLARE_API_TOKEN; }
    fs.writeFileSync(file('wrangler'), `#!/bin/sh\necho '│ fixture │ ${account} │'\n`, { mode: 0o755 });
    await operateServer(a, 'setup');
    login(account);
    fs.writeFileSync(file('expired'), '');
    await operateServer(a, 'setup');
    expect(fs.existsSync(file('expired'))).toBe(false);
    const binding = bindingFile.read(a.mycoHome)!;
    await operateServer({ ...a, settings: async () => ({ serverUpdatePending: false }),
      runner: { run: async () => { throw new Error('unexpected provider access'); } } }, 'contact');
    await outsideRunnerUpdate(a.mycoHome, async () => expect(rollbackServer({ ...a, runnerWait: noWait() })).rejects.toThrow('still finishing its own update'));
    await outsideRunnerUpdate(a.mycoHome, async () => expect(createHostedServer(a, noWait())).rejects.toThrow('still finishing its own update'));
    bindingFile.write(b.mycoHome, binding);
    const kicks: string[] = [];
    const due = (reason: 'daily' | 'contact') => kickOperator(a.mycoHome, reason, origin, (_cmd, args) => {
      const held = LifecycleLock.acquire(path.join(a.mycoHome, 'server/cloudflare.lock'), { command: 'operator' });
      if (!held.acquired) throw new Error('operator busy');
      held.lock.release();
      kicks.push(args.at(-3)!);
      return { started: false };
    });
    due('daily');
    due('contact');
    expect(kicks).toEqual(['daily']);
    operatorKick.clear(a.mycoHome);
    operatorRecovery.clear(a.mycoHome);
    const observed = () => db.query<Observation, []>(renderOperatorSql(operatorSnapshotSql())).get()!;
    const request = (id: string, version = release) => db.run(renderOperatorSql(personRequest(observed(),
      { release: version, channel: 'stable' }, id, Date.now(), binding.memberId)));
    db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION - 1)]);
    request('rollback');
    fs.writeFileSync(file('claimed'), '');
    await expect(operateServer(a, 'hint')).rejects.toThrow('interrupted');
    await rollbackServer(a);
    expect(attemptFile.read(a.mycoHome)).toBeNull();
    expect(db.query("SELECT state,result FROM server_update_requests WHERE id='rollback'").get())
      .toEqual({ state: 'settled', result: 'abandoned' });
    expect(fs.existsSync(file('switched'))).toBe(false);
    request('ask');
    const results = () => db.query("SELECT state,result,release,attempt FROM server_update_requests WHERE id<>'rollback'").all();
    fs.writeFileSync(file('claimed'), '');
    const race = await Promise.allSettled([a, b, a].map(o => operateServer(o, 'contact')));
    const owner = [a, b].find(o => attemptFile.read(o.mycoHome)?.attempt === (results()[0] as { attempt: string }).attempt);
    if (!owner) throw new Error(JSON.stringify(race.map(r => r.status === 'rejected' ? String(r.reason) : 'ok')));
    expect(attemptFile.read(owner.mycoHome)?.generation).toBe(observed().generation);
    expect(readDeploymentRecord(owner.mycoHome)?.updateReceipts?.at(-1)?.owner).toBe(attemptFile.read(owner.mycoHome)?.attempt);
    const held = results();
    expect(held).toEqual([expect.objectContaining({ state: 'accepted', release })]);
    attemptFile.clear(owner.mycoHome);
    for (const [next, phase] of [['daily', 'migrating'], ['recover', 'lost']] as const) {
      fs.writeFileSync(file(phase), '');
      await expect(operateServer(owner, next)).rejects.toThrow('interrupted');
      expect(results()).toEqual(held);
    }
    fs.writeFileSync(file('propagating'), 'stale');
    const progress: string[] = [];
    await operateServer({ ...owner, terminal: (_stream, bytes) => progress.push(bytes.toString()),
      report: () => { throw new Error('buffered terminal progress'); } }, 'recover');
    expect(progress.join('')).toContain('Server update');
    expect(fs.existsSync(file('propagating'))).toBe(false);
    expect(results()).toEqual([expect.objectContaining({ result: 'updated', state: 'settled', release })]);
    expect(fs.readFileSync(file('switched'), 'utf8')).toBe('activated');
    expect(attemptFile.read(owner.mycoHome)).toBeNull();
    const home = owner.mycoHome;
    expect(fs.existsSync(operatorProgram(home, release))).toBe(false);
    const offline = { ...owner, binary: { ...owner.binary, download: async () => { throw new Error('offline'); } } };
    await operateServer({ ...offline, releases: async () => (await owner.releases()).slice(0, 1) }, 'manual');
    await operateServer(owner, 'daily');
    expect(db.query('SELECT newest_release FROM server_operator').get()).toEqual({ newest_release: '2.1.0' });
    expect(results()).toEqual([expect.objectContaining({ result: 'updated' }), expect.objectContaining({ result: 'no_update' })]);
    request('future');
    db.run("UPDATE server_update_requests SET protocol=? WHERE id='future'", [SERVER_UPDATE_PROTOCOL + 1]);
    await expect(operateServer(owner, 'hint')).rejects.toThrow('unsupported_protocol');
    expect(db.query("SELECT result,reason FROM server_update_requests WHERE id='future'").get())
      .toEqual({ result: 'refused', reason: 'unsupported_protocol' });
    request('held', '2.1.0');
    // A runner on this machine keeps to the server's release; the server's own update is what moves both.
    withRunnerUpdateState(home, state => { state.servers = { [origin]: { release, schema: 1 } }; });
    db.run("INSERT INTO schema_meta(key,value) VALUES('maintenance_claim','{}')");
    await expect(operateServer(offline, 'hint')).rejects.toThrow('offline');
    expect(db.query("SELECT state FROM server_update_requests WHERE id='held'").get()).toEqual({ state: 'pending' });
    await expect(operateServer(owner, 'hint')).rejects.toThrow('admission refused');
    const staged = attemptFile.read(home)!;
    expect(fs.existsSync(staged.program!)).toBe(true);

    const launches: string[] = [];
    const tick = () => kickOperator(home, 'recover', undefined, (_cmd, args) => {
      launches.push(args.at(-3)!);
      return { started: true, pid: process.pid };
    });
    tick();
    tick();
    expect(launches).toEqual(['recover']);

    const binaryPath = file('runner-binary');
    shellBinary(binaryPath, '2.1.0');
    writeInstallMarker(home, { channel: 'stable', source: 'curl', bin: binaryPath });
    const runner = createRunnerUpdateController({ home, binaryPath, serverUrl: origin, currentVersion: '2.1.0', log: () => {},
      serviceSpec: workerServiceSpec({ home, binaryPath, mycoHome: home, serverUrl: origin }, []),
      deps: runnerRelease(home, '2.1.1').update });
    runner.queueManual({ aheadOfServer: true });
    expect(await outsideRunnerUpdate(home, () => runner.idle())).toBe('continue');
    expect(await runner.idle()).toBe('restart');
    await withoutRunnerContact(home, async () => {
      expect(runnerProgramVersion(binaryPath)).toBe('2.1.1');
      expect(attemptFile.read(home)).toEqual(staged);
    });
    expect(runnerProgramVersion(binaryPath)).toBe('2.1.0');
    expect(attemptFile.read(home)).toEqual(staged);
    db.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
    db.run(renderOperatorSql(bindOperatorSql({ ...binding, ...observed(), machineId: 'other' }, Date.now(), observed())));
    const before = results();
    await operateServer(offline, 'recover');
    expect(attemptFile.read(home)).toBeNull();
    expect(results()).toEqual(before);
    expect(fs.readFileSync(file('switched'), 'utf8')).toBe('activated');
    expect(fs.existsSync(staged.program!)).toBe(false);
    await expect(operateServer({ ...owner, ask: undefined }, 'manual')).rejects.toThrow('Another machine');
    await operateServer(owner, 'setup');
    expect(bindingFile.read(home)?.generation).toBe(observed().generation);
    bindingFile.write(home, { ...bindingFile.read(home)!, automaticPickup: false });
    const equal = { ...owner, releases: async () => (await owner.releases()).slice(0, 1) };
    await operateServer(equal, 'manual');
    expect(bindingFile.read(home)?.automaticPickup).toBe(true);
    fs.writeFileSync(file('triggers'), '');
    await expect(operateServer({ ...equal, cpuLimit: true }, 'manual')).rejects.toThrow('during triggers');
    expect(results().at(-1)).toMatchObject({ state: 'accepted', result: 'recovery_needed' });
    fs.writeFileSync(file('split'), '');
    await rollbackServer({ ...owner, versionId: candidate });
    expect(results().at(-1)).toMatchObject({ result: 'abandoned' });
    expect(attemptFile.read(home)).toBeNull();
    await operateServer({ ...equal, cpuLimit: true }, 'manual');
    expect(results().at(-1)).toMatchObject({ state: 'settled', result: 'updated' });
    await rollbackServer(owner);
    expect(readDeploymentRecord(home)?.versionId).toBe(observed().servingVersion);
    await operateServer(equal, 'manual');
    expect(results().at(-1)).toMatchObject({ result: 'no_update' });

    const commit = 'c'.repeat(40);
    await expect(deploySource(owner, commit)).rejects.toThrow('verified installation');
    if (process.platform === 'darwin' && !process.env.CI) {
      const install = async (version: string) => {
        setPluginVersion(version);
        writeInstallMarker(home, { channel: 'stable', source: 'checkout', bin: process.execPath, version, checkout: root,
          binary_sha256: await owner.binary.computeSha256(process.execPath), commit });
      };
      const version = '0.0.0-dev+fixture.b2';
      process.env.MYCO_SOURCE_DEPLOY_COMMIT = commit;
      try {
        await install('0.0.0-dev+fixture.b1');
        db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION - 1)]);
        fs.writeFileSync(file('migration'), '');
        await expect(deploySource(offline, commit)).rejects.toThrow('migration SQL refused');
        const claim = () => db.query("SELECT value FROM schema_meta WHERE key='maintenance_claim'").get();
        expect(claim()).toBeTruthy();
        fs.unlinkSync(file('migration'));
        await install(version);
        await deploySource(offline, commit);
        expect(claim()).toBeNull();
      } finally { delete process.env.MYCO_SOURCE_DEPLOY_COMMIT; }
      expect(readDeploymentRecord(home)?.release).toBe(version);
      expect(observed().servingRelease).toBe('source');
      writeInstallMarker(home, { channel: 'stable', source: 'curl', bin: binaryPath });
    }

    fs.writeFileSync(attemptFile.file(home), JSON.stringify({ ...staged, v: 99 }));
    tick();
    tick();
    expect(launches).toEqual(['recover']);
    expect(operatorNotice.read(home)?.message).toContain('recovery_needed');
  } finally {
    setPluginVersion(previous);
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

/** One server with a command to leave working, whatever stopped it. */
function waysOut() {
  const previous = getPluginVersion();
  setPluginVersion(release);
  process.env.CLOUDFLARE_API_TOKEN = 'fixture';
  const root = allocateOwnedFixture('ways-out-');
  let db: Database | undefined;
  const begin = (name: string, schema = SERVER_SCHEMA_VERSION) => {
    db?.close();
    const at = path.join(root, name);
    fs.mkdirSync(at);
    const file = (part: string) => path.join(at, part);
    if (schema < REQUEST_SCHEMA) fs.writeFileSync(file('predecessor-schema'), String(schema));
    // A database at an earlier schema lacks the columns later steps add. Each schema's is made once and copied.
    const kept = path.join(root, `schema-${schema}`);
    if (!fs.existsSync(kept)) {
      const made = budgetD1Database(kept + '-making');
      made.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(schema)]);
      for (let at = schema, step; (step = migrationFileAfter(at)) !== undefined; at += 1) {
        for (const [, table, column] of fs.readFileSync(path.join(import.meta.dir, '../../packages/myco-server/migrations', step), 'utf8').matchAll(/ALTER TABLE (\w+) ADD COLUMN (\w+)/g)) {
          for (const { name } of made.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type='trigger' AND instr(sql,?)>0").all(`NEW.${column}`)) made.run(`DROP TRIGGER ${name}`);
          made.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
        }
      }
      made.query('VACUUM INTO ?').run(kept);
      made.close();
    }
    fs.copyFileSync(kept, file('database'));
    let live = db = budgetD1Database(file('database'));
    const operator = (home: string) => {
      const options = fixtureOptions(at, file(home), live);
      return { ...options, ask: async () => 'yes', releases: async () => (await options.releases()).slice(0, 1) };
    };
    return { file, operator, serving: () => fs.existsSync(file('switched')) ? release : '2.0.0',
      one: <T>(sql: string) => live.query<{ value: T }, []>(sql).get()?.value, run: (sql: string) => live.run(sql),
      restore(options: ReturnType<typeof operator>) {
        live.close();
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file('database' + suffix), { force: true });
        fs.copyFileSync(file('bookmark'), file('database'));
        live = db = budgetD1Database(file('database'));
        return { ...options, ...provider(at, options.mycoHome, live) };
      } };
  };
  return {
    begin, db: () => db!,
    claim: "SELECT value FROM schema_meta WHERE key='maintenance_claim'",
    version: "SELECT value FROM schema_meta WHERE key='version'",
    unavailable: async () => { throw new Error('offline'); },
    end() {
      setPluginVersion(previous);
      delete process.env.CLOUDFLARE_API_TOKEN;
      db?.close(); fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const wayOut = (name: string, run: (ways: ReturnType<typeof waysOut>) => Promise<void>) => it.skipIf(process.platform === 'win32')(`leaves a working command after ${name}`, async () => {
  const ways = waysOut();
  try { await run(ways); } finally { ways.end(); }
}, 60_000);

wayOut('a lost answer', async ({ begin, unavailable }) => {
  const equal = begin('equal');
  const owner = equal.operator('one');
  await operateServer(owner, 'setup');
  equal.run("CREATE TEMP TRIGGER lost BEFORE UPDATE ON server_update_requests WHEN NEW.result='no_update' BEGIN SELECT RAISE(ABORT,'lost answer'); END");
  const same = async () => [{ ...(await owner.releases())[0]!, tag_name: 'myco/v2.0.0' }];
  await expect(operateServer({ ...owner, releases: same }, 'manual')).rejects.toThrow('lost answer');
  equal.run('DROP TRIGGER lost');
  await operateServer({ ...owner, releases: unavailable }, 'manual');
  expect(equal.one('SELECT result value FROM server_update_requests')).toBe('no_update');
});
for (const first of [true, false]) {
  wayOut(`a restore and a rollback of ${first ? 'the first' : 'a later'} update`, async ({ begin, claim, version }) => {
    const beforeSchema = first ? REQUEST_SCHEMA - 1 : SERVER_SCHEMA_VERSION - 1;
    const server = begin(first ? 'first' : 'later', beforeSchema);
    if (first) server.run('DROP VIEW server_update_policy; DROP TABLE server_operator; DROP TABLE server_operator_changes; DROP TABLE server_update_requests');
    const before = server.operator('one');
    if (!first) await operateServer(before, 'setup');
    await operateServer(before, 'manual');
    expect([server.serving(), !!bindingFile.read(before.mycoHome)]).toEqual([release, true]);
    const one = server.restore(before);
    expect(server.one(claim)).toBeTruthy();
    if (!first) await expect(operateServer(one, 'manual')).rejects.toThrow('Finish rollback');
    await rollbackServer(one);
    expect([server.serving(), server.one(claim), server.one(version)]).toEqual(['2.0.0', undefined, String(beforeSchema)]);
    await operateServer(one, 'manual');
    expect([server.serving(), server.one(version)]).toEqual([release, String(SERVER_SCHEMA_VERSION)]);
  });
}
for (const phase of ['higher', 'broken', 'lost', 'bad-settings']) {
  wayOut(`an update that stopped: ${phase}`, async ({ begin, db, claim, version, unavailable }) => {
    const stuck = begin('forward-' + phase, SERVER_SCHEMA_VERSION - (phase === 'higher' ? 2 : 1));
    const initial = stuck.operator('one');
    const later = { ...initial, releases: async () => [{ ...(await initial.releases())[0]!, tag_name: 'myco/v2.1.0' }] };
    await operateServer(initial, 'setup');
    fs.writeFileSync(stuck.file(phase), '');
    await expect(operateServer(initial, 'manual')).rejects.toThrow(
      phase === 'broken' ? 'candidate cannot serve' : phase === 'bad-settings' ? 'unauthorized' : 'interrupted');
    const results = () => db().query('SELECT state,release,result FROM server_update_requests ORDER BY rowid').values();
    const record = readDeploymentRecord(initial.mycoHome)!;
    const prior = record.updateReceipts!.at(-1)!;
    if (phase === 'higher') {
      prior.target = prior.reached = SERVER_SCHEMA_VERSION - 1;
      prior.point!.schemaAfter = prior.target;
      prior.stage = 'schema-ready';
      writeDeploymentRecord(record, initial.mycoHome);
    }
    expect(stuck.one(version)).toBe(String(prior.target));
    await expect(rollbackServer(initial)).rejects.toThrow('from schema');
    if (phase === 'bad-settings') {
      expect(stuck.one(claim)).toBeUndefined();
      await operateServer(later, 'manual');
      expect(results()).toEqual([['settled', release, 'abandoned'], ['settled', '2.1.0', 'updated']]);
    } else {
      const hold = stuck.one<string>(claim)!;
      fs.writeFileSync(stuck.file('guard'), hold);
      if (phase === 'higher') {
        await operateServer(later, 'manual');
        expect(stuck.one(version)).toBe(String(SERVER_SCHEMA_VERSION));
      } else if (phase === 'broken') {
        await expect(operateServer(later, 'daily')).rejects.toThrow('candidate cannot serve');
        await expect(operateServer(stuck.operator('two'), 'manual')).rejects.toThrow('Machine one');
        expect(results()).toEqual([['accepted', release, 'recovery_needed']]);
        await expect(operateServer({ ...later, binary: { ...later.binary, download: unavailable } }, 'manual')).rejects.toThrow('offline');
        expect(results()).toEqual([['accepted', release, 'recovery_needed']]);
        const { dir } = cloudflareClaimedMigrationLocation({ ...prior, release: '2.1.0', replacedCandidate: prior.candidate }, initial.mycoHome);
        fs.writeFileSync(dir, 'blocked');
        await expect(operateServer(later, 'manual')).rejects.toThrow('ENOTDIR');
        expect(readDeploymentRecord(initial.mycoHome)?.updateReceipts?.at(-1)?.release).toBe(release);
        fs.unlinkSync(dir);
        await operateServer(later, 'manual');
      } else {
        const child = spawnSync(process.execPath, [path.join(import.meta.dir, 'helpers/operator-program.ts'), stuck.file(''), 'advance'],
          { env: { ...process.env, MYCO_HOME: initial.mycoHome }, timeout: 15_000 });
        expect(child.signal).toBe('SIGKILL');
        expect(stuck.one(claim)).toBe(hold);
        expect(results()).toEqual([['accepted', '2.1.0', 'recovery_needed']]);
        const proof = operatorState('cloudflare').stagedProgram('2.1.0').file(initial.mycoHome);
        const saved = fs.readFileSync(proof);
        fs.writeFileSync(proof, '{');
        await expect(operateServer({ ...later, releases: unavailable }, 'manual')).rejects.toThrow('Cannot read the release list');
        fs.writeFileSync(proof, saved);
        await operateServer({ ...later, releases: unavailable }, 'manual');
      }
      expect(results()).toEqual([['settled', '2.1.0', 'updated']]);
      expect(readDeploymentRecord(initial.mycoHome)?.updateReceipts).toMatchObject([{
        owner: prior.owner, point: prior.point, predecessor: old, replacedCandidate: candidate, release: '2.1.0', settled: true,
      }]);
    }
    expect(stuck.one(claim)).toBeUndefined();
    expect(stuck.one('SELECT serving_release value FROM server_operator')).toBe('2.1.0');
    if (phase === 'broken') {
      const restored = stuck.restore(initial);
      expect(stuck.one(claim)).toBeTruthy();
      await expect(operateServer(restored, 'manual')).rejects.toThrow('myco server rollback --target cloudflare');
      await rollbackServer(restored);
      expect([stuck.one(claim), stuck.one(version), results()]).toEqual([undefined, String(prior.start), [['settled', release, 'abandoned']]]);
    }
  });
}

// A first update by hand has no request on the server, so the newer program itself takes over what the older one left.
for (const left of ['broken', 'triggers', 'cleared']) {
  wayOut(`a first update by hand that stopped: ${left}`, async ({ begin, claim, version }) => {
    const stuck = begin('first-' + left, REQUEST_SCHEMA - 1), said: string[] = [];
    stuck.run('DROP VIEW server_update_policy; DROP TABLE server_operator; DROP TABLE server_operator_changes; DROP TABLE server_update_requests');
    const hand = { ...stuck.operator('one'), report: (line: string) => said.push(line) };
    fs.writeFileSync(stuck.file(left === 'triggers' ? left : 'broken'), '');
    await expect(operateServer(hand, 'manual')).rejects.toThrow();
    expect(said.join(' ')).toContain('run myco update on this machine');
    const prior = readDeploymentRecord(hand.mycoHome)!.updateReceipts!.at(-1)!;
    if (left === 'cleared') stuck.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
    setPluginVersion('1.9.0');
    await expect(operateServer(hand, 'manual')).rejects.toThrow('or a newer release');
    setPluginVersion('2.1.0');
    fs.writeFileSync(stuck.file('upload'), '');
    await expect(operateServer(hand, 'manual')).rejects.toThrow();
    fs.rmSync(stuck.file('upload'), { force: true });
    await operateServer(hand, 'manual');
    setPluginVersion(release);
    expect([stuck.one(claim), stuck.one(version), fs.readFileSync(stuck.file('probe'), 'utf8')]).toEqual([undefined, String(SERVER_SCHEMA_VERSION), '2.1.0']);
    if (left === 'broken') expect(readDeploymentRecord(hand.mycoHome)?.updateReceipts).toMatchObject([{ owner: prior.owner, point: prior.point, predecessor: old, release: '2.1.0', stage: 'completed' }]);
  });
}

wayOut('an update that lost its answer while GitHub was limited', async ({ begin, claim }) => {
  const offline = begin('offline', SERVER_SCHEMA_VERSION - 1);
  const operator = offline.operator('one');
  await operateServer(operator, 'setup');
  fs.writeFileSync(offline.file('lost'), '');
  await expect(operateServer(operator, 'manual')).rejects.toThrow('interrupted');
  expect(offline.one(claim)).toBeTruthy();
  const messages: string[] = [];
  await operateServer({ ...operator, report: line => messages.push(line),
    releases: () => fetchMycoReleases(async () => new Response(null, { status: 429 })) }, 'manual');
  expect(messages.join(' ')).toContain('429');
  expect([offline.one(claim), offline.one('SELECT result value FROM server_update_requests')]).toEqual([undefined, 'updated']);
});
wayOut('an ended sign-in and a secret change', async ({ begin }) => {
  const automatic = begin('automatic');
  const one = automatic.operator('one');
  fs.writeFileSync(automatic.file('secret'), '');
  fs.writeFileSync(automatic.file('same-schema'), '');
  await operateServer(one, 'setup');
  automatic.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('server.update.automatic','true',0,'x')");
  const nextDay = async () => {
    bindingFile.write(one.mycoHome, { ...bindingFile.read(one.mycoHome)!, checked: Date.now() - 25 * 3_600_000 });
    await operateServer(one, 'daily');
  };
  fs.writeFileSync(automatic.file('signed-out'), '');
  await expect(nextDay()).rejects.toThrow('myco login ' + origin);
  expect(automatic.serving()).toBe('2.0.0');
  expect(automatic.one("SELECT state||' '||result||' '||reason value FROM server_update_requests")).toBe('settled refused login_required');
  let asked = 0;
  await loginMember([origin], { mycoHome: one.mycoHome, stderr: () => {},
    fetch: Object.assign(async () => { asked++; throw new Error('offline'); }, { preconnect() {} }) });
  expect(asked).toBeGreaterThan(0);
  fs.unlinkSync(automatic.file('signed-out'));
  await operateServer(one, 'manual');
  expect(automatic.serving()).toBe(release);
  await rollbackServer({ ...one, versionId: old });
  await nextDay();
  expect(automatic.serving()).toBe('2.0.0');
});

wayOut('a lost machine', async ({ begin, claim }) => {
  const lost = begin('lost', SERVER_SCHEMA_VERSION - 1);
  const gone = lost.operator('one'), two = lost.operator('two');
  await operateServer(gone, 'setup');
  fs.writeFileSync(lost.file('migrating'), '');
  await expect(operateServer(gone, 'manual')).rejects.toThrow('interrupted');
  const guide = fs.readFileSync(path.join(import.meta.dir, '../../docs/recovery.md'), 'utf8');
  for (const step of ['DELETE FROM schema_meta', 'UPDATE server_update_requests']) {
    await expect(operateServer(two, 'manual')).rejects.toThrow('Release a hosted maintenance claim by hand');
    const [, sql] = guide.match(new RegExp(`--command "(${step}[^"]+)"`))!;
    lost.run(sql!.replace("'SCHEMA'", `'${SERVER_SCHEMA_VERSION - 1}'`));
  }
  await operateServer(two, 'manual');
  expect(lost.serving()).toBe(release);
  await operateServer(gone, 'recover');
  expect([lost.serving(), lost.one(claim), lost.one('SELECT machine_id value FROM server_operator')]).toEqual([release, undefined, 'two']);
});

it.skipIf(process.platform === 'win32')('an unattended update finds Node where the person who set it up had it', async () => {
  const root = allocateOwnedFixture('operator-path-');
  const before = process.env.PATH;
  const db = schemaSqlite();
  process.env.CLOUDFLARE_API_TOKEN = 'fixture';
  try {
    const options = fixtureOptions(root, path.join(root, 'home'), db);
    const [tools, empty, project, open] = ['tools', 'empty', 'node_modules/.bin', 'open'].map(name => path.join(root, name)) as [string, string, string, string];
    for (const folder of [tools, empty, project, open]) fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(open, 0o777);
    fs.writeFileSync(path.join(tools, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.symlinkSync(path.join(root, 'loop'), path.join(root, 'loop'));
    process.env.PATH = [project, open, path.join(root, 'loop'), tools, before].join(path.delimiter);
    await operateServer(options, 'setup');
    process.env.PATH = empty;
    await expect(operatorCommand(['daily', options.mycoHome])).rejects.toThrow('Node.js version check failed');
    expect(process.env.PATH!.split(path.delimiter)[0]).toBe(tools);
  } finally {
    process.env.PATH = before;
    delete process.env.CLOUDFLARE_API_TOKEN;
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('backs off before discovery and clears the delay on a successful detached kick', async () => {
  const home = allocateOwnedFixture('kick-');
  fs.mkdirSync(path.dirname(operatorKick.file(home)), { recursive: true });
  const dispatch = () => {
    const time = Date.now();
    operatorKick.write(home, { time, pid: process.pid, failed: true });
    return operatorCommand(['contact', home, String(time)]);
  };
  try {
    operatorNotice.write(home, { message: 'An earlier refusal' });
    for (const minutes of [2, 4]) {
      await expect(dispatch()).rejects.toThrow('Missing Cloudflare deployment record');
      setSystemTime(Date.now() + (minutes - 1) * 60_000);
      expect(operatorRecovery.waiting(home)).toBe(true);
      setSystemTime(Date.now() + 2 * 60_000);
      expect(operatorRecovery.waiting(home)).toBe(false);
    }
    expect(fs.readFileSync(path.join(path.dirname(operatorKick.file(home)), 'operator.log'), 'utf8')).toContain('Failed. Missing Cloudflare deployment record');
    // An update someone waits for is held no longer than the first pause, however long the pause has grown.
    const accepted = randomUUID();
    operatorRecovery.delay(home, accepted, 60 * 60_000);
    setSystemTime(Date.now() + 3 * 60_000);
    expect(operatorRecovery.waiting(home, accepted)).toBe(true);
    expect(operatorRecovery.waiting(home, accepted, 2 * 60_000)).toBe(false);
    attemptFile.write(home, { target: 'cloudflare', origin, account, database: old, databaseName: 'fixture', worker: 'fixture', memberId: 'operator', machineId: 'here', fingerprint: 'bound',
      generation: 'one', servingVersion: old, servingRelease: '2.0.0', automaticPickup: true, v: 1, id: 'request', attempt: accepted, channel: 'stable', protocol: SERVER_UPDATE_PROTOCOL,
      release, program: operatorProgram(home, release), digest: 'missing' } as Parameters<typeof attemptFile.write>[1]);
    operatorKick.clear(home);
    const kicked: string[] = [];
    // Only the server this attempt is for says that someone waits for it.
    for (const server of ['https://other.invalid', origin]) kickTarget(home, 'cloudflare', 'hint', server, () => { kicked.push(server); return { started: false }; });
    expect(kicked).toEqual([origin]);
    attemptFile.clear(home);
    operatorRecovery.clear(home);
    writeDeploymentRecord({ accountId: account, workerName: 'fixture', databaseName: 'fixture', bucketName: 'fixture',
      versionId: old, deployedAt: 'then', url: origin, databaseId: old }, home);
    await dispatch();
    setSystemTime(Date.now() - 2 * 60_000);
    expect(operatorRecovery.waiting(home)).toBe(false);
  } finally { setSystemTime(); fs.rmSync(home, { recursive: true, force: true }); }
});

it('waits for a deployed release to answer at its address, and says it is deployed when it still has not', async () => {
  let clock = 0;
  const confirm = (answersAt: number, broken = false) => {
    clock = 0;
    const fetchImpl = Object.assign(async () => broken ? Promise.reject(new TypeError('no such host')) : Response.json({ ok: true, release: clock >= answersAt ? release : '2.0.0' }), { preconnect() {} });
    return operatorAccess(async () => [], origin, fetchImpl, { retry: { now: () => clock, sleep: async (ms) => { clock += ms; } }, hosted: true }).confirm(release);
  };
  await confirm(60_000);
  await expect(confirm(Infinity)).rejects.toThrow(`${release} is deployed`);
  expect(clock).toBeLessThanOrEqual(120_000);
  await expect(confirm(0, true)).rejects.toThrow('no such host');
});
