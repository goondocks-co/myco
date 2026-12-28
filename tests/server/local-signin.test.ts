import { APP_KEY } from '../setup/fixtures/github.js';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { readFileSync } from "../support/fenced-fs.mjs";
import { configureLocalSignIn, DEFAULT_LOCAL_RECORD, readLocalSecrets, writeLocalSecrets } from '@myco/server/local.js';

import { registerGitHubApp } from '@myco/server/github-app.js';
import { fixture, installLocalLifecycle, serve } from './fixtures/local-lifecycle.js';

installLocalLifecycle();

describe('native sign-in registration', () => {

  it('refuses a serving volume before opening GitHub or changing secrets', async () => {
    const f = fixture();
    const before = readFileSync(f.paths.secretsFile, 'utf8');
    const serving = await serve(f);
    let opened = false;
    try {
      await expect(registerGitHubApp({ url: `http://127.0.0.1:${DEFAULT_LOCAL_RECORD.port}`, target: { kind: 'local', paths: f.paths },
        openUrl: async () => { opened = true; } })).rejects.toThrow(/myco server uninstall --target local.*Ctrl-C.*run this command again/);
      expect(opened).toBe(false);
      expect(readFileSync(f.paths.secretsFile, 'utf8')).toBe(before);
    } finally { await serving.stop(); }
  });

  it('refuses a different callback origin before registration', async () => {
    const f = fixture();
    await expect(registerGitHubApp({ url: 'https://different.example', target: { kind: 'local', paths: f.paths } })).rejects.toThrow(/origin/);
  });

  it('preserves a rotated App key across sign-in writes and refuses retained writers or malformed values', async () => {
    const f = fixture();
    writeLocalSecrets({ GITHUB_APP_PRIVATE_KEY: APP_KEY }, f.paths);
    const before = readLocalSecrets(f.paths);
    const rotatedKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    let retained!: Parameters<Parameters<typeof configureLocalSignIn>[1]>[0];
    await configureLocalSignIn(f.paths, async (install) => {
      retained = install;
      install({ clientId: 'Iv1.first', clientSecret: 'first', privateKey: rotatedKey });
      install({ clientId: 'Iv1.first', clientSecret: 'first' });
    });
    expect(() => retained({ clientId: 'Iv1.invalid', clientSecret: 'invalid' })).toThrow(/no longer holds/);
    await expect(configureLocalSignIn(f.paths, async (install) => {
      install({ clientId: 'Iv1.injected', clientSecret: 'bad\nSESSION_SECRET=bad' });
    })).rejects.toThrow(/single-line/);
    expect(readLocalSecrets(f.paths).GITHUB_CLIENT_ID).toBe('Iv1.first');
    await configureLocalSignIn(f.paths, async (install) => {
      install({ clientId: 'Iv1.second', clientSecret: 'second' });
    });
    expect(readLocalSecrets(f.paths)).toEqual({ ...before, GITHUB_CLIENT_ID: 'Iv1.second', GITHUB_CLIENT_SECRET: 'second', GITHUB_APP_PRIVATE_KEY: rotatedKey });
  });
});
