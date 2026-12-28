import { operatorState } from '@myco/runtime/operator-state.js';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { run } from '@myco/cli/setup.js';
import { type SetupDeps } from '@myco/setup/steps.js';
import { readSetupFile, saveSetupFile } from '@myco/setup/answers.js';
import { ownerDeployment, ACCOUNT, HOSTED_URL } from './fixtures/owner-deployment.js';
import { createCloudflareDeployment, planCloudflareDeployment } from '@myco/server/cloudflare-lifecycle.js';
import { peekDeploymentRecord, writeDeploymentRecord } from '@myco/server/cloudflare.js';
import { peekLocalPaths, createLocalDeployment, DEFAULT_LOCAL_RECORD } from '@myco/server/local.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { freshJourney, snapshot } from './fixtures/journey-harness.js';

const { bindingFile } = operatorState('cloudflare');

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

  for (const boundary of ['vectorize create', 'deploy'] as const) for (const interactive of [false, true]) it(`resumes partial Cloudflare creation at ${boundary} with ${interactive ? 'interactive' : 'no-TTY'} consent`, async () => {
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
