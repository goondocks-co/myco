import { enterProjects } from '../myco-server/helpers/projects.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { homeReport } from '@myco/cli/member-doctor.js';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runDrain, runJoin, runLeave } from '@myco/cli/member.js';
import { joinStanding, rootKeyFor } from '@myco/member/auto-join.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { helperPass } from '@myco/member/helper-pass.js';
import { cacheMachineSettings, machineAutoJoinLeaves } from '@myco/member/machine-settings.js';
import { readDeploymentMembership, readRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { retirementPath } from '@myco/member/routing.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { writePrivateFileAtomic } from '@myco/member/store.js';
import { ServerClient, type FetchLike } from '@myco/member/transport.js';
import { recordingFetch, registerTestMember, runHook } from './helpers/hooks.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';

const original = process.env.MYCO_HOME;
const serverUrl = 'https://member-test.invalid';
const projectId = 'proj_1';
const session = 'sess_kept';
let home: string, rig: MemberRig, entry: RegistryEntry, spool: MemberSpool;
const bind = (name: string, project = projectId, server = serverUrl, member = rig) => {
  const root = path.join(home, name);
  execFileSync('git', ['init', '-q', root]);
  return registerTestMember({ mycoHome: home, root, projectId: project, serverUrl: server, token: member.token, tokenId: member.tokenId });
};
function append(target: MemberSpool, sessionId = session) {
  target.captureAs({}).append(sessionId, sessionStartEvent({ agent: 'claude-code', sessionId, stage: target.stagerFor(sessionId) }, { startedAt: Date.now() }));
}
const drain = (target = spool, route = entry, fetch = rig.fetch) =>
  target.drainSession(session, new ServerClient(route, fetch, { mycoHome: home }), unboundedBudget(), { force: true });
const input = (session_id: string) => {
  const transcript_path = path.join(home, session_id + '.jsonl');
  fs.writeFileSync(transcript_path, '{}\n');
  return { session_id, transcript_path, cwd: entry.root };
};
const prompt = (id: string, fetch = rig.fetch) => runHook('user-prompt-submit',
  { ...input(id), hook_event_name: 'UserPromptSubmit', prompt: 'sample' }, { fetch, helpers: 'run' });
const link = async () => serverUrl + '/join#' + (await issueEnrollmentAuthority(rig.env.db, Date.now(),
  { issuer: { kind: 'operator' }, projectId, memberId: 'mem_machine_1' })).key;
const grant = () => rig.env.sqlite.run("UPDATE member_credentials SET bound_project_id=NULL, purpose='person', source_enrollment_id=NULL WHERE id=?", [rig.tokenId]);
const args = ['--server', serverUrl, '--project', projectId];
const deps = (fetch: FetchLike) => ({ mycoHome: home, cwd: entry.root, fetch, stdout: () => {} });

beforeEach(async () => {
  process.env.MYCO_HOME = home = tempMycoHome();
  rig = await memberRig({ rotates: false });
  rig.env.sqlite.run("UPDATE member_credentials SET purpose='sandbox', bound_project_id='proj_2', source_enrollment_id='e' WHERE id=?", [rig.tokenId]);
  entry = bind('first');
  spool = new MemberSpool(entry, { mycoHome: home });
  append(spool);
});
afterEach(() => {
  process.env.MYCO_HOME = original;
  rig.env.sqlite.close();
});

it('disconnects every matching folder while both other destinations deliver', async () => {
  const second = bind('second');
  const other = await memberRig();
  const local = bind('local', 'proj_2');
  const remote = bind('remote', projectId, 'https://other.invalid', other);
  expect((await drain()).endedBy).toBe('retired');
  for (const root of [entry.root, second.root]) expect(readRegistryEntry(root, home)).toBeNull();
  for (const [route, member] of [[local, rig], [remote, other]] as const) {
    const target = new MemberSpool(route, { mycoHome: home });
    append(target);
    expect((await drain(target, readRegistryEntry(route.root, home)!, member.fetch)).acked).toBe(1);
  }
  other.env.sqlite.close();
});

it('keeps the journal byte-for-byte and only asks for its Projects from later hooks, helper, drain and an open spool', async () => {
  const before = spool.readRecords(session);
  await drain();
  grant();
  rig.env.sqlite.run("UPDATE members SET role='member'");
  // The hook starts while the marker and a live binding coexist.
  bind('first');
  const spy = recordingFetch(rig.fetch);
  await runHook('session-start', input('sess_later'), { fetch: spy.fetch, helpers: 'run' });
  await helperPass(entry, home, { fetch: spy.fetch })(Date.now() + 5000, { force: true });
  const lines: string[] = [];
  await runDrain(args, { ...deps(spy.fetch), stdout: line => lines.push(line) });
  await drain(spool, entry, spy.fetch);
  expect(spy.requests.map(request => request.path)).toEqual(['/tokens/refresh', '/members/projects/list']);
  expect(spool.sessionIds()).toEqual([session]);
  expect(lines.join(' ')).toContain('myco member join');
  expect(spool.readRecords(session)).toEqual(before);
  expect(spool.readRefused().entries.map(r => [r.code, r.held])).toEqual([['no_project', undefined]]);
});

it('keeps sign-in through retirement and explicit cleanup of the last destination', async () => {
  await drain();
  expect(readRegistryEntry(entry.root, home)).toBeNull();
  expect(await runLeave(['--purge', ...args], deps(rig.fetch))).toBe(true);
  expect(spool.sessionIds()).toEqual([]);
  expect(readDeploymentMembership(serverUrl, home)?.tokenId).toBe(rig.tokenId);
});

it('ignores cached and fresh connection directives until a validated join delivers held events once', async () => {
  const key = rootKeyFor(entry.root, home);
  const direct = () => cacheMachineSettings(serverUrl, { leaves: { 'capture.connect_roots': { [key]: projectId } } }, home);
  direct();
  await drain();
  expect(machineAutoJoinLeaves(serverUrl, home).connectRoots[key]).toBeUndefined();
  grant();
  direct();
  expect(joinStanding(entry.root, key, serverUrl, home, Date.now()).standing).toBe('left');
  expect(await runJoin([serverUrl, '--project', projectId, '--root', entry.root], deps(rig.fetch))).toBeTruthy();
  await drain();
  await drain();
  expect(rig.rows('events')).toBe(1);
});

it('keeps the connection on header loss, archive, service failure and context refusal', async () => {
  expect((await drain(spool, entry, (url, init) => {
    const headers = new Headers(init?.headers);
    headers.delete('x-myco-project');
    return rig.fetch(url, { ...init, headers });
  })).endedBy).toBe('refused');
  expect(spool.readRefused().entries[0].code).toBe('project_header');
  expect((await drain(spool, entry, async () => Response.json({ persisted: false, code: 'project_archived' }, { headers: rig.headers() }))).endedBy).toBe('refused');
  expect((await drain(spool, entry, async () => new Response(null, { status: 503 }))).endedBy).toBe('retry');
  const spy = recordingFetch((url, init) => new URL(new Request(url, init).url).pathname === '/context/session'
    ? rig.fetch(url, init) : Promise.resolve(new Response(null, { status: 503 })));
  await runHook('session-start', input('sess_ask'), { fetch: spy.fetch });
  await helperPass(entry, home, { fetch: spy.fetch })(Date.now() + 5000, { force: true });
  expect(spy.requests.some(r => r.path === '/context/session')).toBe(true);
  expect(readRegistryEntry(entry.root, home)?.projectId).toBe(projectId);
});

it('connects the folder again and sends what it held once the person is added, and never after a local leave', async () => {
  const { env, tokenId } = rig;
  grant();
  env.sqlite.run("UPDATE members SET role='member' WHERE id='mem_machine_1'");
  const left = bind('left');
  expect((await drain()).endedBy).toBe('retired');
  expect((await prompt(session)).stdout).toContain('An administrator can add you');
  expect(readRegistryEntry(entry.root, home)).toBeNull();
  expect(await runLeave(['--root', left.root], deps(rig.fetch))).toBe(true);
  await enterProjects(env.db, 'mem_machine_1', projectId);
  await runHook('user-prompt-submit', { ...input('sess_added'), hook_event_name: 'UserPromptSubmit', prompt: 'sample' },
    { fetch: rig.fetch, helpers: 'run', now: () => Date.now() + 3 * 60_000 });
  expect(readRegistryEntry(entry.root, home)).toMatchObject({ projectId, tokenId });
  expect(env.sqlite.query('SELECT session_id FROM sessions').all()).toEqual([{ session_id: session }]);
  expect(readRegistryEntry(left.root, home)).toBeNull();
});

it('finishes an interrupted retirement on the next helper pass', async () => {
  writePrivateFileAtomic(retirementPath(entry, home), JSON.stringify({ at: Date.now(), serverUrl, projectId, tokenId: rig.tokenId }));
  await helperPass(entry, home, { fetch: rig.fetch })(Date.now() + 5000, { force: true });
  expect(readRegistryEntry(entry.root, home)).toBeNull();
  expect((await prompt('sess_new')).stdout).toContain('myco doctor');
  expect((await prompt('sess_next')).stdout).not.toContain('myco doctor');
});

it('tells each capturing session once and stays silent for later sessions', async () => {
  append(spool, 'sess_second');
  await drain();
  expect((await prompt(session)).stdout).toContain('myco doctor');
  expect((await prompt(session)).stdout).not.toContain('myco doctor');
  expect((await prompt('sess_second')).stdout).toContain('myco doctor');
  expect((await prompt('sess_later')).stdout).not.toContain('myco doctor');
});

it('a refused sandbox leaves the signed-in person capturing in the shared home', async () => {
  registerTestMember({ ...entry, ...await rig.otherMachine(), mycoHome: home });
  const sandbox = new ServerClient(entry, rig.fetch, { credentialSource: 'env', mycoHome: home });
  expect((await spool.drainSession(session, sandbox, unboundedBudget())).endedBy).toBe('retired');
  await runHook('session-start', input('sess_person'), { helpers: 'run', fetch: rig.fetch });
  expect(rig.env.sqlite.query('SELECT session_id FROM sessions WHERE session_id = ?').get('sess_person')).toBeTruthy();
});

it('redeems a fresh join code and captures on the same hook', async () => {
  await drain();
  await runHook('session-start', input('sess_code'), { env: { ...process.env, MYCO_JOIN_CODE: await link() }, fetch: rig.fetch });
  expect(spool.sessionIds()).toContain('sess_code');
  expect(joinStanding(entry.root, rootKeyFor(entry.root, home), serverUrl, home, Date.now()).standing).not.toBe('left');
});

it('retires an unbound journal, reports it outside waiting and permits scoped purge', async () => {
  bind('first', 'proj_2');
  await runDrain(args, deps(rig.fetch));
  const checks = await homeReport(home, deps(rig.fetch));
  expect(checks.find(row => row.name === 'Retired Project')?.detail).toContain(projectId);
  expect(checks.find(row => row.name === 'Capture waiting')?.summary).toContain('nothing waiting');
  expect(await runLeave(['--purge', ...args], deps(rig.fetch))).toBe(true);
  expect(readRegistryEntry(entry.root, home)?.projectId).toBe('proj_2');
});

it('a late refusal cannot undo a fresh join with the same credential', async () => {
  append(spool, 'sess_other');
  await drain(spool, entry, async (url, init) => {
    const late = await rig.fetch(url, init);
    await spool.drainSession('sess_other', new ServerClient(entry, rig.fetch), unboundedBudget());
    grant();
    await runJoin([serverUrl, '--project', projectId, '--root', entry.root], deps(rig.fetch));
    return late;
  });
  const fresh = readRegistryEntry(entry.root, home)!;
  expect(fresh).toMatchObject({ projectId, tokenId: entry.tokenId });
  expect(fresh.joinedAt).toBeGreaterThan(entry.joinedAt);
  expect((await drain(spool, fresh)).acked).toBe(1);
});
