import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { run } from '@myco/cli/setup.js';
import { type SetupDeps } from '@myco/setup/steps.js';
import { observeSetup } from '@myco/setup/observe.js';
import { readSetupFile, saveSetupFile, setupFilePath } from '@myco/setup/answers.js';
import { readDeploymentMembership, readRegistryEntry } from '@myco/member/registry.js';
import { SETUP_APP } from './fixtures/github.js';
import { ownerDeployment, ACCOUNT, HOSTED_URL } from './fixtures/owner-deployment.js';
import { fakeFetch, freshJourney, snapshot } from './fixtures/journey-harness.js';
import { operatorState } from '@myco/runtime/operator-state.js';
import { Database } from 'bun:sqlite';
import { createCloudflareDeployment, planCloudflareDeployment } from '@myco/server/cloudflare-lifecycle.js';
import { peekDeploymentRecord, writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { peekLocalPaths, createLocalDeployment, DEFAULT_LOCAL_RECORD, readLocalSecrets } from '@myco/server/local.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { writeSignInPending } from '@myco/server/github-app.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import path from 'node:path';
import fs from 'node:fs';

const OWNER_JOURNEY_TIMEOUT_MS = 60_000;

const { } = operatorState('cloudflare');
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

describe('owner creation and sign-in', () => {
  for (const target of ['cloudflare', 'local'] as const) {
    const address = target === 'local' ? 'http://127.0.0.1:8787' : HOSTED_URL;
    const flags = () => ['--create', target, ...(target === 'local' ? ['--port', '8787', '--serve', 'service'] : ['--account-id', ACCOUNT]), '--new', 'Owner project', '--no-agents', '--no-runner', '--yes'];
    it(`creates ${target}, links through fake GitHub OAuth, signs in and connects once`, async () => {
      const server = ownerDeployment(root, home, target, address);
      closers.push(server.close);
      const deps = { ...base(), ...server.deps, sleep: async () => {}, loginDeps: { machineId: `owner-${target}` } };
      expect(await run(flags(), deps)).toBe(0);
      expect(errors).toEqual([]);
      const membership = readDeploymentMembership(address, home);
      expect(membership?.memberId).toBeTruthy();
      expect(readRegistryEntry(project, home)?.serverUrl).toBe(address);
      expect(server.links).toHaveLength(1);
      expect(server.github.calls.filter(call => call.url.includes('/conversions'))).toHaveLength(1);
      expect(server.github.calls.filter(call => call.url.includes('/access_token'))).toHaveLength(1);
      expect(server.calls.filter(route => route === '/auth/device/start')).toHaveLength(1);
      expect(server.commands.filter(command => command === 'auth token --json')).toHaveLength(target === 'cloudflare' ? 1 : 0);
      expect(lines.filter(line => line.startsWith('Setup connected'))).toHaveLength(1);
      expect(lines.filter(line => line.includes('/link#'))).toHaveLength(1);
      expect(lines.join('\n')).toContain('works once; keep it private');
      expect(errors.join('\n')).not.toContain('/link#');
      const saved = fs.readFileSync(setupFilePath(home), 'utf8');
      expect(saved).not.toContain('/link#');
      expect(saved).not.toContain(SETUP_APP.clientSecret);
      expect(saved).not.toContain('complete');
      const created = server.commands.filter(command => command.startsWith('d1 create') || command.startsWith('deploy ')).length;
      expect(await run([], deps)).toBe(0);
      expect(server.commands.filter(command => command.startsWith('d1 create') || command.startsWith('deploy '))).toHaveLength(created);
      expect(server.links).toHaveLength(1);
      expect(server.calls.filter(route => route === '/auth/device/start')).toHaveLength(1);
      expect(readDeploymentMembership(address, home)?.token).toBe(membership?.token);
      const before = snapshot(root);
      const commandCount = server.commands.length;
      expect(await run(['--status', '--json'], { ...deps, fetch: fakeFetch(async () => { throw new Error('status network'); }) })).toBe(0);
      expect(snapshot(root)).toEqual(before);
      expect(server.commands.slice(commandCount).every(command => command === '--version')).toBe(true);
      fs.unlinkSync(setupFilePath(home));
      const withoutAnswers = snapshot(root);
      const beforeRemoteStatus = server.commands.length;
      expect(await run(['--status', '--json', '--create', target, '--check-remote'], deps)).toBe(0);
      const observed = JSON.parse(lines.at(-1)!).observations as Awaited<ReturnType<typeof observeSetup>>;
      for (const id of ['journey', 'deployment.health', 'deployment.signin', 'machine.signin', 'project']) expect(observed.find(fact => fact.id === id)?.state).toBe('complete');
      expect(observed.find(fact => fact.id === 'deployment.owner')).toMatchObject(target === 'cloudflare' ? { state: 'incomplete', informational: true } : { state: 'complete' });
      expect(server.commands.slice(beforeRemoteStatus).every(command => command === '--version')).toBe(true);
      expect(snapshot(root)).toEqual(withoutAnswers);
      expect(await run(['--status', '--create', target], deps)).toBe(0);
      expect(lines.join('\n')).toContain('This machine manages this Deployment.');
      expect(lines.join('\n')).not.toContain('This machine runs work for this Deployment.');
      expect(await run(['--status', '--json', '--check-remote'], deps)).toBe(0);
      const discovered = JSON.parse(lines.at(-1)!).observations as Awaited<ReturnType<typeof observeSetup>>;
      expect(discovered.find(fact => fact.id === 'deployment.create' && fact.target === target)?.state).toBe('complete');
      expect(discovered.find(fact => fact.id === 'deployment.owner' && fact.target === target)?.state).toBe(target === 'cloudflare' ? 'incomplete' : 'complete');
      expect(snapshot(root)).toEqual(withoutAnswers);
      expect(await run(['--create', target, ...(target === 'local' ? ['--serve', 'service'] : []), '--yes', '--no-runner', '--no-agents'], deps)).toBe(0);
      expect(server.github.calls.filter(call => call.url.includes('/conversions'))).toHaveLength(1);
      expect(server.links).toHaveLength(1);
      const stale = readSetupFile(home);
      stale.answers.url = 'https://stale.invalid';
      saveSetupFile(home, stale);
      expect(await run(['--status', '--create', target, '--json', '--check-remote'], deps)).toBe(0);
      const current = JSON.parse(lines.at(-1)!).observations as Awaited<ReturnType<typeof observeSetup>>;
      expect(current.find(fact => fact.id === 'machine.signin')?.scope).toBe(address);
      expect(current.find(fact => fact.id === 'deployment.health')?.scope).toBe(address);
      expect(current.find(fact => fact.id === 'journey')?.deployment).toBe(address);
      expect(server.github.calls.filter(call => call.url.includes('/conversions'))).toHaveLength(1);
    }, OWNER_JOURNEY_TIMEOUT_MS);
  }
});

describe('owner consent', () => {

  it('requires creation consent despite saved answers, and re-asks for a changed app plan even with --yes', async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    const file = readSetupFile(home);
    saveSetupFile(home, { ...file, answers: { role: 'create', target: 'cloudflare', accountId: ACCOUNT, addressChoice: 'workers.dev', runWork: false, noAgents: true } });
    expect(await run([], { ...base(), ...server.deps })).toBe(2);
    expect(errors.at(-1)).toContain('pass --yes');
    expect(server.commands.filter(command => command.startsWith('d1 create'))).toEqual([]);
    let calls = 0;
    const deps: SetupDeps = { ...base(), ...server.deps, registerApp: async () => { calls++; throw new Error('registration interrupted'); } };
    expect(await run(['--yes', '--app-name', 'First app'], deps)).toBe(2);
    expect(calls).toBe(1);
    expect(readSetupFile(home).answers.org).toBeNull();
    expect(lines.join('\n')).toContain('personal account. Use --org <name>');
    expect(await run(['--yes', '--app-name', 'Changed app'], deps)).toBe(2);
    expect(calls).toBe(1);
    expect(errors.at(-1)).toContain('changed plans require fresh consent');
    expect(lines.join('\n')).toContain('This plan changed; its previous consent no longer applies.');
  });

  it('pins malformed Cloudflare records before any provider command', async () => {
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: '', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: null, deployedAt: 'then' }, home);
    expect(await run(['--create', 'cloudflare', '--yes'], base())).toBe(2);
    expect(errors.at(-1)).toBe(`myco setup: deployment.create (${home}) unavailable: Cloudflare record is malformed; restore it before running myco setup again. Restore access, then run myco setup again.`);
  });

  it('pins the address move recovery without replacing sign-in', async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    await createCloudflareDeployment({ ...server.deps.cloudflare, mycoHome: home, accountId: ACCOUNT });
    const deployments = [...server.deployments];
    const before = peekDeploymentRecord(home);
    const deps = { ...base(), ...server.deps, sleep: async () => {} };
    expect(await run(['--create', 'cloudflare', '--account-id', ACCOUNT, '--url', 'https://new.invalid', '--yes', '--new', 'Kept address', '--no-agents', '--no-runner'], deps)).toBe(2);
    expect(errors.at(-1)).toBe(`myco setup: This Deployment's address is ${HOSTED_URL}; rerun myco setup without --url, or move it with myco server create --target cloudflare --account-id ${ACCOUNT} --url <new>, then register sign-in again.`);
    expect(peekDeploymentRecord(home)).toEqual(before);
    expect(server.github.calls).toHaveLength(0);
    expect(readSetupFile(home).answers.customUrl).toBeUndefined();
    expect(await run(['--yes'], deps)).toBe(0);
    expect(peekDeploymentRecord(home)?.url).toBe(HOSTED_URL);
    expect(server.deployments).toEqual(deployments);
  });

  it('refuses a behind native schema before creation consent', async () => {
    const server = ownerDeployment(root, home, 'local', 'http://127.0.0.1:8787');
    closers.push(server.close);
    const paths = peekLocalPaths(home);
    createLocalDeployment(DEFAULT_LOCAL_RECORD, { library: null, vec0: null }, paths);
    const db = new Database(paths.databasePath);
    try { db.query("UPDATE schema_meta SET value = ? WHERE key = 'version'").run(String(SERVER_SCHEMA_VERSION - 1)); } finally { db.close(); }
    const before = snapshot(paths.root);
    expect(await run(['--create', 'local', '--serve', 'service', '--yes'], { ...base(), ...server.deps })).toBe(2);
    expect(errors.at(-1)).toBe('myco setup: native Deployment data needs update; run myco server update --target local before setup');
    expect(lines.join('\n')).not.toContain('Create your Myco on this machine?');
    expect(snapshot(paths.root)).toEqual(before);
  });

  it('requires fresh consent for a changed URL after partial creation with --yes and no TTY', async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    let interrupted = false;
    const runner = { run: async (...args: Parameters<typeof server.runner.run>) => {
      if (!interrupted && args[1].includes('deploy')) { interrupted = true; throw new Error('interrupted before deploy'); }
      return server.runner.run(...args);
    } };
    const deps = { ...base(), ...server.deps, cloudflare: { ...server.deps.cloudflare, runner } };
    expect(await run(['--create', 'cloudflare', '--account-id', ACCOUNT, '--yes'], deps)).toBe(2);
    expect(peekDeploymentRecord(home)).toMatchObject({ databaseId: expect.any(String), versionId: null });
    expect(readSetupFile(home).consented.create).toBeTruthy();
    server.commands.splice(0);
    expect(await run(['--url', 'https://changed.invalid', '--yes'], deps)).toBe(2);
    expect(errors.at(-1)).toContain('changed plans require fresh consent');
    expect(server.commands.filter(command => /\b(create|deploy)\b/.test(command))).toEqual([]);
  });

  it('takes the Cloudflare account by its number in the list', async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    const second = 'b'.repeat(32);
    const runner = { run: async (...args: Parameters<typeof server.runner.run>) => {
      const answer = await server.runner.run(...args);
      return args[1].includes('whoami') ? { ...answer, stdout: JSON.stringify({ ...JSON.parse(answer.stdout), accounts: [{ id: ACCOUNT, name: 'One' }, { id: second, name: 'Two' }] }) } : answer;
    } };
    const deps = { ...base(), ...server.deps, cloudflare: { ...server.deps.cloudflare, runner } };
    const choose = (answer: string) => run(['--create', 'cloudflare'], { ...deps, ask: async question => question.includes('Two') ? answer : null });
    await choose('3');
    expect(readSetupFile(home).answers.accountId).toBeUndefined();
    await choose('2');
    expect(readSetupFile(home).answers.accountId).toBe(second);
  });

  for (const identity of ['account', 'step name'] as const) it(`requires fresh consent for a changed ${identity} before any record with --yes and no TTY`, async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    let createCalls = 0;
    let changeName = false;
    const deps: SetupDeps = { ...base(), ...server.deps,
      planCloudflare: async options => {
        const plan = await planCloudflareDeployment(options);
        if (changeName) plan.steps[0].name += '-changed';
        return plan;
      },
      createCloudflare: async () => { createCalls++; throw new Error('interrupted after consent, before record'); },
    };
    expect(await run(['--create', 'cloudflare', '--account-id', ACCOUNT, '--yes'], deps)).toBe(2);
    expect(peekDeploymentRecord(home)).toBeNull();
    expect(readSetupFile(home).consented.create).toBeTruthy();
    server.commands.splice(0);
    changeName = identity === 'step name';
    expect(await run(identity === 'account' ? ['--account-id', 'b'.repeat(32), '--yes'] : ['--yes'], deps)).toBe(2);
    expect(errors.at(-1)).toContain('changed plans require fresh consent');
    expect(createCalls).toBe(1);
    expect(server.commands.filter(command => /\b(create|deploy)\b/.test(command))).toEqual([]);
    expect(peekDeploymentRecord(home)).toBeNull();
  });

  for (const [boundary, interactive] of [['vectorize create', false], ['deploy', true]] as const) it(`resumes partial Cloudflare creation at ${boundary} with ${interactive ? 'interactive' : 'no-TTY'} consent`, async () => {
    const server = ownerDeployment(root, home, 'cloudflare');
    closers.push(server.close);
    let interrupted = false;
    const runner = { run: async (...args: Parameters<typeof server.runner.run>) => {
      if (!interrupted && args[1].slice(2).join(' ').startsWith(boundary)) { interrupted = true; throw new Error('mid-create interruption'); }
      return server.runner.run(...args);
    } };
    const questions: string[] = [];
    const deps = { ...base(), ...server.deps, cloudflare: { ...server.deps.cloudflare, runner }, sleep: async () => {},
      ask: async (question: string) => { questions.push(question); return interactive ? 'yes' : null; } };
    expect(await run(['--create', 'cloudflare', '--account-id', ACCOUNT, '--yes', '--new', 'Partial', '--no-agents', '--no-runner'], deps)).toBe(2);
    expect(peekDeploymentRecord(home)?.databaseId).toBeTruthy();
    expect(peekDeploymentRecord(home)?.versionId).toBeNull();
    const databaseCreates = server.commands.filter(command => command.startsWith('d1 create '));
    const vectorCreates = server.commands.filter(command => command.startsWith('vectorize create '));
    const resumed = await run(['--yes'], deps);
    expect({ code: resumed, errors }).toMatchObject({ code: 0 });
    expect(server.deployments.map(deployment => deployment.origin)).toEqual([null, HOSTED_URL]);
    expect(server.commands.filter(command => command.startsWith('d1 create '))).toEqual(databaseCreates);
    if (vectorCreates.length > 0) expect(server.commands.filter(command => command.startsWith('vectorize create '))).toEqual(vectorCreates);
    expect(peekDeploymentRecord(home)).toMatchObject({ url: HOSTED_URL, versionId: expect.any(String) });
    expect(questions.some(question => question.startsWith('Approve this plan?'))).toBe(false);
    expect(lines.join('\n')).not.toContain('This plan changed');
  });
});

describe('owner link and account recovery', () => {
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

  it('asks the person to serve in another terminal and never starts a service', async () => {
    const server = ownerDeployment(root, home, 'local', 'http://127.0.0.1:8787');
    closers.push(server.close);
    const terminal: (() => void)[] = [];
    closers.unshift(() => { terminal.forEach(release => release()); });
    const deps: SetupDeps = { ...base(), ...server.deps, cwd: root, sleep: async () => {}, openUrl: server.openUrl, stdout: line => {
      lines.push(line);
      if (!line.startsWith('In another terminal, run:')) return;
      const paths = peekLocalPaths(home);
      for (const [name, mode] of [[`${paths.root}.serve.lock`, 'exclusive'], [`${paths.root}.lock`, 'shared']] as const) {
        const held = LifecycleLock.acquire(name, { command: 'fixture separate terminal', mode });
        if (!held.acquired) throw new Error('fixture terminal lease unavailable');
        terminal.push(() => held.lock.release());
      }
    } };
    expect(await run(['--create', 'local', '--serve', 'terminal', '--yes', '--no-agents', '--no-runner'], deps)).toBe(0);
    expect(errors).toEqual([]);
    expect(terminal).toHaveLength(2);
    expect(server.platform.commands).toEqual([]);
    expect(server.links).toHaveLength(1);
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
