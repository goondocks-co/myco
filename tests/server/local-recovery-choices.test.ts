import { prepareDispatch } from '@myco-server-worker/core/harness.js';
import { run as serverCommand } from '@myco/cli/server.js';
import { releaseProvenance } from '@myco-server-worker/core/release-provenance.js';
import { providerCredentialReady, openCompletionCredential } from '@myco-server-worker/core/provider-credentials.js';
import { harnessCredentialAvailable } from '@myco-server-worker/core/secrets.js';
import { serve } from '@myco-server-worker/entry/bun.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { signSession, SESSION_COOKIE } from '@myco-server-worker/auth/owner/cookie.js';
import { memberHeaders } from '../myco-server/helpers/fixtures.js';
import { expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { restoreLocalDeployment } from '@myco/server/local-recovery.js';
import { readLocalRecord, readLocalSecrets } from '@myco/server/local.js';
import { deploymentSecretStore } from '../../packages/myco-server/src/core/secrets.js';
import { wrappingKeyFromText } from '../../packages/myco-server/src/platform/wrapping-key.js';
import { startDeployment } from '../../packages/myco-server/src/platform/bun/server-main.js';
import { recoveryAuthoritySnapshot, assertRecoveredAuthority } from './recovery-authority-fixture.js';
import { assertServedAfterStartup, fixture } from './helpers/local-recovery.js';

it('refuses an unreadable wrapping key or corrupted artifact without publishing a destination', async () => {
  const f = await fixture();
  try {
    const originalSecrets = fs.readFileSync(f.secretsFile);
    fs.writeFileSync(f.secretsFile, originalSecrets.toString().replace(f.secrets.SECRET_WRAP_KEY, Buffer.alloc(32, 8).toString('base64')));
    await expect(f.restore()).rejects.toThrow('cannot open all stored credentials');
    expect(fs.existsSync(f.paths.root)).toBe(false);
    expect(fs.readdirSync(path.dirname(f.paths.root))).toEqual(['local.lock']);
    fs.writeFileSync(f.secretsFile, originalSecrets);
    const object = path.join(f.artifact, 'blobs', f.backup.key);
    const bytes = fs.readFileSync(object);
    fs.writeFileSync(object, 'damaged artifact');
    await expect(f.restore()).rejects.toThrow('completed recovery blob no longer matches');
    expect(fs.existsSync(f.paths.root)).toBe(false);
    fs.writeFileSync(object, bytes);
    expect(await f.restore()).toMatchObject({ rebuildEmbeddings: true });
  } finally { f.cleanup(); }
});

it('carries a recorded fleet into the restored native record, leaves its network settings as they were, and says what it carried', async () => {
  const f = await fixture('local', { configuration: { port: 8787, origin: 'https://source.example.test', sourceFrom: 'header', trustedHeader: 'x-forwarded-for', trustedHops: 1, fleet: 3 } });
  try {
    const lines: string[] = [];
    await f.restore((line) => lines.push(line));
    // Only the fleet is carried; the network settings stay this Deployment's own defaults, as native restore published before.
    expect(readLocalRecord(f.paths)).toEqual({ port: 18901, sourceFrom: 'socket', fleet: 3 });
    expect(lines).toContain('Recorded fleet 3 carried to the restored Deployment.');
  } finally { f.cleanup(); }
});

it('publishes no fleet from an artifact that records none, and says its source fleet is unknown', async () => {
  const f = await fixture('local', { configuration: { startedBy: 'mem_1' } });
  try {
    const lines: string[] = [];
    await f.restore((line) => lines.push(line));
    expect(readLocalRecord(f.paths)).toEqual({ port: 18901, sourceFrom: 'socket' });
    expect(lines).toContain('The artifact records no fleet, so its source fleet is unknown; the restored Deployment is published without one, and dispatch applies no fleet bound.');
  } finally { f.cleanup(); }
});

it('refuses a recorded fleet that is not a whole number of runtimes without publishing a destination', async () => {
  const f = await fixture('local', { configuration: { port: 8787, fleet: 'local' } });
  try {
    await expect(f.restore()).rejects.toThrow('not a whole number of runtimes');
    expect(fs.existsSync(f.paths.root)).toBe(false);
  } finally { f.cleanup(); }
});

/**
 * A Deployment that holds no sign-in credentials is still recoverable.
 *
 * `--new-signin` asks for a fresh session secret and only the wrapping key the artifact was sealed under, which is
 * what a self-hosted Deployment that never configured GitHub sign-in has to supply. Without it, such a Deployment
 * could take automatic backups it could never restore.
 */
it('recovers with a fresh sign-in from the wrapping key alone, for a Deployment holding no sign-in credentials', async () => {
  const f = await fixture();
  try {
    // Only the wrapping key, as an owner who configured no GitHub sign-in holds.
    fs.writeFileSync(f.secretsFile, `SECRET_WRAP_KEY=${f.secrets.SECRET_WRAP_KEY}\n`, { mode: 0o600 });
    await expect(restoreLocalDeployment({ sourceRetired: true, source: f.artifact, secretsFile: f.secretsFile, paths: f.paths, port: 18902 }))
      .rejects.toThrow('recovery requires independently supplied SESSION_SECRET');

    const restored = await restoreLocalDeployment({ sourceRetired: true,
      source: f.artifact, secretsFile: f.secretsFile, paths: f.paths, port: 18902, newSignIn: true,
    });
    expect(restored.schemaVersion).toBeGreaterThan(0);
    // The volume is published with a session secret of its own and no sign-in credentials carried over.
    const published = fs.readFileSync(f.paths.secretsFile, 'utf8');
    expect(published).toContain('SECRET_WRAP_KEY=');
    expect(published).toContain('SESSION_SECRET=');
    expect(published).not.toContain('GITHUB_CLIENT_ID=');
  } finally { f.cleanup(); }
});

for (const tenantMode of ['replacement', 'fork'] as const) {
  it(`native ${tenantMode} publishes the approved tenant and copied-authority contract`, async () => {
    const f = await fixture('local', { authority: true });
    try {
      const original = fs.readFileSync(path.join(f.artifact, 'myco.sqlite'));
      const sourceId = f.source.sqlite.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string };
      const history = f.source.sqlite.query('SELECT * FROM spores').all();
      const authorities = recoveryAuthoritySnapshot(f.source.sqlite);
      await f.restore(undefined, tenantMode);
      const db = new Database(f.paths.databasePath, { readonly: true });
      try {
        const destinationId = db.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string };
        if (tenantMode === 'replacement') expect(destinationId).toEqual(sourceId);
        else expect(destinationId.value).not.toBe(sourceId.value);
        expect(db.query('SELECT * FROM spores').all()).toEqual(history);
        assertRecoveredAuthority(db, authorities, tenantMode);
        const published = readLocalSecrets(f.paths);
        if (tenantMode === 'fork') expect(published.SESSION_SECRET).not.toBe(f.secrets.SESSION_SECRET);
        else expect(published.SESSION_SECRET).toBe(f.secrets.SESSION_SECRET);
      } finally { db.close(); }
      const started = await serve({ databasePath: f.paths.databasePath, blobDir: f.paths.blobDir,
        port: 0, bind: 'loopback', transport: 'loopback', sourceFrom: 'socket', wakeLoop: false, ...readLocalSecrets(f.paths) });
      try {
        const origin = `http://127.0.0.1:${started.port}`;
        const oldSession = await signSession(f.secrets.SESSION_SECRET, { aud: sourceId.value, sub: '583231', login: 'fixture', iat: Date.now(), exp: Date.now() + 60_000 });
        expect((await fetch(`${origin}/api/projects`, { headers: { cookie: `${SESSION_COOKIE}=${oldSession}` } })).status)
          .toBe(tenantMode === 'fork' ? 401 : 200);
        expect((await fetch(`${origin}/members/status`, { method: 'POST', headers: memberHeaders(f.carriedToken!.token), body: '{}' })).status)
          .toBe(tenantMode === 'fork' ? 401 : 200);
        const current = await issueMemberToken(started.env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
        expect((await fetch(`${origin}/members/status`, { method: 'POST', headers: memberHeaders(current.token), body: '{}' })).status).toBe(200);
      } finally { await started.stop(); }
      expect(fs.readFileSync(path.join(f.artifact, 'myco.sqlite'))).toEqual(original);
      await assertServedAfterStartup(f);
    } finally { f.cleanup(); }
  });
}

it('recovers current learning work without a pause marker', async () => {
  const f = await fixture('local', {thinRun:true});
  try {
    await f.restore();
    const restored = new Database(f.paths.databasePath, {readonly:true});
    try {
      expect(restored.query("SELECT value FROM schema_meta WHERE key='learning_paused_at'").get()).toBeNull();
      expect(restored.query("SELECT id FROM agent_runs WHERE id='thin-held'").get()).toEqual({id:'thin-held'});
    } finally { restored.close(); }
  } finally { f.cleanup(); }
});

it('restores without held wrapping material, starts the server and names each credential to enter again', async () => {
  const f = await fixture('local', { credentialConsumers: true });
  try {
    expect(await harnessCredentialAvailable(f.source.db, f.key, 'claude-code')).toBe(true);
    await expect(restoreLocalDeployment({ sourceRetired: true, source: f.artifact, paths: f.paths, secretsFile: f.secretsFile, newCredentials: true })).rejects.toThrow('both --new-credentials and SECRET_WRAP_KEY');
    fs.writeFileSync(f.secretsFile, Object.entries(f.secrets).filter(([name]) => name !== 'SECRET_WRAP_KEY').map(([name, value]) => `${name}=${value}`).join('\n'));
    await expect(f.restore()).rejects.toThrow('--new-credentials');
    const lines: string[] = [];
    const previousHome = process.env.MYCO_HOME;
    const previousLog = console.log;
    try {
      process.env.MYCO_HOME = path.dirname(path.dirname(f.paths.root));
      console.log = line => { lines.push(String(line)); };
      await serverCommand(['restore', '--target', 'local', '--from', f.artifact, '--secrets-from', f.secretsFile,
        '--new-credentials', '--source-retired', '--yes']);
    } finally { process.env.MYCO_HOME = previousHome; console.log = previousLog; }
    const secrets = readLocalSecrets(f.paths);
    expect(secrets.SECRET_WRAP_KEY !== f.secrets.SECRET_WRAP_KEY).toBe(true);
    const server = await startDeployment({ databasePath: f.paths.databasePath, blobDir: f.paths.blobDir, port: 0,
      sourceFrom: 'socket', transport: 'loopback' });
    try {
      const key = wrappingKeyFromText(async () => secrets.SECRET_WRAP_KEY, 'fixture');
      const store = deploymentSecretStore(server.env.db, key);
      expect(await store.list()).toEqual([]);
      // The connection is kept as configuration; reading it waits for the App key, which is generated again and imported.
      expect(await prepareDispatch(server.env, 'canopy-map', 'proj_1')).toEqual({ ok: false, refusal: 'repository_unavailable' });
      expect((await releaseProvenance(server.env.db).describe('proj_1')).repository).toEqual({ url: 'https://github.com/example/source', branch: 'main' });
      expect(await providerCredentialReady(server.env.db, key, 'openai')).toBe(false);
      expect(await store.runnerKey('anthropic', Date.now())).toBeNull();
      expect(await harnessCredentialAvailable(server.env.db, key, 'claude-code')).toBe(false);
      expect(await openCompletionCredential(server.env.db, key)).toBeNull();
      expect(lines.join('\n')).toContain('OpenAI: Settings → Connections');
      expect(lines.join('\n')).not.toMatch(/repository:|release-provenance:|proj_1/);
      expect(lines.join('\n')).toContain('Settings → Connections');
      expect(lines.join('\n').includes(secrets.SECRET_WRAP_KEY!)).toBe(false);
    } finally { await server.stop(); }
  } finally { f.cleanup(); }
});
