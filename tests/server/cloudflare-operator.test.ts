import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  bindOperatorSql, operatorSnapshotSql, personRequest, renderOperatorSql, SERVER_UPDATE_PROTOCOL, type Observation,
} from '@goondocks/myco-shared/server-update';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { createRunnerUpdateController } from '@myco/runner/update.js';
import { workerServiceSpec } from '@myco/runner/service.js';
import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { kickOperator, operatorCommand } from '@myco/cli/server-operator.js';
import { readDeploymentRecord, writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { operateServer } from '@myco/upgrade/server-operator.js';
import { attemptFile, bindingFile, operatorProgram, operatorNotice } from '@myco/upgrade/operator-state.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';
import { DEFAULT_BINARY_UPDATE_DEPS } from '@myco/upgrade/apply-binary.js';
import { getPluginVersion, setPluginVersion } from '@myco/version.js';
import { allocateOwnedFixture } from '../support/owned-fixtures.js';
import { schemaSqlite } from '../myco-server/helpers/schema-template.js';
import { account, old, origin, provider, release } from './helpers/operator-program.js';

it.skipIf(process.platform === 'win32')('only one operator deploys the requested release through login changes, races and interrupted migration', async () => {
  const root = allocateOwnedFixture('operator-');
  const file = (name: string) => path.join(root, name);
  const seed = schemaSqlite();
  fs.writeFileSync(file('database'), seed.serialize());
  seed.close();
  const db = new Database(file('database'));
  const previous = getPluginVersion();
  const login = (id: string, permissions = ['workers_scripts:write', 'workers:write', 'd1:write', 'workers_routes:write']) => {
    const identity = { loggedIn: !!id, accounts: [{ id, name: 'fixture' }], tokenPermissions: permissions };
    fs.writeFileSync(file('wrangler'), `#!/bin/sh
if [ -t 0 ] || [ -t 1 ] || [ -t 2 ]; then exit 9; fi
if [ -f expired ]; then /bin/rm expired || exit 1; fi
echo '${JSON.stringify(identity)}'
`, { mode: 0o755 });
  };
  const script = `#!/bin/sh
exec "${process.execPath}" "${path.join(import.meta.dir, 'helpers/operator-program.ts')}" "${root}" "$0" "$@"
`;
  const asset = assetName(resolveTargetTriple());
  const sum = createHash('sha256').update(script).digest('hex') + '  ' + asset;
  const options = (name: string) => {
    const home = file(name);
    writeDeploymentRecord({ workerName: 'fixture', accountId: account, url: origin, versionId: old, deployedAt: 'then',
      databaseName: 'fixture', databaseId: old, bucketName: 'fixture', storeId: 'f'.repeat(32) }, home);
    writeDeploymentMembership({ serverUrl: origin, machineId: name, memberId: 'operator',
      token: 'A'.repeat(43), joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
    return { ...provider(root, home, db), ask: async (question: string) => question.startsWith('Should') ? 'y' : 'n',
      releases: async () => [release, '2.1.0'].map(version => ({ tag_name: 'myco/v' + version, prerelease: false,
        assets: [asset, 'SHA256SUMS'].map(name => ({ name, browser_download_url: origin + '/' + name })) })),
      binary: { ...DEFAULT_BINARY_UPDATE_DEPS, ready: () => ({ runs: true as const }),
        download: async (url: string, dest: string) => fs.writeFileSync(dest, url.endsWith(asset) ? script : sum) } };
  };
  try {
    setPluginVersion('2.1.0');
    const a = options('one'), b = options('two');
    login('');
    await expect(operateServer(a, 'setup')).rejects.toThrow('Sign in');
    login('b'.repeat(32));
    await expect(operateServer(a, 'setup')).rejects.toThrow('Wrong Cloudflare account');
    login(account, ['d1:write']);
    await expect(operateServer(a, 'setup')).rejects.toThrow('Workers');
    expect(db.query('SELECT * FROM server_operator').all()).toEqual([]);
    login(account);
    fs.writeFileSync(file('expired'), '');
    await operateServer(a, 'setup');
    expect(fs.existsSync(file('expired'))).toBe(false);
    const binding = bindingFile.read(a.mycoHome)!;
    bindingFile.write(b.mycoHome, binding);
    const observed = () => db.query<Observation, []>(renderOperatorSql(operatorSnapshotSql())).get()!;
    const request = (id: string, version = release) => db.run(renderOperatorSql(personRequest(observed(),
      { release: version, channel: 'stable' }, id, Date.now(), binding.memberId)));
    db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION - 1)]);
    request('ask');
    const results = () => db.query('SELECT state,result,release,attempt FROM server_update_requests').all();
    for (const phase of ['claimed', 'migrating', 'lost']) fs.writeFileSync(file(phase), '');
    const race = await Promise.allSettled([a, b, a].map(o => operateServer(o, 'contact')));
    const owner = [a, b].find(o => attemptFile.read(o.mycoHome)?.attempt === (results()[0] as { attempt: string }).attempt);
    if (!owner) throw new Error(JSON.stringify(race.map(r => r.status === 'rejected' ? String(r.reason) : 'ok')));
    expect(attemptFile.read(owner.mycoHome)?.generation).toBe(observed().generation);
    const held = results();
    expect(held).toEqual([expect.objectContaining({ state: 'accepted', release })]);
    for (const next of ['daily', 'recover'] as const) {
      await expect(operateServer(owner, next)).rejects.toThrow('interrupted');
      expect(results()).toEqual(held);
    }
    await operateServer(owner, 'recover');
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
    db.run("INSERT INTO schema_meta(key,value) VALUES('maintenance_claim','{}')");
    await expect(operateServer(owner, 'hint')).rejects.toThrow('admission refused');
    const staged = attemptFile.read(home)!;
    await expect(operateServer(offline, 'recover')).rejects.toThrow('admission refused');
    expect(attemptFile.read(home)?.attempt).toBe(staged.attempt);
    expect(fs.existsSync(staged.program!)).toBe(true);

    const launches: string[] = [];
    const tick = () => kickOperator(home, 'recover', undefined, (_cmd, args) => {
      launches.push(args[2]!);
      return { started: true, pid: process.pid };
    });
    tick();
    tick();
    expect(launches).toEqual(['recover']);
    attemptFile.write(home, { ...staged, digest: 'mismatch' });
    await expect(operatorCommand(['recover', home])).rejects.toThrow('original verified');
    tick();
    expect(launches).toEqual(['recover']);
    attemptFile.write(home, staged);

    const binaryPath = file('runner-binary');
    fs.writeFileSync(binaryPath, '#!/bin/sh\necho 2.1.0\n', { mode: 0o755 });
    writeInstallMarker(home, { channel: 'stable', source: 'curl', bin: binaryPath });
    const runner = createRunnerUpdateController({ home, binaryPath, serverUrl: origin, currentVersion: '2.1.0', log: () => {},
      serviceSpec: workerServiceSpec({ home, binaryPath, mycoHome: home, serverUrl: origin }, []),
      deps: { serviceInstalled: () => true, fetch: Object.assign(async () => Response.json([]), { preconnect() {} }) } });
    runner.queueManual();
    await runner.idle();
    expect(runner.statusPayload().lastResult).toBeUndefined();
    db.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
    db.run(renderOperatorSql(bindOperatorSql({ ...binding, ...observed(), machineId: 'other' }, Date.now())));
    const before = results();
    await operateServer(offline, 'recover');
    expect(attemptFile.read(home)).toBeNull();
    expect(results()).toEqual(before);
    expect(fs.readFileSync(file('switched'), 'utf8')).toBe('activated');
    expect(fs.existsSync(staged.program!)).toBe(false);
    await runner.idle();
    expect(runner.statusPayload().lastResult?.result).toBe('no_update');
    await expect(operateServer(owner, 'manual')).rejects.toThrow('Another machine');

    attemptFile.write(home, staged);
    writeDeploymentRecord({ ...readDeploymentRecord(home)!, workerName: 'replacement' }, home);
    await operateServer({ ...owner, runner: { run: async () => { throw new Error('unexpected provider call'); } } }, 'recover');
    expect(attemptFile.read(home)).toBeNull();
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
