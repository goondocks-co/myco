import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  bindOperatorSql, operatorSnapshotSql, personRequest, renderOperatorSql, SERVER_UPDATE_PROTOCOL, type Observation,
} from '@goondocks/myco-shared/server-update';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { operateServer } from '@myco/upgrade/server-operator.js';
import { attemptFile, bindingFile } from '@myco/upgrade/operator-state.js';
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
exec "${process.execPath}" "${path.join(import.meta.dir, 'helpers/operator-program.ts')}" "${root}" "$@"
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
    const request = (id: string) => db.run(renderOperatorSql(personRequest(observed(),
      { release, channel: 'stable' }, id, Date.now(), binding.memberId)));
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
    await operateServer({ ...owner, releases: async () => (await owner.releases()).slice(0, 1) }, 'manual');
    await operateServer(owner, 'daily');
    expect(db.query('SELECT newest_release FROM server_operator').get()).toEqual({ newest_release: '2.1.0' });
    expect(results()).toEqual([expect.objectContaining({ result: 'updated' }), expect.objectContaining({ result: 'no_update' })]);
    request('future');
    db.run("UPDATE server_update_requests SET protocol=? WHERE id='future'", [SERVER_UPDATE_PROTOCOL + 1]);
    await expect(operateServer(owner, 'hint')).rejects.toThrow('unsupported_protocol');
    expect(db.query("SELECT result,reason FROM server_update_requests WHERE id='future'").get())
      .toEqual({ result: 'refused', reason: 'unsupported_protocol' });
    db.run(renderOperatorSql(bindOperatorSql({ ...binding, ...observed() }, Date.now())));
    await expect(operateServer(owner, 'manual')).rejects.toThrow('Another machine');
    expect(attemptFile.read(owner.mycoHome)).toBeNull();
  } finally {
    setPluginVersion(previous);
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
