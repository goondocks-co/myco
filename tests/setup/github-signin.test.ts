import { fakeWranglerRunner } from '../server/helpers/wrangler.js';
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncResource } from 'node:async_hooks';
import {
  registerGitHubApp, signInPendingPath,
  signInState, writeSignInPending, discardSignInPending, type RegisterOptions, type SignInTarget,
} from '@myco/server/github-app.js';
import { writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { createLocalDeployment, DEFAULT_LOCAL_RECORD, readLocalSecrets, resolveLocalPaths } from '@myco/server/local.js';
import { LocalVolume, volumeIdentity } from '@myco/server/local-volume.js';
import { createBunHandler, type BunHandler } from '@myco-server-worker/entry/bun.js';
import { SESSION_COOKIE } from '@myco-server-worker/auth/owner/cookie.js';
import { OAUTH_STATE_COOKIE } from '@myco-server-worker/auth/owner/github.js';
import type { CommandRunner } from '@myco/server/runner.js';
import { fakeGitHub, SETUP_APP } from './fixtures/github.js';
import { atomicWriteFileSync } from '@myco/utils/atomic-write.js';
import { APP_NAME_MAX } from '@goondocks/myco-shared/github-app-setup';
import { convertedBeforeInstall } from './fixtures/interrupted-state.js';

const URL_ = 'https://setup.invalid';
/** The one public read the command makes to identify a configured App: its page at the slug `Myco (setup.invalid)` implies. */
const PUBLIC_LOOKUP = 'https://api.github.com/apps/myco-setup-invalid';
const roots: string[] = [];
const handlers: BunHandler[] = [];
afterEach(async () => {
  for (const handler of handlers.splice(0)) await handler.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fresh() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-signin-'));
  roots.push(root);
  return root;
}
function responseFetch(answer: () => Response | Promise<Response>): typeof fetch {
  return Object.assign(async () => answer(), { preconnect: () => {} });
}
function redirect(clientId = SETUP_APP.clientId, callback = `${URL_}/auth/callback`) {
  return new Response(null, { status: 302, headers: { location: `https://github.com/login/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(callback)}` } });
}

describe('sign-in observations', () => {
  it('requires GitHub, a client id and the Deployment callback for configured', async () => {
    let request!: Request;
    const fetchImpl: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      request = new Request(input, init);
      return redirect();
    }, { preconnect: () => {} });
    expect(await signInState(`${URL_}/`, fetchImpl)).toEqual({ kind: 'configured', clientId: SETUP_APP.clientId });
    expect(request.redirect).toBe('manual');
    expect(request.signal.aborted).toBe(false);
    expect(await signInState(URL_, responseFetch(() => redirect(SETUP_APP.clientId, 'https://other.invalid/auth/callback')))).toMatchObject({ kind: 'unavailable' });
    for (const location of ['bad', 'https://other.invalid/login']) {
      expect(await signInState(URL_, responseFetch(() => new Response(null, { status: 302, headers: { location } })))).toMatchObject({ kind: 'unavailable' });
    }
  });
});

function hosted() {
  const home = fresh();
  const record = { accountId: 'a'.repeat(32), workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: null, deployedAt: '2026-10-10T00:00:00Z', url: URL_ };
  writeDeploymentRecord(record, home);
  const target: SignInTarget = { kind: 'cloudflare', record, mycoHome: home };
  const github = fakeGitHub();
  const installs: Record<string, string>[] = [];
  let installed = false;
  let liveClient = SETUP_APP.clientId;
  let interrupt: 'before-install' | 'after-install' | null = null;
  const runner: CommandRunner = fakeWranglerRunner({ async run(_command, args, options) {
    if (args.includes('bulk')) {
      const values = JSON.parse(options!.input!);
      expect(fs.statSync(`${signInPendingPath(target)}${values.GITHUB_CLIENT_ID === undefined ? '.key' : ''}`).mode & 0o777).toBe(0o600);
      if (interrupt === 'before-install') { interrupt = null; throw new Error('interrupted before install'); }
      installs.push(values);
      if (values.GITHUB_CLIENT_ID !== undefined) liveClient = values.GITHUB_CLIENT_ID;
      installed = true;
      if (interrupt === 'after-install') { interrupt = null; throw new Error('interrupted after install'); }
    } else if (args.includes('secret') && args.includes('list')) {
      const names = new Set(installs.flatMap((values) => Object.keys(values)));
      return { code: 0, stdout: JSON.stringify([...names].map((name) => ({ name, type: 'secret_text' }))), stderr: '' };
    } else expect(args).toEqual(['--no-install', 'wrangler', '--version']);
    return { code: 0, stdout: '', stderr: '' };
  } });
  const fetchImpl: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${URL_}/auth/login`) return installed ? redirect(liveClient) : Response.json({ error: 'sign_in_unconfigured' }, { status: 401 });
    return github.registrationFetch(input, init);
  }, { preconnect: () => {} });
  const options: RegisterOptions = { url: URL_, target, runner, fetchImpl, timeoutMs: 2000,
    openUrl: async () => { throw new Error('unexpected second registration'); } };
  return { options, github, installs, interruptAt: (at: typeof interrupt) => { interrupt = at; }, alreadyConfigured: (clientId = SETUP_APP.clientId) => { installed = true; liveClient = clientId; } };
}

async function registerThroughBrowser(options: RegisterOptions) {
  return registerGitHubApp({ ...options, openUrl: async (url) => {
    const html = await (await fetch(url)).text();
    const state = /state=([A-Za-z0-9_%-]+)/.exec(html)![1];
    await fetch(`${new URL(url).origin}/callback?state=${state}&code=setup-conversion`);
  } });
}

describe('durable registration recovery', () => {
  for (const step of ['conversion', 'before-install', 'after-install'] as const) it(`resumes an interruption at ${step} without creating another app`, async () => {
    const f = hosted();
    if (step !== 'conversion') f.interruptAt(step);
    await expect(registerThroughBrowser({ ...f.options, log: step === 'conversion' ? (line) => { if (line.startsWith('Installing ')) throw new Error('interrupted after conversion'); } : undefined })).rejects.toThrow(/interrupted|installation did not finish/);
    const file = signInPendingPath(f.options.target);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ clientId: SETUP_APP.clientId, clientSecret: SETUP_APP.clientSecret, url: URL_ });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect((await registerGitHubApp(f.options)).verified).toEqual({ ok: true });
    expect(Object.assign({}, ...f.installs)).toEqual({ GITHUB_CLIENT_ID: SETUP_APP.clientId, GITHUB_CLIENT_SECRET: SETUP_APP.clientSecret, GITHUB_APP_PRIVATE_KEY: SETUP_APP.privateKey });
    expect(f.github.calls.filter((call) => !call.url.endsWith('/app'))).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses another callback origin, names the file and preserves its bytes', async () => {
    const f = hosted();
    await writeSignInPending(f.options.target, SETUP_APP, URL_);
    const file = signInPendingPath(f.options.target);
    const before = fs.readFileSync(file);
    await expect(registerGitHubApp({ ...f.options, url: 'https://other.invalid' })).rejects.toThrow(file);
    await expect(registerGitHubApp({ ...f.options, url: 'https://other.invalid' })).rejects.toThrow('--discard-pending');
    expect(fs.readFileSync(file)).toEqual(before);
    expect(f.github.calls.filter((call) => !call.url.endsWith('/app'))).toHaveLength(0);
    expect(f.installs).toHaveLength(0);
  });

  it('keeps pending credentials on an unavailable observation and refuses corrupt or public state', async () => {
    const f = hosted();
    await writeSignInPending(f.options.target, SETUP_APP, URL_);
    const file = signInPendingPath(f.options.target);
    const before = fs.readFileSync(file);
    await expect(registerGitHubApp({ ...f.options, fetchImpl: responseFetch(() => new Response(null, { status: 503 })) })).rejects.toThrow(/Could not check GitHub sign-in/);
    expect(fs.readFileSync(file)).toEqual(before);
    fs.chmodSync(file, 0o644);
    await expect(registerGitHubApp(f.options)).rejects.toThrow(file);
    await expect(registerGitHubApp(f.options)).rejects.toThrow('--discard-pending');
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, '{broken');
    await expect(registerGitHubApp(f.options)).rejects.toThrow(file);
    expect(f.installs).toHaveLength(0);
  });

  it('preserves a different live sign-in App and permits explicit existing-app replacement', async () => {
    const f = hosted();
    await writeSignInPending(f.options.target, SETUP_APP, URL_);
    const file = signInPendingPath(f.options.target);
    const before = fs.readFileSync(file);
    f.alreadyConfigured('different-live-client');
    const result = await registerGitHubApp(f.options).then(() => null, (error: Error) => error.message);
    for (const detail of [file, SETUP_APP.clientId, 'different-live-client', '--discard-pending', '--private-key-file']) expect(result).toContain(detail);
    expect(f.installs).toHaveLength(0);
    expect(f.github.calls.filter((call) => !call.url.endsWith('/app'))).toHaveLength(0);
    expect(fs.readFileSync(file)).toEqual(before);
    expect((await registerGitHubApp({ ...f.options, existing: SETUP_APP })).verified.ok).toBe(true);
    expect(Object.assign({}, ...f.installs)).toMatchObject({ GITHUB_CLIENT_ID: SETUP_APP.clientId, GITHUB_CLIENT_SECRET: SETUP_APP.clientSecret });
  });

  it('preserves the prior journal when atomic publication fails', async () => {
    const f = hosted();
    await writeSignInPending(f.options.target, SETUP_APP, URL_);
    const file = signInPendingPath(f.options.target);
    const before = fs.readFileSync(file);
    const rename = fs.renameSync;
    const publish = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === file) throw new Error('interrupted publication');
      rename(from, to);
    });
    try {
      await expect(registerGitHubApp({ ...f.options, existing: { ...SETUP_APP, clientSecret: 'regenerated' } })).rejects.toThrow('interrupted publication');
    } finally { publish.mockRestore(); }
    expect(fs.readFileSync(file)).toEqual(before);
    expect(f.installs).toHaveLength(0);
  });

  it('discards sign-in and key journal tempfiles and preserves neighboring files', async () => {
    const f = hosted();
    const file = signInPendingPath(f.options.target);
    const strays = [`${file}.123.abc123.tmp`, `${file}.tmp-123-deadbeef`, `${file}.key.tmp-123-deadbeef`];
    for (const stray of strays) fs.writeFileSync(stray, SETUP_APP.clientSecret, { mode: 0o600 });
    const neighbor = path.join(path.dirname(file), 'other.tmp');
    fs.writeFileSync(neighbor, 'keep');
    await discardSignInPending(f.options.target, () => {});
    for (const stray of strays) expect(fs.existsSync(stray)).toBe(false);
    expect(fs.readFileSync(neighbor, 'utf8')).toBe('keep');
  });

  it('recovers an interrupted --existing install and refuses replacing another pending client', async () => {
    const f = hosted();
    f.interruptAt('before-install');
    await expect(registerGitHubApp({ ...f.options, existing: SETUP_APP })).rejects.toThrow(/interrupted|installation did not finish/);
    await expect(registerGitHubApp({ ...f.options, existing: { clientId: 'another', clientSecret: 'regenerated' } })).rejects.toThrow(/different client id/);
    expect((await registerGitHubApp(f.options)).verified.ok).toBe(true);
    expect(f.github.calls.filter((call) => !call.url.endsWith('/app') && call.url !== PUBLIC_LOOKUP)).toHaveLength(0);
    expect(f.installs.filter(value => value.GITHUB_CLIENT_ID)).toHaveLength(1);
  });

  it('installs sign-in before App verification and replays its separate key journal after GitHub recovers', async () => {
    const f = hosted();
    const logs: string[] = [];
    const fetchImpl: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://api.github.com/app') throw new TypeError('GitHub unreachable');
      return f.options.fetchImpl!(input, init);
    }, { preconnect: () => {} });
    expect((await registerThroughBrowser({ ...f.options, fetchImpl, log: line => logs.push(line) })).verified.ok).toBe(true);
    expect(Object.assign({}, ...f.installs)).toEqual({ GITHUB_CLIENT_ID: SETUP_APP.clientId, GITHUB_CLIENT_SECRET: SETUP_APP.clientSecret });
    expect(logs.join('\n')).toContain('Repository access still needs the App’s private key');
    expect(logs.join('\n')).toContain('--private-key-file');
    expect(fs.existsSync(signInPendingPath(f.options.target))).toBe(false);
    expect((await registerGitHubApp(f.options)).repositoryAccess).toBe('installed');
    expect(Object.assign({}, ...f.installs)).toMatchObject({ GITHUB_APP_PRIVATE_KEY: SETUP_APP.privateKey });
  });

  it('holds registration ownership through a conversion begun before the browser deadline', async () => {
    const f = hosted();
    const independent = new AsyncResource('independent-registration');
    const fetchImpl: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/conversions')) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        await expect(independent.runInAsyncScope(() => registerGitHubApp(f.options))).rejects.toThrow(/in use/);
      }
      return f.options.fetchImpl!(input, init);
    }, { preconnect: () => {} });
    expect((await registerThroughBrowser({ ...f.options, fetchImpl, timeoutMs: 200 })).verified.ok).toBe(true);
    expect(f.github.calls.filter((call) => !call.url.endsWith('/app'))).toHaveLength(1);
  });

  it('replays an installed native journal when the actual key is absent', async () => {
    const paths = resolveLocalPaths(fresh());
    const url = 'http://127.0.0.1:18806';
    createLocalDeployment({ ...DEFAULT_LOCAL_RECORD, port: 18806 }, { library: null, vec0: null }, paths);
    const target: SignInTarget = { kind: 'local', paths };
    const record = await writeSignInPending(target, SETUP_APP, url);
    atomicWriteFileSync(signInPendingPath(target), JSON.stringify({ ...record, installed: true }), { mode: 0o600, durable: true });
    const result = await registerGitHubApp({ url, target, fetchImpl: fakeGitHub().registrationFetch,
      openUrl: async () => { throw new Error('must not register again'); }, timeoutMs: 1000 });
    expect(result.verified).toMatchObject({ pendingStart: true });
    expect(readLocalSecrets(paths).GITHUB_APP_PRIVATE_KEY).toBe(SETUP_APP.privateKey);
    expect(fs.existsSync(signInPendingPath(target))).toBe(false);
  });

  it('resumes the PR B artifact on a stopped native Deployment, clears its journal after writing secrets and exercises real OAuth with fake GitHub', async () => {
    const home = fresh();
    const paths = resolveLocalPaths(home);
    const url = 'http://127.0.0.1:18806';
    createLocalDeployment({ ...DEFAULT_LOCAL_RECORD, port: 18806 }, { library: null, vec0: null }, paths);
    const github = fakeGitHub();
    const artifact = await convertedBeforeInstall(home, github.registrationFetch, url);
    const target: SignInTarget = { kind: 'local', paths };
    const options: RegisterOptions = { url, target, fetchImpl: github.registrationFetch, openUrl: async () => { throw new Error('must not register again'); } };
    expect((await registerGitHubApp(options)).verified).toMatchObject({ pendingStart: true });
    expect(readLocalSecrets(paths)).toMatchObject({ GITHUB_CLIENT_ID: SETUP_APP.clientId, GITHUB_CLIENT_SECRET: SETUP_APP.clientSecret, GITHUB_APP_PRIVATE_KEY: SETUP_APP.privateKey });
    expect(fs.existsSync(artifact.file)).toBe(false);
    const secrets = readLocalSecrets(paths);
    const handler = await createBunHandler({ databasePath: paths.databasePath, blobDir: path.join(paths.root, 'blobs'), header: 'x-forwarded-for', wakeLoop: false,
      GITHUB_CLIENT_ID: secrets.GITHUB_CLIENT_ID!, GITHUB_CLIENT_SECRET: secrets.GITHUB_CLIENT_SECRET!, SESSION_SECRET: secrets.SESSION_SECRET!, fetchImpl: github.fetchImpl });
    handlers.push(handler);
    const transport: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin !== url) throw new Error('real network fallback');
      return handler.fetch(new Request(request, { headers: { 'x-forwarded-for': '192.0.2.1' } }));
    }, { preconnect: () => {} });
    const serving = await new LocalVolume(paths).serve({ pending: () => false, startup: () => {}, identity: () => volumeIdentity(paths.databasePath, () => null), start: async () => ({ stop: async () => {} }) });
    try {
      expect(await signInState(url, transport)).toEqual({ kind: 'configured', clientId: SETUP_APP.clientId });
      const login = await transport(`${url}/auth/login`);
      const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
      const callback = await handler.fetch(new Request(`${url}/auth/callback?code=owner&state=${encodeURIComponent(state)}`, {
        headers: { 'x-forwarded-for': '192.0.2.1', cookie: `${OAUTH_STATE_COOKIE}=${state}` },
      }));
      expect(callback.status).toBe(302);
      expect(callback.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
    } finally { await serving.stop(); }
  });
});

describe('GitHub App names', () => {
  it('refuses empty or overlong explicit names and invalid credentials before opening GitHub', async () => {
    const f = hosted();
    for (const name of ['', 'x'.repeat(APP_NAME_MAX + 1)]) await expect(registerGitHubApp({ ...f.options, name })).rejects.toThrow(/--name/);
    for (const clientSecret of ['', 'bad\nsecret']) await expect(registerGitHubApp({ ...f.options, existing: { clientId: 'id', clientSecret } })).rejects.toThrow(/single-line/);
    expect(f.github.calls.filter((call) => !call.url.endsWith('/app'))).toHaveLength(0);
    expect(f.installs).toHaveLength(0);
  });
});
