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
  target.append(sessionId, sessionStartEvent({ agent: 'claude-code', sessionId, stage: target.stagerFor(sessionId) }, { startedAt: Date.now() }));
}
const drain = (target = spool, route = entry, fetch = rig.fetch) =>
  target.drainSession(session, new ServerClient(route, fetch, { mycoHome: home }), unboundedBudget(), { force: true });
const prompt = (sessionId: string, fetch = rig.fetch) => runHook('user-prompt-submit',
  { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'sample', cwd: entry.root }, { fetch });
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

it('keeps the journal byte-for-byte and sends zero requests from later hooks, helper, drain and an open spool', async () => {
  const before = spool.readRecords(session);
  await drain();
  const spy = recordingFetch(rig.fetch);
  await prompt('sess_later', spy.fetch);
  await helperPass(entry, home, { fetch: spy.fetch })(Date.now() + 5000, { force: true });
  const lines: string[] = [];
  await runDrain(args, { ...deps(spy.fetch), stdout: line => lines.push(line) });
  await drain(spool, entry, spy.fetch);
  expect(spy.requests.length).toBe(0);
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
  rig.env.sqlite.run("UPDATE member_credentials SET bound_project_id=NULL, purpose='person', source_enrollment_id=NULL WHERE id=?", [rig.tokenId]);
  direct();
  expect(joinStanding(entry.root, key, serverUrl, home, Date.now()).standing).toBe('left');
  expect(await runJoin([serverUrl, '--project', projectId, '--root', entry.root], deps(rig.fetch))).toBeTruthy();
  await drain();
  await drain();
  expect(rig.rows('events')).toBe(1);
});

it('keeps the connection on header loss, archive, service failure and context refusal', async () => {
  const client = new ServerClient(entry, rig.fetch, { mycoHome: home });
  expect(await client.postPersisted('/context/session', {}, unboundedBudget())).toMatchObject({ code: 'no_project' });
  expect((await drain(spool, entry, (url, init) => {
    const headers = new Headers(init?.headers);
    headers.delete('x-myco-project');
    return rig.fetch(url, { ...init, headers });
  })).endedBy).toBe('refused');
  expect(spool.readRefused().entries[0].code).toBe('project_header');
  expect((await drain(spool, entry, async () => Response.json({ persisted: false, code: 'project_archived' }, { headers: rig.headers() }))).endedBy).toBe('refused');
  expect((await drain(spool, entry, async () => new Response(null, { status: 503 }))).endedBy).toBe('retry');
  expect(readRegistryEntry(entry.root, home)?.projectId).toBe(projectId);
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
