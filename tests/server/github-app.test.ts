/**
 * Sign-in that sets itself up: the manifest the operator's machine sends to
 * GitHub, the loopback exchange that brings the credentials back, and how each
 * target holds them. Every assertion is on what leaves the process — the argv
 * and stdin a runner receives, the bytes on disk, the HTTP the fake GitHub
 * sees — never on a live registration.
 */
import { APP_KEY, APP_PEM, APP_RESPONSE } from '../setup/fixtures/github.js';
import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  convertManifestCode, defaultAppName, installSignInSecrets, isDeploymentUrl, manifestFor, manifestFormAction, manifestPage,
  registerGitHubApp, RegistrationRefused, resolveSignInTarget, verifySignIn, signInPendingPath,
} from '@myco/server/github-app.js';
import { deploymentRecordPath, putWorkerSecrets, writeDeploymentRecord, WranglerAbsent } from '@myco/server/cloudflare.js';
import { systemRunner, type CommandRunner, type CommandResult, type RunOptions } from '@myco/server/runner.js';

interface Call { command: string; args: string[]; options?: RunOptions }
let calls: Call[] = [];
const runner = (answer: (call: Call) => Partial<CommandResult> = () => ({})): CommandRunner => ({
  async run(command, args, options) {
    const call = { command, args: [...args], options };
    if (command === 'node') return { code: 0, stdout: 'v26.0.0', stderr: '' };
    calls.push(call);
    // Compose answers the union of the bundle and the operator's override.
    if (args.includes('--services')) return { code: 0, stdout: 'server\nharness\n', stderr: '' };
    return { code: 0, stdout: args.includes('--version') ? '4.124.0' : '', stderr: '', ...answer(call) };
  },
});
beforeEach(() => { calls = []; });

const URL_ = 'https://myco.example.co';
const ACCOUNT = 'b134c2135129c4800082e677fbffb286';
const RECORD = { accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: null, deployedAt: '2026-08-29T00:00:00Z' };

describe('the manifest', () => {
  it('asks GitHub for a public app with the Deployment callback, read-only repository permissions and no webhook delivery', async () => {
    const manifest = manifestFor({ url: `${URL_}/`, name: await defaultAppName(`${URL_}/`), redirectUrl: 'http://127.0.0.1:4242/callback' });
    expect(manifest).toEqual({
      name: 'Myco (myco.example.co)', url: URL_, redirect_url: 'http://127.0.0.1:4242/callback',
      callback_urls: [`${URL_}/auth/callback`], setup_url: `${URL_}/auth/github-app/installed`, setup_on_update: true, public: true,
      default_permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' },
    });
    expect(manifestFor({ url: URL_, name: 'Team sign-in', redirectUrl: 'http://127.0.0.1:1/callback' }).name).toBe('Team sign-in');
  });

  it('posts to the operator account or the organization named, carrying the state', () => {
    expect(manifestFormAction(undefined, 'n0nce')).toBe('https://github.com/settings/apps/new?state=n0nce');
    expect(manifestFormAction('goondocks-co', 'n0nce')).toBe('https://github.com/organizations/goondocks-co/settings/apps/new?state=n0nce');
  });

  it('renders one form whose manifest field is the JSON, escaped for the attribute', () => {
    const manifest = manifestFor({ url: URL_, name: 'Myco (myco.example.co)', redirectUrl: 'http://127.0.0.1:1/callback' });
    const page = manifestPage(manifest, manifestFormAction(undefined, 's'));
    expect(page).toContain('action="https://github.com/settings/apps/new?state=s"');
    expect(page).toContain('name="manifest"');
    const value = /name="manifest" value="([^"]*)"/.exec(page)![1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    expect(JSON.parse(value)).toEqual(manifest);
    expect(page.match(/<form/g)).toHaveLength(1);
  });

  it('refuses a name past GitHub\'s 34 characters before listening, naming --name', async () => {
    await expect(registerGitHubApp({ url: 'https://myco-server.example-account.workers.dev', name: 'x'.repeat(35), target: { kind: 'cloudflare', record: RECORD }, runner: runner() })).rejects.toThrow(/34 characters.*--name/);
    expect(calls).toEqual([]);
  });

  it('admits https, and plain http to a loopback literal only', () => {
    expect(isDeploymentUrl('https://myco.example.co')).toBe(true);
    expect(isDeploymentUrl('http://127.0.0.1:18787')).toBe(true);
    expect(isDeploymentUrl('http://127.12.34.56:18787')).toBe(true);
    expect(isDeploymentUrl('http://[::1]:18787')).toBe(true);
    expect(isDeploymentUrl('http://myco.example.co')).toBe(false);
    expect(isDeploymentUrl('http://localhost:18787')).toBe(false);
    expect(isDeploymentUrl('not a url')).toBe(false);
  });
});

/** A fake GitHub: converts one code into one app, records every request. */
function fakeGitHub(app: Partial<{ name: string; owner: { login: string; id?: number; type?: string } | null; pem: string | undefined }> = {}) {
  const requests: { url: string; method: string }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, method: init?.method ?? 'GET' });
    if (url === 'https://api.github.com/app') return Response.json({ ...APP_RESPONSE, client_id: 'Iv1.deadbeef', slug: 'myco-myco-example-co', owner: { id: 31337, login: 'goondocks-co', type: 'Organization' } });
    // https://docs.github.com/en/rest/apps/apps#create-a-github-app-from-a-manifest
    if (/\/app-manifests\/good\/conversions$/.test(url) && init?.method === 'POST') {
      return Response.json({ id: 1, slug: 'myco-myco-example-co', name: 'Myco (myco.example.co)', html_url: 'https://github.com/apps/myco-myco-example-co', client_id: 'Iv1.deadbeef', client_secret: 's3cr3t', webhook_secret: 'w', pem: APP_PEM, owner: { id: 31337, login: 'goondocks-co', type: 'Organization' }, ...app }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe('the conversion', () => {
  it('posts the code to GitHub and reads the credentials, retaining the downloaded key and discarding the webhook secret', async () => {
    const gh = fakeGitHub();
    const app = await convertManifestCode('good', gh.fetchImpl);
    expect(app).toEqual({ clientId: 'Iv1.deadbeef', clientSecret: 's3cr3t', privateKeyPem: APP_PEM, slug: 'myco-myco-example-co', htmlUrl: 'https://github.com/apps/myco-myco-example-co', name: 'Myco (myco.example.co)', ownerLogin: 'goondocks-co',
      owner: { id: 31337, login: 'goondocks-co', type: 'Organization' } });
    expect(gh.requests).toEqual([{ url: 'https://api.github.com/app-manifests/good/conversions', method: 'POST' }]);
    await expect(convertManifestCode('stale', gh.fetchImpl)).rejects.toThrow(RegistrationRefused);
    expect(await convertManifestCode('good', fakeGitHub({ pem: undefined }).fetchImpl)).toMatchObject({ clientId: 'Iv1.deadbeef', clientSecret: 's3cr3t' });
  });
});

describe('installing the credentials', () => {
  it('Cloudflare: one `secret bulk` naming the Worker, both values on stdin, the account pinned, in the binary\'s own directory, after the wrangler presence check', async () => {
    const r = runner();
    const home = mkdtempSync(join(tmpdir(), 'myco-github-secrets-'));
    await installSignInSecrets({ kind: 'cloudflare', record: RECORD, mycoHome: home }, { clientId: 'Iv1.x', clientSecret: 's' }, r);
    // The service list Compose is asked for is a read, not an act.
    expect(calls.filter((c) => !c.args.includes('--services')).map((c) => [c.command, ...c.args])).toEqual([
      ['npx', '--no-install', 'wrangler', '--version'],
      ['npx', '--no-install', 'wrangler', 'secret', 'bulk', '--name', 'myco-server'],
    ]);
    // GATE: wrangler walks UP from its working directory for a configuration, so
    // every command here runs in the directory beside the record — the binary's
    // own, holding none — and not wherever the operator stands.
    for (const call of calls) expect({ args: call.args.join(' '), cwd: call.options?.cwd }).toEqual({ args: call.args.join(' '), cwd: dirname(deploymentRecordPath(home)) });
    const bulk = calls[1]!;
    expect(bulk.options?.env?.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT);
    expect(JSON.parse(bulk.options?.input ?? '')).toEqual({ GITHUB_CLIENT_ID: 'Iv1.x', GITHUB_CLIENT_SECRET: 's' });
    expect(bulk.args.join(' ')).not.toContain('s3cr3t');
  });

  it('Cloudflare: refuses before sending anything when wrangler is not installed, so npx cannot read the secrets as an answer to its own prompt', async () => {
    const r = runner((call) => (call.args.includes('--no-install') ? { code: 1, stderr: 'npm error canceled' } : {}));
    await expect(putWorkerSecrets({ accountId: ACCOUNT, workerName: 'w', runner: r }, { GITHUB_CLIENT_ID: 'a', GITHUB_CLIENT_SECRET: 'b' })).rejects.toThrow(WranglerAbsent);
    expect(calls).toHaveLength(1);
  });

  it('the real runner hands `input` to the child on stdin', async () => {
    const result = await systemRunner().run('cat', [], { input: '{"a":1}' });
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 0, stdout: '{"a":1}' });
  });
});

describe('verifying sign-in', () => {
  const login = (location: string | null, status = 302) => (async () => new Response(null, { status, headers: location === null ? {} : { location } })) as unknown as typeof fetch;
  const ok = `https://github.com/login/oauth/authorize?client_id=Iv1.x&redirect_uri=${encodeURIComponent(`${URL_}/auth/callback`)}&state=s`;

  it('accepts only a 302 to GitHub carrying the new client id and the Deployment callback', async () => {
    expect(await verifySignIn(URL_, 'Iv1.x', { fetchImpl: login(ok), attempts: 1 })).toEqual({ ok: true });
    expect((await verifySignIn(URL_, 'Iv1.x', { fetchImpl: login(null, 401), attempts: 1, pauseMs: 0 })).ok).toBe(false);
    expect((await verifySignIn(URL_, 'Iv1.x', { fetchImpl: login(ok, 200), attempts: 1 })).ok).toBe(false);
    expect((await verifySignIn(URL_, 'Iv1.other', { fetchImpl: login(ok), attempts: 1 })).ok).toBe(false);
    const foreign = `https://github.com/login/oauth/authorize?client_id=Iv1.x&redirect_uri=${encodeURIComponent('https://elsewhere.example/auth/callback')}`;
    const result = await verifySignIn(URL_, 'Iv1.x', { fetchImpl: login(foreign), attempts: 1 });
    expect(result).toEqual({ ok: false, reason: `the Deployment's callback is https://elsewhere.example/auth/callback, not ${URL_}/auth/callback` });
    const notGitHub = await verifySignIn(URL_, 'Iv1.x', { fetchImpl: login('https://example.com/authorize?client_id=Iv1.x'), attempts: 1 });
    expect(notGitHub.ok).toBe(false);
  });

  it('retries while the secrets propagate', async () => {
    let n = 0;
    const flaky = (async () => { n += 1; return n < 3 ? new Response(null, { status: 401 }) : new Response(null, { status: 302, headers: { location: ok } }); }) as unknown as typeof fetch;
    expect(await verifySignIn(URL_, 'Iv1.x', { fetchImpl: flaky, attempts: 3, pauseMs: 0 })).toEqual({ ok: true });
    expect(n).toBe(3);
  });
});

describe('choosing the target', () => {
  it('reads the Cloudflare record and refuses when no Deployment is held', () => {
    const home = mkdtempSync(join(tmpdir(), 'myco-signin-target-'));
    expect(() => resolveSignInTarget(undefined, home)).toThrow('no Deployment');
    writeDeploymentRecord(RECORD, home);
    expect(resolveSignInTarget(undefined, home).kind).toBe('cloudflare');
    expect(() => resolveSignInTarget('compose', home)).toThrow('--target local');
  });
});

describe('the whole flow on a loopback listener', () => {
  /** Drives the browser's part: fetch the form page, then GitHub's redirect to the callback with the state the form carries. */
  async function browse(page: string, stateOf: (html: string) => string | Promise<string>) {
    const form = await fetch(page);
    const html = await form.text();
    const { port } = new URL(page);
    const back = await fetch(`http://127.0.0.1:${port}/callback?code=good&state=${await stateOf(html)}`, { redirect: 'manual' });
    return { form, html, back };
  }
  const stateIn = (html: string): string => /state=([A-Za-z0-9_%-]+)/.exec(html)![1]!;

  it('serves the form once, takes GitHub\'s code with the state it issued, converts it, installs on the target, records the URL, and verifies', async () => {
    const gh = fakeGitHub();
    const home = mkdtempSync(join(tmpdir(), 'myco-flow-'));
    writeDeploymentRecord(RECORD, home);
    const target = resolveSignInTarget(undefined, home);
    writeDeploymentRecord({ ...RECORD, versionId: 'new-version', fleet: 3 }, home);
    const r = runner();
    const okLocation = `https://github.com/login/oauth/authorize?client_id=Iv1.deadbeef&redirect_uri=${encodeURIComponent(`${URL_}/auth/callback`)}`;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `${URL_}/auth/login`) return calls.some((call) => call.args.includes('bulk')) ? new Response(null, { status: 302, headers: { location: okLocation } }) : Response.json({ error: 'sign_in_unconfigured' }, { status: 401 });
      return gh.fetchImpl(input, init);
    }) as typeof fetch;
    const logs: string[] = [];
    let opened!: (url: string) => void;
    const page = new Promise<string>((resolve) => { opened = resolve; });
    const browser = Promise.withResolvers<boolean>();
    const pending = registerGitHubApp({ url: `${URL_}/`, org: 'goondocks-co', target, runner: r, fetchImpl, log: (line) => logs.push(line),
      openUrl: async (url) => { opened(url); return browser.promise; } });
    const pageUrl = await page;
    expect(pageUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{16,}$/);
    expect(new URL(pageUrl).pathname).not.toBe('/callback');
    expect((await fetch(pageUrl, { method: 'HEAD' })).status).toBe(404);
    const { form, html, back } = await browse(pageUrl, async (markup) => {
      const again = await fetch(pageUrl);
      expect({ status: again.status, opened: /already opened once/.test(await again.text()) }).toEqual({ status: 404, opened: true });
      expect((await fetch(`${new URL(pageUrl).origin}/elsewhere`)).status).toBe(404);
      const port = new URL(pageUrl).port;
      expect((await fetch(`http://127.0.0.1:${port}/callback?code=good&state=forged`)).status).toBe(400);
      return stateIn(markup);
    });
    expect(form.status).toBe(200);
    expect(html).toContain('organizations/goondocks-co/settings/apps/new');
    expect(back.status).toBe(200);
    const installPage = await back.text();
    // The browser is not sent to GitHub's install page before the server holds the App's key; the terminal prints it after.
    expect(installPage).not.toContain('installations/new');
    expect(installPage).toContain('Return to the terminal. Once this server holds the App’s key, it prints the link');
    expect(logs.join('\n')).toContain('The link is single-use. Run the command again for a new one.');
    browser.resolve(false);
    const result = await pending;
    await expect(fetch(pageUrl)).rejects.toThrow();
    expect(result).toEqual({ app: { slug: 'myco-myco-example-co', htmlUrl: 'https://github.com/apps/myco-myco-example-co', name: 'Myco (myco.example.co)', clientId: 'Iv1.deadbeef', ownerLogin: 'goondocks-co' }, callbackUrl: `${URL_}/auth/callback`, verified: { ok: true }, signInInstalled: true, repositoryAccess: 'installed' });
    expect(Object.assign({}, ...calls.filter(call => call.args.includes('bulk')).map(call => JSON.parse(call.options!.input!)))).toEqual({ GITHUB_CLIENT_ID: 'Iv1.deadbeef', GITHUB_CLIENT_SECRET: 's3cr3t', GITHUB_APP_PRIVATE_KEY: APP_KEY });
    for (const call of calls) expect({ args: call.args.join(' '), cwd: call.options?.cwd }).toEqual({ args: call.args.join(' '), cwd: dirname(deploymentRecordPath(home)) });
    expect(calls[1]!.options?.env?.WRANGLER_LOG).toBe('log');
    expect(JSON.parse(readFileSync(join(home, 'server', 'cloudflare', 'record.json'), 'utf8')).url).toBe(URL_);
    expect(JSON.parse(readFileSync(join(home, 'server', 'cloudflare', 'record.json'), 'utf8'))).toMatchObject({ versionId: 'new-version', fleet: 3 });
    expect(logs.join('\n')).not.toContain('s3cr3t');
    expect(logs.join('\n')).toContain('owned by goondocks-co');
    const printed = logs.join('\n');
    expect(printed.indexOf('Next: install the App on goondocks-co (an organization): https://github.com/apps/myco-myco-example-co/installations/new/permissions?target_id=31337'))
      .toBeGreaterThan(printed.indexOf('GitHub App key installed.'));
    expect(printed).toContain('all of the account’s, or only the ones you select. Either works');
    expect(printed).toContain('Only an owner of the goondocks-co organization can install the App there; if you are not one, send them this link.');
    expect(JSON.parse(readFileSync(join(home, 'server', 'cloudflare', 'record.json'), 'utf8')).githubApp).toEqual({ slug: 'myco-myco-example-co', owner: { id: 31337, login: 'goondocks-co', type: 'Organization' } });
    expect(logs.join('\n')).not.toContain(pageUrl);
  });

  it('refuses an app owned by someone other than the organization named, installing nothing; a renamed app is accepted and said so', async () => {
    const home = mkdtempSync(join(tmpdir(), 'myco-flow-'));
    writeDeploymentRecord(RECORD, home);
    const okLocation = `https://github.com/login/oauth/authorize?client_id=Iv1.deadbeef&redirect_uri=${encodeURIComponent(`${URL_}/auth/callback`)}`;
    const withLogin = (gh: ReturnType<typeof fakeGitHub>) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `${URL_}/auth/login`) return calls.some((call) => call.args.includes('bulk')) ? new Response(null, { status: 302, headers: { location: okLocation } }) : Response.json({ error: 'sign_in_unconfigured' }, { status: 401 });
      return gh.fetchImpl(input, init);
    }) as typeof fetch;
    const drive = async (opts: { org?: string; app: Parameters<typeof fakeGitHub>[0] }) => {
      let opened!: (url: string) => void;
      const page = new Promise<string>((resolve) => { opened = resolve; });
      const logs: string[] = [];
      const outcome = registerGitHubApp({ url: URL_, org: opts.org, target: resolveSignInTarget(undefined, home), runner: runner(), fetchImpl: withLogin(fakeGitHub(opts.app)), log: (line) => {
        logs.push(line);
        if (line.startsWith('Open this page in your browser')) opened(line.split('\n')[1].trim());
      }, openUrl: async () => false })
        .then((r) => r, (err: unknown) => err);
      const { back } = await browse(await page, stateIn);
      return { back, outcome: await outcome, logs };
    };
    calls = [];
    const foreign = await drive({ org: 'goondocks-co', app: { owner: { login: 'someone-else' } } });
    expect(await foreign.back.text()).not.toContain('installations/new');
    expect({ status: foreign.back.status, refused: foreign.outcome instanceof RegistrationRefused, installs: calls.length, forward: foreign.logs.some((l) => /127\.0\.0\.1:(\d+)\/[^]*ssh -L \1:127\.0\.0\.1:\1 /.test(l)) }).toEqual({ status: 200, refused: true, installs: 0, forward: true });
    expect(existsSync(join(home, 'server', 'cloudflare', 'sign-in-pending.json'))).toBe(false);
    const renamed = await drive({ app: { name: 'Myco sign-in (edited)' } });
    expect({ registered: (renamed.outcome as { app?: { name: string } }).app?.name, said: renamed.logs.some((l) => /edited on GitHub/.test(l)) }).toEqual({ registered: 'Myco sign-in (edited)', said: true });
  });

  it('refuses a URL that is not a Deployment URL before listening', async () => {
    await expect(registerGitHubApp({ url: 'http://myco.example.co', target: { kind: 'cloudflare', record: RECORD }, runner: runner() })).rejects.toThrow(RegistrationRefused);
    expect(calls).toEqual([]);
  });
});

describe('the deployment record', () => {
  it('round-trips the url once an operator has named it', () => {
    const home = mkdtempSync(join(tmpdir(), 'myco-record-'));
    writeDeploymentRecord({ ...RECORD, url: URL_ }, home);
    expect(JSON.parse(readFileSync(join(home, 'server', 'cloudflare', 'record.json'), 'utf8')).url).toBe(URL_);
    writeFileSync(join(home, 'server', 'cloudflare', 'record.json'), JSON.stringify(RECORD));
    expect(resolveSignInTarget('cloudflare', home)).toEqual({ kind: 'cloudflare', record: RECORD, mycoHome: home });
  });
});


it('extends the configured App with a proven key only, refusing wrong identity or missing reads and replaying an unacknowledged installation', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myco-app-import-'));
  writeDeploymentRecord(RECORD, home);
  const target = resolveSignInTarget('cloudflare', home);
  const journal = `${signInPendingPath(target)}.key`;
  const installed: unknown[] = [];
  const logs: string[] = [];
  let response: Omit<typeof APP_RESPONSE, 'permissions'> & { permissions: Record<string, string> } = { ...APP_RESPONSE, client_id: 'live-client' };
  let interrupted = true;
  const fetchImpl: typeof fetch = Object.assign(async (input: RequestInfo | URL) => {
    if (String(input) === `${URL_}/auth/login`) return new Response(null, { status: 302, headers: { location: `https://github.com/login/oauth/authorize?client_id=live-client&redirect_uri=${encodeURIComponent(`${URL_}/auth/callback`)}` } });
    expect(String(input)).toBe('https://api.github.com/app');
    return Response.json(response);
  }, { preconnect: () => {} });
  const commandRunner: CommandRunner = { async run(_command, args, options) {
    if (_command === 'node') return { code: 0, stdout: 'v26.0.0', stderr: '' };
    if (args.includes('--version')) return { code: 0, stdout: '4.124.0', stderr: '' };
    if (args.includes('bulk')) {
      expect(statSync(journal).mode & 0o777).toBe(0o600);
      installed.push(JSON.parse(options!.input!));
      if (interrupted) { interrupted = false; throw new Error('lost acknowledgment'); }
    }
    if (args.includes('secret') && args.includes('list')) return { code: 0, stdout: JSON.stringify(installed.length > 1 ? [{ name: 'GITHUB_APP_PRIVATE_KEY', type: 'secret_text' }] : []), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  } };
  const options = { url: URL_, target, fetchImpl, runner: commandRunner, log: (line: string) => logs.push(line), openUrl: async () => { throw new Error('must preserve existing registration'); } };
  // Sign-in works and no key is held: the key import is the next step.
  expect((await registerGitHubApp(options)).repositoryAccess).toBe('instructions');
  expect(logs.join('\n')).toContain('this server does not hold the GitHub App’s private key yet');
  expect(logs.join('\n')).toContain('myco server github-app --target cloudflare --url https://myco.example.co --private-key-file <downloaded.pem>');
  response = { ...response, client_id: 'another-app' };
  await expect(registerGitHubApp({ ...options, privateKeyPem: APP_PEM })).rejects.toThrow('client id');
  response = { ...response, client_id: 'live-client', permissions: Object.fromEntries(Object.entries(response.permissions).filter(([name]) => name !== 'metadata')) };
  await expect(registerGitHubApp({ ...options, privateKeyPem: APP_PEM })).rejects.toThrow('metadata must be read-only (currently absent)');
  response = { ...APP_RESPONSE, client_id: 'live-client', permissions: { ...APP_RESPONSE.permissions, contents: 'write' } };
  await expect(registerGitHubApp({ ...options, privateKeyPem: APP_PEM })).rejects.toThrow('contents must be read-only (currently write)');
  expect(existsSync(journal)).toBe(false);
  expect(installed).toEqual([]);
  response = { ...APP_RESPONSE, client_id: 'live-client' };
  await expect(registerGitHubApp({ ...options, privateKeyPem: APP_PEM })).rejects.toThrow('installation was not acknowledged');
  expect(existsSync(journal)).toBe(true);
  expect((await registerGitHubApp(options)).repositoryAccess).toBe('installed');
  expect(installed).toEqual([{ GITHUB_APP_PRIVATE_KEY: APP_KEY }, { GITHUB_APP_PRIVATE_KEY: APP_KEY }]);
  expect(existsSync(journal)).toBe(false);
  expect((await verifySignIn(URL_, 'live-client', { fetchImpl, attempts: 1 })).ok).toBe(true);
  // A rerun with the key held: the App owner's install link again, never a new key request.
  logs.length = 0;
  expect((await registerGitHubApp(options)).repositoryAccess).toBe('instructions');
  expect(logs.join('\n')).toContain('This server holds the App’s key. Settings → Repositories shows whether the App is installed: https://myco.example.co/settings/repositories#github-app');
  expect(logs.join('\n')).toContain('Next: install the App on setup-owner (a personal account): https://github.com/apps/setup-fixture/installations/new/permissions?target_id=900000000001');
  expect(logs.join('\n')).not.toContain('private-key-file');
  for (const secret of [APP_KEY, APP_PEM]) expect(logs.join('\n')).not.toContain(secret);
});
