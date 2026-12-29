/**
 * `myco member join`, run inside a repository, connects it to a project on the member's Deployment (#1499).
 *
 * No token is typed: the membership `myco login` recorded carries it. The project is one the Deployment holds, named
 * by id or name, or one created for the folder, and the dashboard's project list shows it at once.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordingPlatform } from '../member/helpers/service-platform.js';
import { acceptsJoining } from '../helpers/accepting.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { run as login } from '@myco/cli/login.js';
import { run as runDoctor } from '@myco/cli/member-doctor.js';
import { run as member, runJoin, type MemberCliDeps } from '@myco/cli/member.js';
import { readDeploymentMembership, readRegistryEntry, writeDeploymentMembership } from '@myco/member/registry.js';
import { routedSpoolDir, routingKey } from '@myco/member/routing.js';
import { deploymentScopedHeaders, OWN_SESSION_COUNT_PATH, REPOSITORY_HELD } from '@goondocks/myco-shared/member-protocol';
import { unjoinedRig } from '../member/helpers/server.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { envelope } from '../myco-server/helpers/fixtures.js';

describe('myco member join inside a repository', () => {
  let home: string;
  let repos: string;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-connect-home-'));
    repos = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-connect-repos-'));
    out = [];
    err = [];
    process.exitCode = 0;
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repos, { recursive: true, force: true });
    process.exitCode = 0;
  });

  const repo = (name: string): string => {
    const dir = path.join(repos, name);
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    return dir;
  };
  /** A machine signed in with an invite that names no project, and no agent to set up. */
  const signedIn = async () => {
    const rig = unjoinedRig();
    const key = (await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' })).key;
    expect(await login([`https://s/join#${key}`, '--no-agents'], { fetch: rig.fetch as typeof fetch, mycoHome: home, machineId: 'machine_person', ask: acceptsJoining, cwd: repos, stdout: () => {}, stderr: () => {}, worker: { home, runner: recordingPlatform().runner } })).toBe(true);
    return rig;
  };
  const deps = (rig: ReturnType<typeof unjoinedRig>, cwd: string, extra: Record<string, unknown> = {}) => ({
    fetch: rig.fetch as typeof fetch, mycoHome: home, cwd, agents: () => [], stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), worker: { home, runner: recordingPlatform().runner }, ...extra,
  });
  const projects = (rig: ReturnType<typeof unjoinedRig>) => rig.env.sqlite.query('SELECT project_id, name FROM projects ORDER BY created_at, project_id').all() as { project_id: string; name: string }[];

  it('binds a repository’s address to the project chosen for it, and creates no second project for an address already held', async () => {
    const rig = await signedIn(), addressed = (name: string, address: string) => { const dir = repo(name); execFileSync('git', ['remote', 'add', 'origin', `git@git.example:team/${address}.git`], { cwd: dir }); return dir; };
    const holders = () => rig.env.sqlite.query('SELECT remote, project_id AS id FROM project_remotes ORDER BY remote').all();
    const made = (await runJoin(['--new'], deps(rig, addressed('work', 'work'))))!.projectId;
    expect((await runJoin(['--project', made], deps(rig, addressed('docs', 'docs'))))?.projectId).toBe(made);
    expect(holders()).toEqual([{ remote: 'git.example/team/docs', id: made }, { remote: 'git.example/team/work', id: made }]);
    const clone = addressed('work-again', 'work'), before = projects(rig);
    expect(await runJoin(['--new', 'Another'], deps(rig, clone))).toBeNull();
    expect(err.join('\n')).toContain(`this repository already belongs to project work (${made})`);
    expect([projects(rig), readRegistryEntry(clone, home)]).toEqual([before, null]);
    // The same address held by a project its person is not in: one sentence, however the folder was to be connected.
    rig.env.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('git.example/team/theirs','proj_1',1)");
    rig.env.sqlite.run("UPDATE members SET role='member'");
    const theirs = addressed('theirs', 'theirs');
    // Its code says so whatever the words.
    for (const [reworded, reason] of [[{}, REPOSITORY_HELD], [{ reason: 'Ask to be added.' }, 'Ask to be added.']] as const) for (const args of [['--new'], ['--project', made]]) {
      err.length = 0;
      const fetch = async (input: Request | string | URL, init?: RequestInit) => {
        const answer = await rig.fetch(input as never, init), body = await answer.clone().json().catch(() => null) as Record<string, unknown> | null;
        return body?.code === 'repository_held' ? Response.json({ ...body, ...reworded }) : answer;
      };
      expect(await runJoin(args, deps(rig, theirs, { fetch }))).toBeNull();
      expect(err).toEqual([`myco member join: ${reason}`]);
    }
    expect([projects(rig), readRegistryEntry(theirs, home)]).toEqual([before, null]);
  });

  describe('a repository that sent to another server', () => {
    const WORK = 'https://work.example';
    const NEXT = 'You can delete the ones that are only yours on that server’s Sessions page; an administrator can delete any. To stop seeing this, run `myco cutover --dismiss-earlier-copies`.';
    let requests: { host: string; path: string; sent: string }[];
    /** A machine signed in to both servers, with a repository that sent `sessions` sessions to the first. `work` stands in for that server from here on. */
    const moved = async (sessions: number) => {
      const here = await signedIn();
      const there = unjoinedRig();
      const server: { fetch: typeof fetch } = { fetch: there.fetch as typeof fetch };
      requests = [];
      const both = (async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const { host, pathname } = new URL(request.url);
        requests.push({ host, path: pathname, sent: `${request.url} ${JSON.stringify([...request.headers])} ${await request.clone().text()}` });
        return host === 'work.example' ? server.fetch(request, { signal: init?.signal }) : here.fetch(request);
      }) as typeof fetch;
      const key = (await issueEnrollmentAuthority(there.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' })).key;
      const terminal = { ...deps(here, repos), fetch: both, terminal: true };
      expect(await login([`${WORK}/join#${key}`, '--no-agents'], { fetch: both, mycoHome: home, machineId: 'machine_person', ask: acceptsJoining, cwd: repos, stdout: () => {}, stderr: () => {}, worker: terminal.worker })).toBe(true);
      const dir = repo('billing-service');
      const at = { ...terminal, cwd: dir };
      const { projectId } = (await runJoin([WORK, '--new'], at))!;
      const member = readDeploymentMembership(WORK, home)!;
      for (let n = 0; n < sessions; n += 1) {
        const sent = await there.fetch(`${WORK}/events`, { method: 'POST', headers: { ...deploymentScopedHeaders(member), 'x-myco-project': projectId },
          body: JSON.stringify(envelope({ eventId: crypto.randomUUID(), sessionId: `sent-${n}`, kind: 'prompt', payload: { promptId: crypto.randomUUID(), text: 'hello', origin: 'user' } })) });
        expect(await sent.json()).toMatchObject({ persisted: true });
      }
      const remove = (sessionId: string) => there.env.sqlite.run('INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES (?, ?, 1, ?)', [projectId, sessionId, member.memberId!]);
      out.length = 0;
      requests.length = 0;
      return { at, dir, projectId, server, there, remove };
    };
    /** The first server answers at a new address as well, where this machine is signed in too. */
    const readdressed = async (at: MemberCliDeps, there: ReturnType<typeof unjoinedRig>) => {
      const again = await issueMemberToken(there.env.db, { memberId: readDeploymentMembership(WORK, home)!.memberId!, machineId: 'machine_person' }, Date.now());
      writeDeploymentMembership({ serverUrl: 'https://new.example', token: again.token, machineId: 'machine_person', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
      return ((input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        return new URL(request.url).host === 'new.example' ? there.fetch(request) : (at.fetch as typeof fetch)(request, init);
      }) as typeof fetch;
    };
    const record = () => path.join(home, 'member', 'left-behind.json');
    const left = () => JSON.parse(fs.readFileSync(record(), 'utf8')).left as { memberId?: string }[];
    const said = () => out.filter((line) => line.includes('work.example'));
    const status = async (at: MemberCliDeps, ...args: string[]) => { out.length = 0; await member(['status', ...args], at); return said(); };
    const doctor = async (at: MemberCliDeps) => { out.length = 0; await runDoctor([], 'registry', at); return said(); };

    it('is told of by name and number when it joins the next one, and by status and doctor until nothing is left there', async () => {
      const { at, dir, projectId, remove } = await moved(3);
      expect(await runJoin(['https://s', '--new'], at)).toMatchObject({ serverUrl: 'https://s' });
      expect(said()).toEqual([`This repository sent to ${WORK} until now. 3 of your sessions are still there. ${NEXT}`]);
      // The earlier server is asked one question, about the project it holds, and neither server hears of the other.
      expect(requests.filter(({ host }) => host === 'work.example').map(({ path }) => path)).toEqual([OWN_SESSION_COUNT_PATH]);
      expect(requests.find(({ path }) => path === OWN_SESSION_COUNT_PATH)!.sent).toContain(projectId);
      expect(requests.filter(({ host, sent }) => host === 'work.example' ? /https:\/\/s(?![a-z])/.test(sent) : sent.includes('work.example') || sent.includes(projectId))).toEqual([]);

      remove('sent-0');
      expect(await status(at)).toEqual([`earlier:    ${dir} sent to ${WORK} before. 2 of your sessions are still there. ${NEXT}`]);
      remove('sent-1');
      // Signed in to both, a person's doctor lists each server too.
      const signedIn = `  ${WORK}: no repository yet`;
      expect(await doctor(at)).toEqual([signedIn, `  Earlier server: ${dir} sent to ${WORK} before. 1 of your sessions is still there. ${NEXT}`]);
      // Joining the same server again replaces nothing, so there is nothing new to say.
      out.length = 0;
      await runJoin(['https://s', '--project', readRegistryEntry(dir, home)!.projectId], at);
      expect(said()).toEqual([]);
      remove('sent-2');
      expect(await status(at)).toEqual([]);
      requests.length = 0;
      expect([await status(at), await doctor(at)]).toEqual([[], [signedIn]]);
      expect(requests.filter(({ path }) => path === OWN_SESSION_COUNT_PATH)).toEqual([]);
    });

    it('is told of on a terminal alone: an agent that joins, or asks for the status, reads nothing of it and nobody is asked', async () => {
      const { at } = await moved(1);
      const agent = { ...at, terminal: false };
      await runJoin(['https://s', '--new'], agent);
      expect([said(), await status(agent), await doctor(agent)]).toEqual([[], [], []]);
      expect(requests.filter(({ path }) => path === OWN_SESSION_COUNT_PATH)).toEqual([]);
      expect(await status(at)).toHaveLength(1);
    });

    it('is not told of in a terminal that a marked agent session opened', async () => {
      const { at } = await moved(1);
      await runJoin(['https://s', '--new'], at);
      const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      try {
        const opened = (env: NodeJS.ProcessEnv) => status({ ...at, terminal: undefined, env });
        expect(await opened({ GROK_AGENT: '1', GROK_SESSION_ID: 'session' })).toEqual([]);
        expect(await opened({})).toHaveLength(1);
      } finally { if (tty === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY; else Object.defineProperty(process.stdout, 'isTTY', tty); }
    });

    it('is forgotten only for the same member with nothing there and nothing known to wait here', async () => {
      const { at, dir, projectId, remove } = await moved(1);
      await runJoin(['https://s', '--new'], at);
      remove('sent-0');
      const [one] = left();
      const spool = routedSpoolDir({ serverUrl: WORK, projectId }, home);
      fs.rmSync(spool, { recursive: true });
      fs.writeFileSync(spool, 'not a folder');
      const uncounted = `earlier:    ${dir} sent to ${WORK} before. Some of your sessions may still be there; they could not be counted. ${NEXT}`;
      expect([await status(at), left()]).toEqual([[uncounted], [one]]);
      fs.rmSync(spool);
      const kept = path.join(home, 'member', 'claims', routingKey({ serverUrl: WORK, projectId }), 'opencode-kept.lock.pending');
      fs.mkdirSync(kept, { recursive: true });
      fs.writeFileSync(path.join(kept, 'one.jsonl'), '{}\n');
      expect([await status(at), left()], 'an agent\'s plugin kept capture for it').toEqual([[uncounted], [one]]);
      fs.rmSync(kept, { recursive: true });
      fs.writeFileSync(record(), JSON.stringify({ version: 1, left: [{ ...one, memberId: undefined }] }));
      expect([await status(at), left()]).toEqual([[uncounted], [{ ...one, memberId: undefined }]]);
    });

    it('is not told of a server that only changed its address, where the sessions are the ones in use', async () => {
      const { at, projectId, there } = await moved(1);
      const moving = await readdressed(at, there);
      await runJoin(['https://new.example', '--project', projectId], { ...at, fetch: moving });
      expect([said(), await status({ ...at, fetch: moving })]).toEqual([[], []]);
    });
  });
});
