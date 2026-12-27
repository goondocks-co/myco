/**
 * `myco member join`, run inside a repository, connects it to a project on the member's Deployment (#1499).
 *
 * No token is typed: the membership `myco login` recorded carries it. The project is one the Deployment holds, named
 * by id or name, or one created for the folder, and the dashboard's project list shows it at once.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordingPlatform } from '../member/helpers/service-platform.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { run as login } from '@myco/cli/login.js';
import { run as cutover } from '@myco/cli/cutover.js';
import { run as runDoctor } from '@myco/cli/member-doctor.js';
import { run as member, runJoin, type MemberCliDeps } from '@myco/cli/member.js';
import { readDeploymentMembership, readRegistryEntry, writeDeploymentMembership } from '@myco/member/registry.js';
import { routedSpoolDir, routingKey } from '@myco/member/routing.js';
import { deploymentScopedHeaders, OWN_SESSION_COUNT_PATH, RESOLVE_PROJECT_PATH, REPOSITORY_HELD } from '@goondocks/myco-shared/member-protocol';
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
    expect(await login([`https://s/join#${key}`, '--no-agents'], { fetch: rig.fetch as typeof fetch, mycoHome: home, machineId: 'machine_person', cwd: repos, stdout: () => {}, stderr: () => {}, worker: { home, runner: recordingPlatform().runner } })).toBe(true);
    return rig;
  };
  const deps = (rig: ReturnType<typeof unjoinedRig>, cwd: string, extra: Record<string, unknown> = {}) => ({
    fetch: rig.fetch as typeof fetch, mycoHome: home, cwd, agents: () => [], stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), worker: { home, runner: recordingPlatform().runner }, ...extra,
  });
  const projects = (rig: ReturnType<typeof unjoinedRig>) => rig.env.sqlite.query('SELECT project_id, name FROM projects ORDER BY created_at, project_id').all() as { project_id: string; name: string }[];

  it('creates a project named for the folder with --new, connects the folder to it, and the Deployment lists it at once', async () => {
    const rig = await signedIn();
    const dir = repo('billing-service');
    const entry = await runJoin(['--new'], deps(rig, dir));
    expect(entry).not.toBeNull();
    const created = projects(rig).find((p) => p.name === 'billing-service');
    expect(created?.project_id).toMatch(/^proj_[0-9a-f]{32}$/);
    expect(readRegistryEntry(dir, home)).toMatchObject({ projectId: created!.project_id, serverUrl: 'https://s' });
    expect(out.join('\n')).toContain(`Connected ${dir} to project billing-service (${created!.project_id})`);
    expect(err).toEqual([]);
  });

  it.each(['--new', 'interactive'])('names a new Project for the main checkout from a linked worktree (%s)', async (mode) => {
    const rig = await signedIn();
    const main = repo('whisker-sites');
    const linked = path.join(repos, 'w9-task-5-terraform-alerts');
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: main });
    execFileSync('git', ['worktree', 'add', '-qb', 'worker', linked], { cwd: main, stdio: 'pipe' });
    const entry = await runJoin(mode === '--new' ? ['--new', '--no-worker'] : ['--no-worker'], deps(rig, linked, { ask: async () => 'n' }));
    expect(entry).not.toBeNull();
    expect(projects(rig).find((p) => p.project_id === entry!.projectId)?.name).toBe('whisker-sites');
  });

  it('reads a server URL after --new as the Deployment, and names the project for the folder', async () => {
    const rig = await signedIn();
    const dir = repo('ledger');
    expect((await runJoin(['--new', 'https://s'], deps(rig, dir)))?.serverUrl).toBe('https://s');
    const before = ['a', 'b'];
    expect(projects(rig).map((p) => p.name).filter((name) => !before.includes(name))).toEqual(['ledger']);
    expect(readRegistryEntry(dir, home)?.projectId).toBe(projects(rig).find((p) => p.name === 'ledger')!.project_id);
  });

  it('connects a second repository to an existing project by name or by id, with no token typed', async () => {
    const rig = await signedIn();
    await runJoin(['--new', 'Shared work'], deps(rig, repo('one')));
    const shared = projects(rig).find((p) => p.name === 'Shared work')!;
    const byName = repo('two');
    expect((await runJoin(['--project', 'shared WORK'], deps(rig, byName)))?.projectId).toBe(shared.project_id);
    const byId = repo('three');
    expect((await runJoin(['--project', shared.project_id], deps(rig, byId)))?.projectId).toBe(shared.project_id);
    expect(projects(rig).filter((p) => p.name === 'Shared work')).toHaveLength(1);
  });

  it('connects without a terminal when the Deployment already holds the repository remote', async () => {
    const rig = await signedIn();
    const signedInMember = readDeploymentMembership('https://s', home)!;
    const response = await rig.fetch(`https://s${RESOLVE_PROJECT_PATH}`, {
      method: 'POST', headers: deploymentScopedHeaders(signedInMember),
      body: JSON.stringify({ rootKey: 'a'.repeat(64), label: 'Shared work', remote: 'https://git.example/team/work.git' }),
    });
    const existing = await response.json() as { projectId: string };
    expect(existing.projectId).toBeString();
    const dir = repo('clone-with-another-name');
    execFileSync('git', ['remote', 'add', 'origin', 'git@git.example:team/work.git'], { cwd: dir });
    expect(await runJoin([], deps(rig, dir, { ask: async () => null }))).not.toBeNull();
    expect(readRegistryEntry(dir, home)?.projectId).toBe(existing.projectId);
    expect(out.join('\n')).toContain(`Connected ${dir} to project Shared work (${existing.projectId})`);
  });

  it('asks a terminal which project, lists them where none can answer, and connects nothing on an answer that names none', async () => {
    const rig = await signedIn();
    await runJoin(['--new', 'Existing'], deps(rig, repo('first')));
    const dir = repo('second');
    // No terminal: the projects and both commands are listed, and nothing is written.
    expect(await runJoin([], deps(rig, dir, { ask: async () => null }))).toBeNull();
    expect(out.join('\n')).toContain('1) Existing');
    expect(err.join('\n')).toContain('myco member join --project <id or name>');
    expect(readRegistryEntry(dir, home)).toBeNull();
    // A terminal picks the first, or a new one named for the folder.
    const asked: string[] = [];
    expect((await runJoin([], deps(rig, dir, { ask: async (q: string) => { asked.push(q); return '1'; } })))?.projectId).toBe(projects(rig).find((p) => p.name === 'Existing')!.project_id);
    expect(asked[0]).toContain('n) a new project named "second"');
    const third = repo('third');
    expect((await runJoin([], deps(rig, third, { ask: async () => 'n' })))?.projectId).toBe(projects(rig).find((p) => p.name === 'third')!.project_id);
    const fourth = repo('fourth');
    expect(await runJoin([], deps(rig, fourth, { ask: async () => '9' }))).toBeNull();
    expect(readRegistryEntry(fourth, home)).toBeNull();
  });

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

  it('refuses outside a repository and on a machine not signed in, naming what to do', async () => {
    const rig = unjoinedRig();
    expect(await runJoin(['--new'], deps(rig, repo('lonely')))).toBeNull();
    expect(err.join('\n')).toContain('run `myco login <address>` first');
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
      expect(await login([`${WORK}/join#${key}`, '--no-agents'], { fetch: both, mycoHome: home, machineId: 'machine_person', cwd: repos, stdout: () => {}, stderr: () => {}, worker: terminal.worker })).toBe(true);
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
      expect(await doctor(at)).toEqual([`  Earlier server: ${dir} sent to ${WORK} before. 1 of your sessions is still there. ${NEXT}`]);
      // Joining the same server again replaces nothing, so there is nothing new to say.
      out.length = 0;
      await runJoin(['https://s', '--project', readRegistryEntry(dir, home)!.projectId], at);
      expect(said()).toEqual([]);
      remove('sent-2');
      expect(await status(at)).toEqual([]);
      requests.length = 0;
      expect([await status(at), await doctor(at)]).toEqual([[], []]);
      expect(requests.filter(({ path }) => path === OWN_SESSION_COUNT_PATH)).toEqual([]);
    });

    it('is told of no more once it sends to the first again, is told of after leaving that and joining the next, and not once the person dismisses it', async () => {
      const { at, projectId } = await moved(1);
      await runJoin(['https://s', '--new'], at);
      expect(await status(at)).toHaveLength(1);
      await runJoin([WORK, '--project', projectId], at);
      await member(['leave'], at);
      expect(await status(at)).toEqual([]);
      out.length = 0;
      await runJoin(['https://s', '--new', 'again'], at);
      expect(said()).toHaveLength(1);
      expect(await doctor(at)).toHaveLength(1);
      expect(await cutover(['--dismiss-earlier-copies'], { ...at, env: { HOME: home } })).toBe(true);
      expect(out.filter((line) => line.startsWith('Dismissed'))).toHaveLength(1);
      expect([await status(at), await doctor(at)]).toEqual([[], []]);
    });

    it.each([
      ['is too old to be asked', async () => Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'x-myco-protocol': '1' } })],
      ['cannot be reached', async () => { throw new TypeError('unreachable'); }],
      ['ended the sign-in', async () => Response.json({ error: 'unauthorized' }, { status: 401 })],
      ['answers something else', async () => Response.json({ persisted: true, count: 'many' }, { headers: { 'x-myco-protocol': '1' } })],
      ['never answers', (_: unknown, init?: RequestInit) => new Promise<Response>((_answer, stop) => init?.signal?.addEventListener('abort', () => stop(init.signal!.reason)))],
    ])('is told of without a number when the server %s, and joins all the same', async (_, answer) => {
      const { at, dir, server } = await moved(2);
      server.fetch = answer as typeof fetch;
      const from = Date.now();
      expect(await runJoin(['https://s', '--new'], at)).toMatchObject({ serverUrl: 'https://s' });
      expect(Date.now() - from).toBeLessThan(8_000);
      expect(readRegistryEntry(dir, home)?.serverUrl).toBe('https://s');
      expect(said()).toEqual([`This repository sent to ${WORK} until now. Some of your sessions may still be there; they could not be counted. ${NEXT}`]);
      expect(err).toEqual([]);
    }, 20_000);

    it('is told of on a terminal alone: an agent that joins, or asks for the status, reads nothing of it and nobody is asked', async () => {
      const { at } = await moved(1);
      const agent = { ...at, terminal: false };
      await runJoin(['https://s', '--new'], agent);
      expect([said(), await status(agent), await doctor(agent)]).toEqual([[], [], []]);
      expect(requests.filter(({ path }) => path === OWN_SESSION_COUNT_PATH)).toEqual([]);
      expect(await status(at)).toHaveLength(1);
    });

    it('is told of by status in its own folder, and in another only when every repository is asked for', async () => {
      const { at } = await moved(1);
      await runJoin(['https://s', '--new'], at);
      const elsewhere = { ...at, cwd: repo('other-service') };
      await runJoin(['https://s', '--new'], elsewhere);
      expect(await status(elsewhere)).toEqual([]);
      expect([(await status(at)).length, (await status(elsewhere, '--all')).filter((line) => line.startsWith('earlier:')).length]).toEqual([1, 1]);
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

    it('is counted with the sign-in as it is held, and nothing waits for a command that holds the connections', async () => {
      const { at, remove, server, there } = await moved(1);
      writeDeploymentMembership({ ...readDeploymentMembership(WORK, home)!, refreshAfter: 1 }, { mycoHome: home });
      const held = readDeploymentMembership(WORK, home);
      const noise: string[] = [];
      const write = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { noise.push(String(chunk)); return true; }) as never);
      try {
        await runJoin(['https://s', '--new'], at);
        expect(said()).toEqual([expect.stringContaining('1 of your sessions is still there.')]);
        server.fetch = (async () => Response.json({ error: 'unauthorized' }, { status: 401 })) as unknown as typeof fetch;
        expect(await status(at)).toEqual([expect.stringContaining('they could not be counted')]);
      } finally { write.mockRestore(); }
      expect(requests.filter(({ host }) => host === 'work.example').map(({ path }) => path)).toEqual([OWN_SESSION_COUNT_PATH, OWN_SESSION_COUNT_PATH]);
      expect([readDeploymentMembership(WORK, home), noise.filter((line) => line.includes('work.example'))]).toEqual([held, []]);

      server.fetch = there.fetch as typeof fetch;
      remove('sent-0');
      const busy = Bun.spawn([process.execPath, '-e', `import { withRegistryLock } from ${JSON.stringify(path.resolve('packages/myco/src/member/registry.ts'))};
        withRegistryLock(() => { require('node:fs').writeSync(1, 'held'); Bun.sleepSync(12_000); }, ${JSON.stringify(home)});`], { stdout: 'pipe', stderr: 'inherit' });
      try {
        await busy.stdout.getReader().read();
        const from = Date.now();
        expect(await status(at)).toEqual([]);
        expect(await cutover(['--dismiss-earlier-copies'], { ...at, env: { HOME: home } })).toBe(false);
        expect(err.splice(0)).toEqual([expect.stringContaining('nothing was dismissed. Run this again in a moment.')]);
        expect(Date.now() - from).toBeLessThan(8_000);
      } finally { busy.kill(); await busy.exited; }
      // It stayed recorded, so it is asked about once more, and forgotten now that nothing holds the connections.
      requests.length = 0;
      expect([await status(at), await status(at)]).toEqual([[], []]);
      expect(requests.filter(({ path }) => path === OWN_SESSION_COUNT_PATH)).toHaveLength(1);
    }, 40_000);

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

    it('names every folder in one line, also when setting up an agent fails, and is dismissed only when that is kept, naming nothing where no person reads', async () => {
      const { at, dir, projectId } = await moved(1);
      const second = { ...at, cwd: repo('billing-clone'), env: { HOME: home, TOKEN: readDeploymentMembership('https://s', home)!.token } };
      await runJoin([WORK, '--project', projectId], second);
      const next = (await runJoin(['https://s', '--new'], at))!;
      out.length = 0;
      expect([await runJoin(['https://s', '--project', next.projectId, '--token-env', 'TOKEN', '--provision', 'no-such-agent'], second), said()]).toEqual([null, [`This repository sent to ${WORK} until now. 1 of your sessions is still there. ${NEXT}`]]);
      const told = [`earlier:    ${dir} and ${second.cwd} sent to ${WORK} before. 1 of your sessions is still there. ${NEXT}`];
      const all = async () => (await status(at, '--all')).filter((line) => line.startsWith('earlier:'));
      const dismiss = () => { out.length = err.length = 0; return cutover(['--dismiss-earlier-copies'], { ...second, terminal: false }); };
      const rename = fs.renameSync;
      const full = spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (to === record()) throw new Error('no space left'); rename(from, to); });
      try { expect(await dismiss()).toBe(false); } finally { full.mockRestore(); }
      expect([[...out], err, await all()]).toEqual([[], [expect.stringContaining(`nothing was dismissed. Check that you can read and write ${record()}`)], told]);
      expect([await dismiss(), [...out], await all()]).toEqual([true, ['Dismissed what repositories here left on servers they sent to before.'], []]);
    });

    it('is told of when one of two folders that left it stays with the same server at another address', async () => {
      const { at, projectId, there } = await moved(1);
      const second = { ...at, cwd: repo('billing-clone') };
      await runJoin([WORK, '--project', projectId], second);
      const moving = await readdressed(at, there);
      await runJoin(['https://new.example', '--project', projectId], { ...at, fetch: moving, terminal: false });
      await runJoin(['https://s', '--new'], { ...second, fetch: moving, terminal: false });
      expect((await status({ ...at, fetch: moving }, '--all')).filter((line) => line.startsWith('earlier:'))).toEqual([expect.stringContaining(`${second.cwd} sent to ${WORK} before. 1 of your sessions is still there.`)]);
    });

    it('is not told of a server that only changed its address, where the sessions are the ones in use', async () => {
      const { at, projectId, there } = await moved(1);
      const moving = await readdressed(at, there);
      await runJoin(['https://new.example', '--project', projectId], { ...at, fetch: moving });
      expect([said(), await status({ ...at, fetch: moving })]).toEqual([[], []]);
    });
  });
});
