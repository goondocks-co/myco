import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { run } from '@myco/cli/setup.js';
import { type SetupDeps } from '@myco/setup/steps.js';
import { observeSetup } from '@myco/setup/observe.js';
import { readSetupFile, setupFilePath } from '@myco/setup/answers.js';
import { SETUP_APP } from './fixtures/github.js';
import { ownerDeployment, ACCOUNT, HOSTED_URL } from './fixtures/owner-deployment.js';
import { writeSignInPending } from '@myco/server/github-app.js';
import { peekDeploymentRecord, writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { peekLocalPaths, readLocalSecrets, createLocalDeployment, DEFAULT_LOCAL_RECORD } from '@myco/server/local.js';
import { fakeFetch, freshJourney, snapshot } from './fixtures/journey-harness.js';

let root: string;
let home: string;
let project: string;
let lines: string[];
let errors: string[];
const closers: (() => void | Promise<void>)[] = [];
beforeEach(() => {
  ({ root, home, project, lines, errors } = freshJourney());
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});
const base = (): SetupDeps => ({ mycoHome: home, cwd: project, ask: async () => null, agents: () => [], stdout: line => lines.push(line), stderr: line => errors.push(line), runnerDeps: { detect: () => [{ id: 'claude', installed: true, authenticated: true }] } });

describe('new owner journeys (a) and (b)', () => {
  it('shows the private owner link only on stdout, never in setup.json or logs, when the opener is missing', async () => {
    const logs: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...args) => { logs.push(args.join(' ')); });
    closers.push(() => { log.mockRestore(); });
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    const deps = { ...base(), ...server.deps, sleep: async () => {}, openUrl: async (url: string) => {
      if (!new globalThis.URL(url).hash) return server.openUrl(url);
      await server.openUrl(url);
      throw new Error('fixture missing opener');
    } };
    expect(await run(['--create', 'cloudflare', '--account-id', ACCOUNT, '--yes', '--new', 'Opener', '--no-agents', '--no-runner'], deps)).toBe(0);
    expect(lines.filter(line => line.includes('/link#'))).toHaveLength(1);
    expect(lines.join('\n')).toContain('works once; keep it private');
    expect(lines.join('\n')).toMatch(/Expires: \d{4}-/);
    expect(errors.join('\n')).not.toContain('/link#');
    expect(logs.join('\n')).not.toContain('/link#');
    expect(fs.readFileSync(setupFilePath(home), 'utf8')).not.toContain('/link#');
  });

  it('asks for each Cloudflare login occurrence instead of saving standing consent', async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    const questions: string[] = [];
    const deps = { ...base(), ...server.deps, sleep: async () => {}, ask: async (question: string) => { questions.push(question); return 'yes'; } };
    expect(await run(['--create', 'cloudflare', '--account-id', ACCOUNT, '--yes', '--new', 'Login', '--no-agents', '--no-runner'], deps)).toBe(0);
    for (let occurrence = 0; occurrence < 2; occurrence++) {
      server.signOutWrangler();
      expect(await run([], deps)).toBe(0);
    }
    expect(questions.filter(question => question.startsWith('Sign in to Cloudflare'))).toHaveLength(2);
    expect(questions.filter(question => question.startsWith('Update it automatically'))).toHaveLength(1);
    expect(server.sqlite.query('SELECT automatic FROM server_update_policy').get()).toEqual({ automatic: 1 });
    expect(readSetupFile(home).consented['cloudflare.login']).toBeUndefined();
  });

  it('asks for each native service stop occurrence instead of saving standing consent', async () => {
    const server = ownerDeployment(root, home, 'local', 'http://127.0.0.1:8787');
    closers.push(server.close);
    const questions: string[] = [];
    const deps: SetupDeps = { ...base(), ...server.deps, sleep: async () => {}, ask: async question => { questions.push(question); return 'yes'; } };
    expect(await run(['--create', 'local', '--serve', 'service', '--yes', '--new', 'Stop', '--no-agents', '--no-runner'], deps)).toBe(0);
    server.platform.dispose();
    await writeSignInPending({ kind: 'local', paths: peekLocalPaths(home) }, SETUP_APP, 'http://127.0.0.1:8787');
    for (let occurrence = 0; occurrence < 2; occurrence++) {
      expect(await run([], { ...deps, registerApp: async () => { throw new Error('fixture registration still pending'); } })).toBe(2);
    }
    expect(questions.filter(question => question.startsWith('This stops your Myco'))).toHaveLength(2);
    expect(readSetupFile(home).consented['local.stop']).toBeUndefined();
  });

  it('pins account mismatch before running any Cloudflare command', async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    writeDeploymentRecord({ accountId: 'b'.repeat(32), workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: null, deployedAt: new Date(0).toISOString() }, home);
    const recordFile = path.join(home, 'server', 'cloudflare', 'record.json');
    const before = fs.readFileSync(recordFile);
    expect(await run(['--create', 'cloudflare', '--account-id', ACCOUNT, '--yes'], { ...base(), ...server.deps })).toBe(2);
    expect(errors.at(-1)).toBe(`myco setup: deployment.create (${home}) unavailable: Selected Cloudflare account does not match the Deployment record; keep its --account-id. Restore access, then run myco setup again.`);
    expect(server.commands).toEqual([]);
    expect(peekDeploymentRecord(home)?.accountId).toBe('b'.repeat(32));
    expect(fs.readFileSync(recordFile)).toEqual(before);
  });

  it('pins the refusal to change an existing native port and keeps its keys', async () => {
    const server = ownerDeployment(root, home, 'local', 'http://127.0.0.1:8787');
    closers.push(server.close);
    createLocalDeployment(DEFAULT_LOCAL_RECORD, { library: null, vec0: null }, peekLocalPaths(home));
    const keys = readLocalSecrets(peekLocalPaths(home));
    expect(await run(['--create', 'local', '--port', '8788', '--serve', 'terminal', '--yes'], { ...base(), ...server.deps })).toBe(2);
    expect(errors.at(-1)).toBe('myco setup: This Deployment uses port 8787; run myco setup --port 8787.');
    expect(readLocalSecrets(peekLocalPaths(home))).toEqual(keys);
    expect(server.platform.commands).toEqual([]);
  });

  for (const target of ['cloudflare', 'local'] as const) it(`an expired ${target} owner link is replaced with consent and completes`, async () => {
    const address = target === 'local' ? 'http://127.0.0.1:8787' : HOSTED_URL;
    const server = ownerDeployment(root, home, target, address);
    closers.push(server.close);
    let expired = false;
    let opens = 0;
    const deps: SetupDeps = { ...base(), ...server.deps, now: () => Date.now() + (expired ? 16 * 60_000 : 0), sleep: async () => {},
      openUrl: async url => {
        if (new globalThis.URL(url).hash && ++opens === 1) { expired = true; return; }
        expired = false;
        await server.openUrl(url);
      },
    };
    expect(await run(['--create', target, ...(target === 'local' ? ['--serve', 'service'] : ['--account-id', ACCOUNT]), '--yes', '--new', 'Expiry', '--no-agents', '--no-runner'], deps)).toBe(0);
    expect(errors).toEqual([]);
    expect(opens).toBe(2);
    expect(server.links).toHaveLength(1);
    if (target === 'local') expect(server.platform.commands.some(command => command.includes('unload'))).toBe(true);
  });

  for (const target of ['local', 'cloudflare'] as const) it(`create ${target} status on an absent home is read-only and makes no provider requests`, async () => {
    const before = snapshot(root);
    expect(await run(['--status', '--json', '--create', target], { ...base(), fetch: fakeFetch(async () => { throw new Error('network forbidden'); }), cloudflare: { runner: { run: async command => ({ code: 0, stdout: command === 'node' ? 'v26.0.0' : '4.124.0', stderr: '' }) } }, local: { native: { library: null, vec0: null }, service: { runner: () => { throw new Error('service forbidden'); } } } })).toBe(3);
    expect(snapshot(root)).toEqual(before);
    const observations = JSON.parse(lines.at(-1)!).observations as Awaited<ReturnType<typeof observeSetup>>;
    expect(observations.find(fact => fact.id === 'deployment.create')?.state).toBe('absent');
  });
});
