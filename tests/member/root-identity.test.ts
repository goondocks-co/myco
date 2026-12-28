import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { RESOLVE_PROJECT_PATH, UNCAPTURED_STATE_PATH } from '@goondocks/myco-shared/member-protocol';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireRegistryLock, listRegistryEntriesResult, projectsDir, readDeploymentMembership, readRegistryEntry, readRegistryEntryResult, registryEntryPath, registryKeyFor, REGISTRY_VERSION, writeDeploymentMembership, writeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { canonicalRootIdentity } from '@myco/utils/git-files.js';
import { resolveMemberProjectRoot, resolveCredential } from '@myco/member/credential.js';
import { rootKeyFor, machineSalt, listJoinRequests, markLeft, isLeft, clearLeft, joinStanding } from '@myco/member/auto-join.js';
import { autoJoinHold } from '@myco/member/auto-join-hook.js';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { appendPending, listPending, pendingSpool } from '@myco/member/pending.js';
import { runStatus, runMcpHeaders, runLeave } from '@myco/cli/member.js';
import { homeReport } from '@myco/cli/member-doctor.js';
import { runAutoJoin } from '@myco/cli/member-auto-join.js';
import { runHook } from './helpers/hooks.js';
import { ensureMemberDir } from '@myco/member/store.js';
import { promptEvent } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/spool.js';
import { readSessionState } from '@myco/member/session-state.js';
import { flushHeldCapture, restoreHeldReceiptsForHook } from '@myco/member/held.js';
import { cacheMachineSettings, machineAutoJoinLeaves } from '@myco/member/machine-settings.js';
import { memberRig, TEST_MACHINE_ID, TEST_PROJECT_ID } from './helpers/server.js';

function supportsCaseAliases(): boolean {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-root-probe-'));
  try {
    const name = path.join(probe, 'Case');
    fs.mkdirSync(name);
    const alternate = path.join(probe, 'cASE');
    return fs.existsSync(alternate) && fs.statSync(name).ino === fs.statSync(alternate).ino;
  } finally { fs.rmSync(probe, { recursive: true, force: true }); }
}
const caseAliases = supportsCaseAliases();

let base: string;
let mycoHome: string;
let root: string;
let alias: string;
const savedHome = process.env.MYCO_HOME;
const savedTemporary = process.env.MYCO_TEMPORARY_FOLDERS;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-root-identity-'));
  root = path.join(base, 'Physical', 'Repo');
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  const link = path.join(base, 'alias');
  fs.symlinkSync(path.dirname(root), link, 'junction');
  alias = path.join(link, 'Repo');
  mycoHome = path.join(base, 'home');
  process.env.MYCO_HOME = mycoHome;
  process.env.MYCO_TEMPORARY_FOLDERS = path.join(base, 'excluded');
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = savedHome;
  if (savedTemporary === undefined) delete process.env.MYCO_TEMPORARY_FOLDERS; else process.env.MYCO_TEMPORARY_FOLDERS = savedTemporary;
});

const entry = (at: string, serverUrl = 'https://personal.invalid', projectId = 'proj_personal'): RegistryEntry => ({
  version: REGISTRY_VERSION, root: at, projectId, serverUrl, token: 'fake', machineId: 'machine', joinedAt: 1, updatedAt: 1,
});
const oldPath = (at: string) => path.join(projectsDir(mycoHome), crypto.createHash('sha256').update(path.resolve(at)).digest('hex').slice(0, 16) + '.json');
function oldBinding(at: string, serverUrl = 'https://personal.invalid', projectId = 'proj_personal'): string {
  writeDeploymentMembership({ serverUrl, token: 'fake', machineId: 'machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
  ensureMemberDir(projectsDir(mycoHome), mycoHome);
  const { token: _token, machineId: _machineId, ...binding } = entry(at, serverUrl, projectId);
  fs.writeFileSync(oldPath(at), JSON.stringify(binding), { mode: 0o600 });
  return oldPath(at);
}
function defaultWork(): void {
  writeDeploymentMembership({ serverUrl: 'https://work.invalid', token: 'F'.repeat(43), machineId: 'machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
  recordDefaultDeployment('https://work.invalid', { mycoHome });
}

const legacyRootKey = (at: string): string => crypto.createHash('sha256').update(machineSalt(mycoHome) + '\0' + fs.realpathSync(at)).digest('hex').slice(0, 32);

function heldAlias(serverUrl = 'https://personal.invalid', at = alias) {
  const repo = { root: at, rootKey: legacyRootKey(at), serverUrl };
  const opts = { login: {}, mycoHome, now: Date.now() };
  const spool = pendingSpool(repo, opts)!;
  const event = promptEvent({ agent: 'claude-code', sessionId: 'held-alias', stage: spool.stagerFor('held-alias'), now: () => opts.now },
    { promptId: 'prompt-old-key', text: 'retained capture' });
  appendPending(repo, 'held-alias', [event], state => { state.prompts.receipt = 'prompt-old-key'; }, opts);
  return { repo, opts, event };
}

it('a retargeted recorded alias cannot transfer capture, opt-outs, or a saved choice to another repository', () => {
  const held = heldAlias();
  markLeft(held.repo.rootKey, mycoHome, 1, { explicitJoinOnly: true, repository: { root: alias } });
  const otherParent = path.join(base, 'Other');
  const other = path.join(otherParent, 'Repo');
  fs.mkdirSync(other, { recursive: true });
  fs.unlinkSync(path.join(base, 'alias'));
  fs.symlinkSync(otherParent, path.join(base, 'alias'), 'junction');
  const key = rootKeyFor(other, mycoHome);
  const live = new MemberSpool(entry(other), { mycoHome });
  expect(() => flushHeldCapture(other, entry(other), held.opts)).toThrow('identity unavailable');
  restoreHeldReceiptsForHook(other, 'held-alias', live, held.opts);
  expect(readSessionState(live.dir, 'held-alias').prompts.receipt).toBeUndefined();
  clearLeft(key, mycoHome);
  expect(fs.existsSync(path.join(mycoHome, 'member/auto-join/left', `${held.repo.rootKey}.json`))).toBe(true);
  cacheMachineSettings('https://work.invalid', { leaves: { 'capture.auto_join_roots': [base], 'capture.connect_roots': { [held.repo.rootKey]: 'proj_original' } } }, mycoHome);
  expect(() => joinStanding(other, key, 'https://work.invalid', mycoHome, 2)).toThrow('unavailable identity');
  expect(isLeft(rootKeyFor(root, mycoHome), mycoHome)).toBe(true);
});

async function aliasGate(spellings: string[]): Promise<void> {
  defaultWork();
  for (const bound of spellings) {
    writeRegistryEntry(entry(bound), { mycoHome });
    expect(JSON.parse(fs.readFileSync(registryEntryPath(bound, mycoHome), 'utf8')).root).toBe(canonicalRootIdentity(root));
    for (const cwd of spellings) {
      expect(registryKeyFor(cwd)).toBe(registryKeyFor(bound));
      expect(rootKeyFor(cwd, mycoHome)).toBe(rootKeyFor(bound, mycoHome));
      expect(canonicalRootIdentity(resolveMemberProjectRoot(cwd))).toBe(canonicalRootIdentity(root));
      expect(readRegistryEntry(cwd, mycoHome)?.serverUrl).toBe('https://personal.invalid');
      expect(resolveCredential('registry', { cwd, mycoHome, env: {} })?.serverUrl).toBe('https://personal.invalid');
      let later = 0;
      expect(autoJoinHold({ root: cwd, hookName: 'session-start', agent: 'claude-code', sessionId: 'alias', mycoHome, now: 1, env: {}, later: () => { later += 1; } })).toBeNull();
      expect(later).toBe(0);
      const requests: string[] = [];
      await runHook('session-start', { session_id: 'alias', cwd }, {
        fetch: (async (url: string | URL | Request) => { requests.push(String(url)); return new Response('{}', { status: 503 }); }) as import('@myco/member/transport.js').FetchLike,
      });
      expect(requests.some(url => url.startsWith('https://work.invalid'))).toBe(false);
      expect(listJoinRequests(mycoHome)).toEqual([]);
      expect(listPending({ mycoHome, now: 1 })).toEqual([]);
    }
  }
}
it('alias gate: every symlinked ancestor spelling finds its binding and cannot hold for the default Myco', async () => {
  await aliasGate([root, alias]);
});
it('migration finds an old-keyed alias from another spelling and rekeys it while holding the registry lock', () => {
  const old = oldBinding(alias);
  const lock = acquireRegistryLock(mycoHome);
  expect(lock.acquired).toBe(true);
  if (!lock.acquired) throw new Error('fixture lock unavailable');
  try {
    expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe('https://personal.invalid');
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(registryEntryPath(root, mycoHome))).toBe(false);
  } finally { lock.lock.release(); }
  const rename = fs.renameSync;
  const lockedWrite = spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === registryEntryPath(root, mycoHome)) {
      const concurrent = acquireRegistryLock(mycoHome);
      if (concurrent.acquired) concurrent.lock.release();
      expect(concurrent.acquired).toBe(false);
    }
    return rename(from, to);
  }) as typeof fs.renameSync);
  try { expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe('https://personal.invalid'); }
  finally { lockedWrite.mockRestore(); }
  expect(JSON.parse(fs.readFileSync(old, 'utf8'))).toMatchObject({ version: 0, kind: 'canonical-root' });
  const stored = JSON.parse(fs.readFileSync(registryEntryPath(root, mycoHome), 'utf8'));
  expect(stored.root).toBe(canonicalRootIdentity(root));
  expect(stored.displayRoot).toBe(alias);
});
it('a crash after the canonical write leaves both readable; the next read replaces the duplicate with a stub', () => {
  const old = oldBinding(alias);
  const rename = fs.renameSync;
  const crash = spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === old) throw new Error('simulated crash after write');
    return rename(from, to);
  }) as typeof fs.renameSync);
  try { expect(() => readRegistryEntry(root, mycoHome)).toThrow('simulated crash'); }
  finally { crash.mockRestore(); }
  expect(fs.existsSync(old)).toBe(true);
  expect(fs.existsSync(registryEntryPath(root, mycoHome))).toBe(true);
  expect(readRegistryEntryResult(alias, mycoHome).status).toBe('present');
  expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe('https://personal.invalid');
  expect(JSON.parse(fs.readFileSync(old, 'utf8'))).toMatchObject({ version: 0, kind: 'canonical-root' });
});
for (const disagreement of ['Deployment', 'Project']) {
  it('disagreeing ' + disagreement + ' alias bindings stay intact, appear in doctor/status, and cannot capture or auto-join', async () => {
    const one = oldBinding(alias);
    const two = oldBinding(root, disagreement === 'Deployment' ? 'https://other.invalid' : 'https://personal.invalid', 'proj_other');
    defaultWork();
    const bytes = [one, two].map(at => fs.readFileSync(at, 'utf8'));
    expect(readRegistryEntryResult(root, mycoHome, { upgrade: true }).status).toBe('unavailable');
    expect(listRegistryEntriesResult(mycoHome).conflicts).toHaveLength(1);
    expect(listRegistryEntriesResult(mycoHome).entries).toEqual([]);
    expect(() => writeRegistryEntry(entry(root), { mycoHome })).toThrow('Repository connection conflict');
    const lines: string[] = [];
    runStatus([], { cwd: root, mycoHome, stdout: line => lines.push(line), stderr: line => lines.push(line) });
    const checks = await homeReport(mycoHome, { cwd: root, fetch: (async () => new Response('{}', { status: 503 })) as import('@myco/member/transport.js').FetchLike });
    for (const text of [lines.join('\n'), checks.map(c => c.detail).join('\n')]) {
      expect(text).toContain('Repository connection conflict');
      expect(text).toContain(alias);
      expect(text).toContain(root);
      expect(text).toContain('automatic connection are stopped');
    }
    const headerOutput: string[] = [];
    const headerErrors: string[] = [];
    const exit = process.exitCode;
    try {
      runMcpHeaders(['--credential', 'registry', '--server', 'https://work.invalid'], {
        cwd: root, mycoHome, stdout: line => headerOutput.push(line), stderr: line => headerErrors.push(line),
      });
      expect(headerOutput).toEqual([]);
      expect(headerErrors.join('\n')).toContain('Repository connection conflict');
    } finally { process.exitCode = exit ?? 0; }
    let calls = 0;
    expect(await runAutoJoin(['--root', root], { cwd: root, mycoHome, env: {}, fetch: (async () => { calls++; return new Response('{}'); }) as import('@myco/member/transport.js').FetchLike, stdout: () => {}, stderr: () => {} })).toEqual([{ root, result: 'binding-unavailable' }]);
    await runHook('session-start', { session_id: 'conflict', cwd: alias }, {
      fetch: (async () => { calls++; return new Response('{}'); }) as import('@myco/member/transport.js').FetchLike,
    });
    expect(calls).toBe(0);
    expect(listJoinRequests(mycoHome)).toEqual([]);
    expect(listPending({ mycoHome, now: 1 })).toEqual([]);
    expect([one, two].map(at => fs.readFileSync(at, 'utf8'))).toEqual(bytes);
  });
}

it('a retargeted display symlink cannot redirect listed repository work to another Project', () => {
  writeRegistryEntry(entry(alias), { mycoHome });
  const other = path.join(base, 'Other');
  fs.mkdirSync(path.join(other, 'Repo'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: path.join(other, 'Repo') });
  fs.unlinkSync(path.dirname(alias));
  fs.symlinkSync(other, path.dirname(alias), 'junction');
  const selected = readRegistryEntry(root, mycoHome);
  expect(selected?.root).toBe(canonicalRootIdentity(root));
  expect(selected?.displayRoot).toBe(alias);
  expect(listRegistryEntriesResult(mycoHome).entries.map(e => e.root)).toEqual([canonicalRootIdentity(root)]);
  expect(readRegistryEntryResult(alias, mycoHome).status).toBe('missing');
});

it('leaves a deleted root by its stored identity and a new checkout can join the same path', async () => {
  const rig = await memberRig();
  const serverUrl = 'https://personal.invalid';
  writeRegistryEntry({ ...entry(root, serverUrl, TEST_PROJECT_ID), token: rig.token, machineId: TEST_MACHINE_ID }, { mycoHome });
  const stored = JSON.parse(fs.readFileSync(registryEntryPath(root, mycoHome), 'utf8')).root;
  const key = rootKeyFor(root, mycoHome);
  const held = heldAlias(serverUrl, root);
  const pending = pendingSpool(held.repo, held.opts)!;
  const sharedBlob = pending.stagerFor('held-alias')(Buffer.from('queued bytes'), 'text/plain');
  const live = new MemberSpool({ projectId: TEST_PROJECT_ID, serverUrl }, { mycoHome });
  live.captureAs({}).append('held-alias', { ...held.event, blobSource: sharedBlob });
  const choice = { [key]: TEST_PROJECT_ID };
  cacheMachineSettings(serverUrl, { leaves: { 'capture.connect_roots': choice } }, mycoHome);
  rig.env.sqlite.run('INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES (?, ?, ?)', [TEST_MACHINE_ID, `mem_${TEST_MACHINE_ID}`, Date.now()]);
  rig.env.sqlite.run("INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)",
    [TEST_MACHINE_ID, JSON.stringify(choice), `mem_${TEST_MACHINE_ID}`]);
  fs.rmSync(root, { recursive: true });
  const spelling = caseAliases ? path.join(path.dirname(root), 'rEPO') : root;
  expect(canonicalRootIdentity(spelling)).toBe(stored);
  const reports: Array<{ rootKey: string; state: string }> = [];
  const warnings: string[] = [];
  await expect(runLeave(['--root', spelling], { mycoHome, cwd: base, stdout: () => {}, stderr: line => warnings.push(line), fetch: async (input, init) => {
    if (String(input) === serverUrl + UNCAPTURED_STATE_PATH) reports.push(JSON.parse(String(init?.body)));
    return rig.fetch(input, init);
  } })).resolves.toBe(true);
  expect(reports).toEqual(expect.arrayContaining([...new Set([key, held.repo.rootKey])].map(rootKey => ({ rootKey, state: 'left' }))));
  expect(warnings).toEqual([]);
  expect(readRegistryEntry(root, mycoHome)).toBeNull();
  expect(isLeft(key, mycoHome)).toBe(false);
  expect(machineAutoJoinLeaves(serverUrl, mycoHome).connectRoots).toEqual({});
  expect(pending.sessionIds()).toEqual([]);
  expect(sharedBlob && fs.readFileSync(sharedBlob.path, 'utf8')).toBe('queued bytes');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const remote = 'https://github.com/acme/replacement.git';
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: root });
  const resolve = await rig.fetch(serverUrl + RESOLVE_PROJECT_PATH, {
    method: 'POST', headers: rig.headers({ 'content-type': 'application/json' }),
    body: JSON.stringify({ rootKey: rootKeyFor(root, mycoHome), label: 'Replacement', remote }),
  });
  const replacement = await resolve.json();
  expect(replacement).toMatchObject({ persisted: true, created: true });
  if (typeof replacement !== 'object' || replacement === null || !('projectId' in replacement) || typeof replacement.projectId !== 'string') {
    throw new Error('Replacement response has no Project');
  }
  expect(replacement.projectId).not.toBe(TEST_PROJECT_ID);
});

it('--purge keeps capture not yet sent while another connected folder sends to the same Project, and discards it with the last one', async () => {
  const other = path.join(base, 'Other');
  fs.mkdirSync(other);
  for (const at of [root, other]) writeRegistryEntry(entry(at), { mycoHome });
  const live = new MemberSpool({ projectId: 'proj_personal', serverUrl: 'https://personal.invalid' }, { mycoHome });
  live.captureAs({}).append('waiting', promptEvent({ agent: 'claude-code', sessionId: 'waiting', stage: live.stagerFor('waiting'), now: () => 1 }, { promptId: 'prompt-waiting', text: 'queued' }));
  fs.rmSync(root, { recursive: true });
  const leave = (at: string) => runLeave(['--root', at, '--purge'], { cwd: base, mycoHome, stdout: () => {}, stderr: () => {}, fetch: async () => new Response('{}', { status: 503 }) });
  await leave(root);
  expect(live.sessionIds()).toEqual(['waiting']);
  await leave(other);
  expect(fs.existsSync(live.dir)).toBe(false);
});

it('--purge discards what the person signed in captured and keeps what another person did', async () => {
  const lines: string[] = [];
  writeRegistryEntry(entry(root), { mycoHome });
  const live = new MemberSpool({ projectId: 'proj_personal', serverUrl: 'https://personal.invalid' }, { mycoHome });
  for (const memberId of ['mem_first', 'mem_second']) {
    writeDeploymentMembership({ ...readDeploymentMembership('https://personal.invalid', mycoHome)!, memberId }, { mycoHome });
    live.captureAs({ memberId }).append(memberId, promptEvent({ agent: 'claude-code', sessionId: memberId, stage: live.stagerFor(memberId), now: () => 1 }, { promptId: `prompt-${memberId}`, text: 'queued' }));
  }
  await runLeave(['--root', root, '--purge'], { cwd: base, mycoHome, stdout: (line) => lines.push(line), stderr: () => {}, fetch: async () => new Response('{}', { status: 503 }) });
  expect(live.sessionIds()).toEqual(['mem_first']);
  expect(lines).toContain('your capture was discarded; 1 session captured under another sign-in was kept');
});
