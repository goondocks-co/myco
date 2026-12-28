import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run } from '@myco/cli/setup.js';
import { readSetupFile, saveSetupFile, setupFilePath } from '@myco/setup/answers.js';
import { deploymentPath, readRegistryEntry, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { readDefaultDeployment, recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { runnerRecordPath, newRunnerBearer } from '@myco/runner/runner-registry.js';
import type { SetupDeps } from '@myco/setup/steps.js';

const FIRST = 'https://first.invalid';
const SECOND = 'https://second.invalid';
let scratch: string;
let home: string;
let lines: string[];
let errors: string[];
let questions: string[];
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-setup-inference-'));
  home = path.join(scratch, 'myco');
  lines = []; errors = []; questions = [];
});
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });
const membership = (serverUrl: string) => writeDeploymentMembership({ serverUrl, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
const deps = () => ({
  mycoHome: home, cwd: scratch, agents: () => [],
  stdout: (line: string) => lines.push(line), stderr: (line: string) => errors.push(line),
  ask: async (question: string) => { questions.push(question); throw new Error(`Unexpected prompt: ${question}`); },
  fetch: Object.assign(async () => { throw new Error('fixture offline'); }, { preconnect: () => {} }),
});

it('asks which observed Deployment when neither membership is default', async () => {
  membership(FIRST); membership(SECOND);
  expect(await run([], { ...deps(), ask: async question => {
    questions.push(question);
    expect(question).not.toContain('What should this machine do?');
    expect(question).toContain(FIRST);
    expect(question).toContain(SECOND);
    expect(question).toContain('Something else');
    return '2';
  } })).toBe(2);
  expect(questions).toHaveLength(1);
  expect(readSetupFile(home).answers).toMatchObject({ role: 'join', url: SECOND });
  questions = []; lines = [];
  expect(await run([], deps())).toBe(2);
  expect(questions).toEqual([]);
  expect(lines.join('\n')).not.toContain('continuing.');
  expect(readSetupFile(home).answers).toMatchObject({ role: 'join', url: SECOND });
});

it('refuses an unreadable membership by file before any prompt or saved answer', async () => {
  membership(FIRST); membership(SECOND);
  const file = deploymentPath(SECOND, home);
  fs.writeFileSync(file, '{', { mode: 0o600 });
  expect(await run([], deps())).toBe(2);
  expect(questions).toEqual([]);
  expect(errors.join('\n')).toContain(file);
  expect(fs.existsSync(setupFilePath(home))).toBe(false);
  lines = [];
  expect(await run(['--status'], deps())).toBe(4);
  expect(lines.join('\n')).toContain(file);
});

for (const change of [false, true]) it(`keeps an explicit join ahead of inferred membership${change ? ' with --change' : ''}`, async () => {
  membership(FIRST);
  recordDefaultDeployment(FIRST, { mycoHome: home });
  expect(await run([...(change ? ['--change'] : []), '--join', SECOND], deps())).toBe(2);
  expect(questions).toEqual([]);
  expect(readSetupFile(home).answers).toMatchObject({ role: 'join', url: SECOND });
  expect(lines.join('\n')).not.toContain('continuing.');
  expect(await run([], deps())).toBe(2);
  expect(questions).toEqual([]);
  expect(readSetupFile(home).answers).toMatchObject({ role: 'join', url: SECOND });
});

it('asks for device approval when the inferred membership credential is refused', async () => {
  membership(FIRST);
  let logins = 0;
  expect(await run([], { ...deps(), login: async () => { logins++; return false; }, ask: async question => {
    questions.push(question);
    expect(question).toContain('Approve this plan?');
    return 'no';
  }, fetch: Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const route = new URL(new Request(input).url).pathname;
    if (route === '/health') return Response.json({ ok: true });
    if (route === '/auth/login') return new Response(null, { status: 302, headers: { location: `https://github.com/login/oauth/authorize?client_id=fixture&redirect_uri=${encodeURIComponent(`${FIRST}/auth/callback`)}` } });
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }, { preconnect: () => {} }) })).toBe(2);
  expect(questions).toHaveLength(1);
  expect(lines.join('\n')).toContain('Sign this machine in through device approval?');
  expect(logins).toBe(0);
  expect(errors.join('\n')).toContain('Plan declined');
});

const runnerRecord = (serverUrl: string) => {
  const file = runnerRecordPath(serverUrl, home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, serverUrl, token: newRunnerBearer(), runnerId: 'rn_choices', deploymentId: 'fixture', name: 'Fixture runner' }), { mode: 0o600 });
  return file;
};
const online = (calls: string[] = []): typeof fetch => Object.assign(async (input: Parameters<typeof fetch>[0]) => {
  const url = new URL(new Request(input).url);
  calls.push(url.origin);
  if (url.pathname === '/health') return Response.json({ ok: true });
  if (url.pathname === '/auth/login') return new Response(null, { status: 302, headers: { location: `https://github.com/login/oauth/authorize?client_id=fixture&redirect_uri=${encodeURIComponent(`${url.origin}/auth/callback`)}` } });
  if (url.pathname === '/members/status') return Response.json({ ok: true });
  return Response.json({ error: 'not_found' }, { status: 404 });
}, { preconnect: () => {} });

const readyJoin = (): SetupDeps => {
  const root = path.join(scratch, 'repo');
  fs.mkdirSync(root); execFileSync('git', ['init', '-q', root]);
  const fetch = online();
  return { ...deps(), cwd: root,
    fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (new URL(new Request(input, init).url).pathname === '/runners/contact') return Response.json({ persisted: true,
        runner: { id: 'rn_choices', name: 'Fixture runner', deploymentId: 'fixture', state: 'enabled' },
        credential: { id: 'fixture', expiresAt: 9999999999999, refreshAfter: 0 } });
      return fetch(input, init);
    }, { preconnect: () => {} }),
    worker: { home: scratch, lockDir: path.join(scratch, 'locks'), harnessDirs: () => [], runner: () => ({ status: 113 }) },
    runnerDeps: { detect: () => [{ id: 'claude', installed: true, authenticated: true }] },
    join: async args => {
      const entry = { version: 2 as const, root: args[args.indexOf('--root') + 1]!, projectId: 'proj_ready', serverUrl: args[0]!, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 };
      writeRegistryEntry(entry, { mycoHome: home });
      return entry;
    },
  };
};

it('re-infers after leaving the observed Deployment without signing back in or retaining a stale status journey', async () => {
  membership(FIRST);
  expect(await run([], deps())).toBe(2);
  fs.rmSync(deploymentPath(FIRST, home));
  membership(SECOND);
  recordDefaultDeployment(SECOND, { mycoHome: home, replace: true });
  const logins: string[][] = [];
  const calls: string[] = [];
  lines = []; errors = [];
  expect(await run(['--cutover', '--yes', '--no-agents', '--no-runner'], { ...deps(), fetch: online(calls),
    login: async args => { logins.push([...args]); return false; }, join: async () => { throw new Error('no repository to connect'); },
  })).toBe(0);
  expect(logins).toEqual([]);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(url => url === SECOND)).toBe(true);
  expect(readSetupFile(home).answers).toMatchObject({ cutover: true, noAgents: true, runWork: false });
  expect(readSetupFile(home).answers.role).toBeUndefined();
  expect(readSetupFile(home).answers.url).toBeUndefined();
  lines = [];
  await run(['--status', '--json'], deps());
  expect(lines.join('\n')).not.toContain(FIRST);
  expect(JSON.parse(lines[0]!).observations.filter((fact: { id: string }) => fact.id === 'journey')).toMatchObject([{ detail: 'join', deployment: SECOND }]);
});

for (const bound of [FIRST, SECOND]) for (const hasDefault of [false, true]) it(`uses the repository binding to ${bound} ${hasDefault ? 'ahead of the other default' : 'without a default'}`, async () => {
  membership(FIRST); membership(SECOND);
  if (hasDefault) recordDefaultDeployment(bound === FIRST ? SECOND : FIRST, { mycoHome: home });
  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
  writeRegistryEntry({ version: 2, root: repo, projectId: 'proj_bound', serverUrl: bound, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  const calls: string[] = [];
  expect(await run(['--no-agents', '--no-runner'], { ...deps(), cwd: repo, fetch: online(calls) })).toBe(0);
  expect(questions).toEqual([]);
  expect(errors).toEqual([]);
  expect(lines).toContain(`This repository sends to ${bound}; continuing.`);
  expect(calls.every(url => url === bound)).toBe(true);
  expect(readSetupFile(home).answers.role).toBeUndefined();
  expect(readSetupFile(home).answers.makeDefault).toBeUndefined();
  expect(readDefaultDeployment(home)?.serverUrl).toBe(hasDefault ? bound === FIRST ? SECOND : FIRST : undefined);
});

for (const bound of [false, true]) it(`re-resolves an inferred repository after a ${bound ? 'bound' : 'unbound'} run`, async () => {
  membership(FIRST); membership(SECOND);
  recordDefaultDeployment(SECOND, { mycoHome: home });
  const repositories = ['a', 'b'].map(name => {
    const repo = path.join(scratch, name);
    fs.mkdirSync(repo); execFileSync('git', ['init', '-q', repo]);
    return repo;
  });
  const connect = (root: string, serverUrl: string) => {
    const entry = { version: 2 as const, root, projectId: `proj_${path.basename(root)}`, serverUrl, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 };
    writeRegistryEntry(entry, { mycoHome: home });
    return entry;
  };
  if (bound) connect(repositories[0]!, FIRST);
  const joined: string[] = [];
  const join = async (args: readonly string[]) => {
    const root = args[args.indexOf('--root') + 1]!;
    joined.push(root);
    return connect(root, args[0]!);
  };
  for (const cwd of repositories) {
    lines = [];
    expect(await run(['--no-agents', '--no-runner'], { ...deps(), cwd, fetch: online(), join })).toBe(0);
    expect(lines.at(-1)).toContain(cwd);
  }
  expect(readSetupFile(home).answers.root).toBeUndefined();
  expect(joined).toEqual(bound ? [repositories[1]!] : repositories);
  expect(readRegistryEntry(repositories[1]!, home)?.serverUrl).toBe(SECOND);
  expect(questions).toEqual([]);
  expect(errors).toEqual([]);
});

it('keeps the default on an inferred journey despite a saved default choice', async () => {
  membership(FIRST); membership(SECOND);
  recordDefaultDeployment(SECOND, { mycoHome: home });
  const root = path.join(scratch, 'bound');
  fs.mkdirSync(root); execFileSync('git', ['init', '-q', root]);
  writeRegistryEntry({ version: 2, root, projectId: 'proj_bound', serverUrl: FIRST, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  saveSetupFile(home, { version: 1, answers: { makeDefault: true, noAgents: true, runWork: false }, consented: {} });
  expect(await run([], { ...deps(), cwd: root, fetch: online() })).toBe(0);
  expect(readDefaultDeployment(home)?.serverUrl).toBe(SECOND);
  expect(readSetupFile(home).answers.makeDefault).toBe(true);
  expect(questions).toEqual([]);
});

for (const enrolled of [false, true]) for (const choice of ['observed', 'flagged', 'saved'] as const) it(`keeps ${choice} runner choice separate from an answered Deployment choice with enrollment ${enrolled}`, async () => {
  membership(FIRST); membership(SECOND);
  if (enrolled) runnerRecord(FIRST);
  if (choice === 'saved') saveSetupFile(home, { version: 1, answers: { runWork: !enrolled }, consented: {} });
  const ready = choice === 'observed' ? readyJoin() : deps();
  const flags = choice === 'flagged' ? [enrolled ? '--no-runner' : '--run-work'] : enrolled && choice === 'observed' ? ['--runner-service', 'skip'] : [];
  expect(await run(flags, { ...ready, ask: async question => {
    questions.push(question);
    expect(question).toContain('Which Myco');
    return '1';
  } })).toBe(choice === 'observed' ? 0 : 2);
  expect(questions).toHaveLength(1);
  expect(readSetupFile(home).answers).toMatchObject({ role: 'join', url: FIRST });
  expect(readSetupFile(home).answers.runWork).toBe(choice === 'observed' ? undefined : !enrolled);
  if (choice === 'observed') {
    expect(await run(['--status'], ready)).toBe(0);
    expect({ code: await run([], ready), errors }).toEqual({ code: 0, errors: [] });
    expect(questions).toHaveLength(1);
    expect(readSetupFile(home).answers.runWork).toBeUndefined();
  }
});

for (const damage of ['malformed', 'loose mode', 'wrong URL'] as const) it(`refuses a re-typed join over ${damage} membership before consulting runner enrollment`, async () => {
  membership(FIRST);
  const record = deploymentPath(FIRST, home);
  if (damage === 'malformed') fs.writeFileSync(record, '{', { mode: 0o600 });
  else if (damage === 'loose mode') fs.chmodSync(record, 0o644);
  else fs.writeFileSync(record, JSON.stringify({ serverUrl: SECOND, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }), { mode: 0o600 });
  fs.writeFileSync(runnerRecord(FIRST), '{', { mode: 0o600 });
  const before = fs.readFileSync(record);
  let logins = 0;
  expect(await run(['--join', FIRST], { ...readyJoin(), login: async () => { logins++; return false; } })).toBe(2);
  expect(questions).toEqual([]);
  expect(logins).toBe(0);
  expect(errors.join('\n')).toContain('machine.signin');
  expect(errors.join('\n')).toContain('unavailable');
  expect(errors.join('\n')).not.toContain('Runner record could not be read');
  expect(readSetupFile(home).answers).toMatchObject({ role: 'join', url: FIRST });
  expect(readSetupFile(home).answers.runWork).toBeUndefined();
  expect(fs.readFileSync(record)).toEqual(before);
});

it('refuses unreadable runner enrollment for a saved join before any prompt', async () => {
  membership(FIRST);
  runnerRecord(FIRST);
  const record = runnerRecordPath(FIRST, home);
  fs.writeFileSync(record, '{', { mode: 0o600 });
  saveSetupFile(home, { version: 1, answers: { role: 'join', url: FIRST }, consented: {} });
  expect(await run([], deps())).toBe(2);
  expect(errors.join('\n')).toContain(record);
  expect(errors.join('\n')).toContain('or pass --run-work or --no-runner');
  expect(questions).toEqual([]);
  expect(readSetupFile(home).answers.runWork).toBeUndefined();
});
