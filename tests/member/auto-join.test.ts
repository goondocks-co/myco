import { publishFixtureDocuments } from '../myco-server/helpers/fixtures.js';
/**
 * Auto-join (#1547): a git repository this machine meets with no connection of its own joins the machine's default
 * Deployment by itself, through the real hooks, the member helper's join bucket and `myco member auto-join` against the
 * in-process Deployment.
 *
 * Repositories are made under `target/`, inside the checkout: every temporary folder is one the machine never
 * captures, so a repository there would say nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JOIN_BUCKET, listJoinRequests, markLeft, markSweepDone, placeRepository, askedAbout, notCapturedNotice, readAutoJoinState, rootKeyFor, silentRepository, unreportedSessions } from '@myco/member/auto-join.js';
import type { DetachedSpawn } from '@myco/runtime/spawn-detached.js';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { cacheDeploymentFeatures } from '@myco/member/context-cache.js';
import { cacheMachineSettings } from '@myco/member/machine-settings.js';
import { readMissingMembership } from '@myco/member/no-membership.js';
import { appendPending, expirePending, listPending, PENDING_MAX_RECORDS, PENDING_TTL_MS, pendingDir, pendingSpool, recordJoinEvidence } from '@myco/member/pending.js';
import { collectCandidates, runImport } from '@myco/member/import.js';
import { acquireRegistryLock, disconnectRootBindings, readRegistryEntry, readDeploymentMembership, REGISTRY_VERSION, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { MemberSpool } from '@myco/member/spool.js';
import { resolveCredential } from '@myco/member/credential.js';
import { mintId, promptEvent, sessionStartEvent } from '@myco/member/envelope.js';
import { observeSetupStatus } from '@myco/setup/observe.js';
import { renderSetupStatus } from '@myco/cli/setup-status.js';
import { captureHealthChecks, waitingMemberChecks } from '@myco/cli/doctor-capture.js';
import { joinPass, runAutoJoin } from '@myco/cli/member-auto-join.js';
import { helperPass } from '@myco/cli/member-helper.js';
import { kickHelper, runHelper, type HelperPass, type HelperPassResult } from '@myco/member/helper.js';
import { GIT_AT_TURN_END_FEATURE, REPOSITORY_HELD } from '@goondocks/myco-shared/member-protocol';
import { enterProjects } from '../myco-server/helpers/projects.js';
import { autoJoinHold } from '@myco/member/auto-join-hook.js';
import { noteRepositoryFolders } from '@myco/member/moved-repository.js';
import { memberTranscriptRoutingKey } from '@myco/member/transcript-routing.js';
import {  } from '@myco-server-worker/ingest/parse.js';
import { run as runMemberCli } from '@myco/cli/member.js';
import { run as logout } from '@myco/cli/logout.js';
import { memberRig, tempMycoHome, TEST_MACHINE_ID, TEST_PROJECT_ID, type MemberRig } from './helpers/server.js';
import { addPlugins, HYPHA } from '../helpers/plugins.js';
import { envelope, memberPost, publishFixture, uuid } from '../myco-server/helpers/fixtures.js';
import { asOwner, OWNER_ENV } from '../myco-server/helpers/owner.js';
import type { SessionFamily } from '@goondocks/myco-shared/session-family';
import worker from '@myco-server-worker/index.js';
import { recordingFetch, runHelperHere, runHookWithHookRows as runHook } from './helpers/hooks.js';

const SERVER_URL = 'https://member-test.invalid';
const savedHome = process.env.MYCO_HOME;
const savedTemporary = process.env.MYCO_TEMPORARY_FOLDERS;
const savedCache = process.env.XDG_CACHE_HOME;
/** The one folder these tests treat as temporary, wherever the checkout lives. */
let temporary: string;
let mycoHome: string;
let rig: MemberRig;
let base: string;
/** The helpers a hook's kick started, by their arguments; none runs. */
let spawned: Array<{ args: readonly string[] }>;
/**
 * The helper starts a hook makes here: the join bucket's is recorded and never runs (its claim names this live process,
 * as a helper on its way would); a project's runs here, so what reaches the project is delivered as it would be.
 */
const spawn: DetachedSpawn = (_command, args) => {
  if (!args.includes('--join')) return runHelperHere(args);
  spawned.push({ args });
  return { started: true, pid: process.pid };
};
/** The kick of the member helper's join bucket, as its arguments end. */
const joinKick = (): string[] => ['member', 'helper', '--join', '--home', mycoHome];
/** The repositories waiting for the helper to try them. */
const requested = (): string[] => listJoinRequests(mycoHome).map((r) => r.root);

/** A git repository under `parent`, with `origin` when a remote is named. */
function repository(parent: string, name: string, remote: string | null): string {
  const root = path.join(parent, name);
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  if (remote !== null) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: root });
  return fs.realpathSync(root);
}

/** The machine's folders, as the Deployment holds them for it. */
function captureFolders(folders: string[]): void {
  rig.env.sqlite.run(`INSERT OR REPLACE INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.auto_join_roots', ?, 1, ?)`,
    [TEST_MACHINE_ID, JSON.stringify(folders), `mem_${TEST_MACHINE_ID}`]);
  cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': folders, 'capture.connect_roots': {} } }, mycoHome);
}

const transcript = (root: string, sessionId: string): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-auto-join-tx-')), `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: root, message: { role: 'user', content: 'hello' } })}\n`);
  return file;
};

const join = (args: string[]) => runAutoJoin(args, { mycoHome, fetch: rig.fetch, spawn, stdout: () => {}, stderr: () => {} });
const uncaptured = () => rig.env.sqlite.query(`SELECT root_key, label, reason, misses FROM uncaptured_roots ORDER BY label`).all() as Array<{ root_key: string; label: string; reason: string; misses: number }>;

beforeEach(async () => {
  temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-auto-join-temporary-')));
  process.env.MYCO_TEMPORARY_FOLDERS = temporary;
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  rig = await memberRig();
  rig.env.sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES (?, ?, ?)`, [TEST_MACHINE_ID, `mem_${TEST_MACHINE_ID}`, Date.now()]);
  writeDeploymentMembership({ serverUrl: SERVER_URL, token: rig.token, tokenId: rig.tokenId, memberId: `mem_${TEST_MACHINE_ID}`, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome });
  recordDefaultDeployment(SERVER_URL, { mycoHome });
  fs.mkdirSync(path.resolve('target'), { recursive: true });
  base = fs.realpathSync(fs.mkdtempSync(path.join(path.resolve('target'), 'auto-join-')));
  captureFolders([path.join(base, 'Repos')]);
  // The sweep over repositories met before auto-join has its own test; here it has run.
  markSweepDone(mycoHome, Date.now());
  spawned = [];
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  if (savedTemporary === undefined) delete process.env.MYCO_TEMPORARY_FOLDERS; else process.env.MYCO_TEMPORARY_FOLDERS = savedTemporary;
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = savedCache;
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(temporary, { recursive: true, force: true });
});

describe('where a repository stands', () => {
  it('never captures temporary or cache folders, agent or Myco homes, the home folder, or a folder with no git work tree', () => {
    const tmpRepo = repository(fs.mkdtempSync(path.join(temporary, 'scratch-')), 'scratch', 'https://github.com/acme/scratch.git');
    expect(silentRepository(tmpRepo, { mycoHome })).toBe(true);
    expect(silentRepository(fs.realpathSync(os.homedir()), { mycoHome })).toBe(true);
    // The rest under a home folder outside every temporary folder: the checkout's own `target/`.
    const home = base;
    const away = path.join(base, 'away-home');
    if (process.platform !== 'win32') {
      const cached = repository(path.join(home, '.cache'), 'scratch', null);
      expect(silentRepository(cached, { mycoHome: away, home, env: { ...process.env, XDG_CACHE_HOME: 'relative' } })).toBe(true);
    }
    // Every agent's own home, as the agents' manifests name them.
    for (const agent of ['.claude', '.codex', '.cursor', '.copilot', '.gemini', '.windsurf']) expect(silentRepository(repository(path.join(home, agent, 'projects'), 'x', null), { mycoHome: away, home })).toBe(true);
    expect(silentRepository(repository(path.join(home, '.myco-dev'), 'run', null), { mycoHome: away, home })).toBe(true);
    const namedHome = path.join(base, 'homes', 'smoke');
    expect(silentRepository(repository(path.join(namedHome, 'worker', 'runs'), 'r1', null), { mycoHome: namedHome, home })).toBe(true);
    expect(silentRepository(path.join(base, 'Repos', 'removed'), { mycoHome: away, home })).toBe(true);
    // The environment the hook runs in decides what counts as a project, not this process's.
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-auto-join-plain-')));
    try {
      expect(silentRepository(plain, { mycoHome: away, home, env: { MYCO_TEMPORARY_FOLDERS: temporary } })).toBe(true);
      expect(silentRepository(plain, { mycoHome: away, home, env: { MYCO_TEMPORARY_FOLDERS: temporary, MYCO_PROJECT_ROOT: plain } })).toBe(false);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
    expect(silentRepository(repository(path.join(home, 'Repos'), 'widget', null), { mycoHome: away, home })).toBe(false);
    expect(silentRepository(repository(path.join(home, '.config'), 'dotfiles', null), { mycoHome: away, home })).toBe(false);
  });

  it('places a repository under a captured folder, one told to connect, and any other outside the folders', () => {
    const inside = repository(path.join(base, 'Repos'), 'widget', null);
    const outside = repository(path.join(base, 'elsewhere'), 'gadget', null);
    const leaves = { autoJoinRoots: [path.join(base, 'Repos')], connectRoots: {} };
    expect(placeRepository({ root: inside, rootKey: rootKeyFor(inside, mycoHome) }, leaves)).toBe('eligible');
    expect(placeRepository({ root: outside, rootKey: rootKeyFor(outside, mycoHome) }, leaves)).toBe('outside_folders');
    expect(placeRepository({ root: outside, rootKey: rootKeyFor(outside, mycoHome) }, { ...leaves, connectRoots: { [rootKeyFor(outside, mycoHome)]: '' } })).toBe('connected');
    // A clone follows its connected origin, unless its person dismissed it.
    const clone = { root: outside, rootKey: rootKeyFor(outside, mycoHome) }, origin = { origin: { asked: true } };
    expect(placeRepository(clone, leaves, origin)).toBe('connected');
    expect(placeRepository(clone, { ...leaves, dismissedRoots: { [clone.rootKey]: 'x' } }, origin)).toBe('outside_folders');
    // A folder never asked about, by its path or its key, or a dismissal, ends the question wherever the repository lies.
    // Two dots may begin a folder's name.
    for (const root of [inside, outside, repository(path.join(base, '..staging'), 'widget', null)]) {
      const repo = { root, rootKey: rootKeyFor(root, mycoHome) }, none = { quietRoots: [], quietFolders: {}, dismissedRoots: {} };
      const asked = (over: Partial<Parameters<typeof askedAbout>[1]>) => askedAbout(repo, { ...none, ...over }, mycoHome);
      expect([asked({}), asked({ quietRoots: [path.join(base, 'else')] }), asked({ quietFolders: { [repo.rootKey]: 'itself' } })]).toEqual([true, true, true]);
      expect([asked({ quietRoots: [base] }), asked({ quietFolders: { [rootKeyFor(base, mycoHome)]: 'base' } }), asked({ dismissedRoots: { [repo.rootKey]: 'x' } })]).toEqual([false, false, false]);
    }
    expect(notCapturedNotice({ outcome: 'outside_folders', serverUrl: 'https://s' }, { autoJoinRoots: [], asked: false }, null)).toBeNull();
    // `~/` names a folder under the home folder; a relative entry names none.
    expect(placeRepository({ root: inside, rootKey: rootKeyFor(inside, mycoHome) }, { autoJoinRoots: ['~/Repos', 'Repos'], connectRoots: {} }, { home: base })).toBe('eligible');
    expect(placeRepository({ root: inside, rootKey: rootKeyFor(inside, mycoHome) }, { autoJoinRoots: ['Repos'], connectRoots: {} }, { home: base })).toBe('outside_folders');
    // `~\` is the home folder too, as a Windows machine writes it, on every platform.
    expect(placeRepository({ root: inside, rootKey: rootKeyFor(inside, mycoHome) }, { autoJoinRoots: ['~\\Repos'], connectRoots: {} }, { home: base })).toBe('eligible');
  });
});

describe('a hook in a repository with no connection', () => {
  it('spools into the pending spool, dials nothing, asks for its join and starts one helper between concurrent hooks', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const spy = recordingFetch(rig.fetch);
    await runHook('session-start', { session_id: 'sess-a', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-a'), cwd: root }, { helpers: 'run', fetch: spy.fetch, helperSpawn: spawn });
    await runHook('session-start', { session_id: 'sess-b', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-b'), cwd: root }, { helpers: 'run', fetch: spy.fetch, helperSpawn: spawn });
    expect(spy.requests).toEqual([]);
    expect(spawned.map((s) => s.args.slice(-5))).toEqual([joinKick()]);
    expect(requested()).toEqual([root]);
    // The join bucket's marks live with auto-join, apart from every project's spool.
    expect({ marked: fs.existsSync(path.join(mycoHome, 'member', 'auto-join', 'helper.dirty')), spools: fs.existsSync(path.join(mycoHome, 'member', 'spool', 'join')) })
      .toEqual({ marked: true, spools: false });
    expect(listPending({ mycoHome, now: Date.now() }).map((p) => ({ root: p.root, sessions: p.sessions, records: p.records }))).toEqual([{ root, sessions: 2, records: 2 }]);
  });

  it('says nothing and spools nothing in a repository the machine never captures', async () => {
    const root = repository(fs.mkdtempSync(path.join(temporary, 'scratch-')), 'scratch', 'https://github.com/acme/scratch.git');
    const hook = await runHook('user-prompt-submit', { session_id: 'sess-t', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(hook.stdout).not.toContain('not capturing');
    expect(spawned).toEqual([]);
    expect(requested()).toEqual([]);
    expect(listPending({ mycoHome, now: Date.now() })).toEqual([]);
  });

  it('holds what a repository outside the folders captures, and tells the session once, after the join has read the folders', async () => {
    const root = repository(path.join(base, 'elsewhere'), 'gadget', 'https://github.com/acme/gadget.git');
    const prompt = (n: number) => runHook('user-prompt-submit', { session_id: 'sess-o', hook_event_name: 'UserPromptSubmit', prompt: `hi ${n}`, cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    await runHook('session-start', { session_id: 'sess-o', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-o'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(listPending({ mycoHome, now: Date.now() }).map((p) => p.records)).toEqual([1]);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'outside_folders' });
    // Found outside: what was held stays held, for connecting it is the next step, and the session is told once.
    expect(listPending({ mycoHome, now: Date.now() }).map((p) => p.records)).toEqual([1]);
    const [first, second] = [await prompt(1), await prompt(2)];
    expect(first.stdout).toContain('outside the folders this machine captures');
    expect(first.stdout).toContain('held on this machine for 7 days');
    const now = Date.now();
    const doctor = captureHealthChecks(mycoHome, [], now, new Set())[0]!;
    const setup = renderSetupStatus(await observeSetupStatus(mycoHome, {})).join('\n');
    expect(doctor.status).toBe('warn');
    const deadline = listPending({ mycoHome, now })[0]!.discardAfter!;
    for (const words of [root, 'outside the folders', 'Needs you', new Date(deadline).toISOString()]) {
      expect(doctor.summary).toContain(words);
      expect(setup).toContain(words);
    }
    expect(setup).not.toContain('member drain');
    expect(second.stdout).not.toContain('not capturing');
    expect(spawned).toHaveLength(1);
  });

  it('asks nothing of the reader about a folder that no longer exists, and sends what it held once the folder is back', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const start = (sessionId: string) => runHook('session-start', { session_id: sessionId, hook_event_name: 'SessionStart', transcript_path: transcript(root, sessionId), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    await start('sess-gone');
    const doctor = () => captureHealthChecks(mycoHome, [], Date.now(), new Set())[0]!;
    const setup = async () => renderSetupStatus(await observeSetupStatus(mycoHome, {})).join('\n');
    expect([doctor().status, (await setup()).includes(root)]).toEqual(['warn', true]);

    fs.renameSync(root, `${root}-away`);
    expect([doctor().status, (await setup()).includes(root)]).toEqual(['info', false]);
    expect(doctor().summary).toContain(root);

    fs.renameSync(`${root}-away`, root);
    await start('sess-back');
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 60_000, { force: false });
    expect(rig.env.sqlite.query(`SELECT session_id AS id FROM sessions ORDER BY session_id`).all()).toEqual([{ id: 'sess-back' }, { id: 'sess-gone' }]);
    expect(doctor().status).toBe('ok');
  });
});

describe('many hooks in a repository still joining (G4d, with pending capture)', () => {
  it('runs one join pass at a time, joins once, and delivers every record held before and appended after the join', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const active = new Map<string, number>();
    let overlaps = 0;
    const runs: Array<Promise<unknown>> = [];
    /** A start that runs its bucket's helper here after a detached start's delay, auditing that no pass overlaps another of its bucket. */
    const startFor = (bucket: string, pass: HelperPass): DetachedSpawn => () => {
      runs.push(sleep(100 + Math.floor(Math.random() * 275)).then(() => runHelper({
        projectId: bucket, serverUrl: 'https://s', mycoHome, lingerMs: 40, pollMs: 5,
        pass: async (deadline, o) => {
          const now = (active.get(bucket) ?? 0) + 1;
          active.set(bucket, now);
          if (now > 1) overlaps += 1;
          try { return await pass(deadline, o); } finally { active.set(bucket, active.get(bucket)! - 1); }
        },
      })));
      return { started: true, pid: process.pid };
    };
    const joinStart = startFor(JOIN_BUCKET, joinPass(mycoHome, { fetch: rig.fetch, spawn }));
    const sent: string[] = [];
    let joins = 0;
    await Promise.all(Array.from({ length: 4 }, async (_, s) => {
      const sessionId = `sess-g4d-${s}`;
      for (let h = 0; h < 30; h++) {
        // What a hook does (`member/capture.ts`): a repository with a connection spools into its project and kicks the
        // project's helper; one without holds its capture and asks the join bucket.
        const entry = readRegistryEntry(root, mycoHome);
        if (entry !== null) {
          const spool = new MemberSpool({ projectId: entry.projectId, serverUrl: SERVER_URL }, { mycoHome });
          const event = promptEvent({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: 't' }, { promptId: mintId(), text: `${sessionId} ${h}` });
          sent.push(event.envelope.eventId);
          spool.captureAs({}).append(sessionId, event);
          kickHelper({ projectId: entry.projectId, serverUrl: 'https://s', mycoHome, spawn: startFor(entry.projectId, helperPass({ projectId: entry.projectId, serverUrl: SERVER_URL }, mycoHome, { fetch: rig.fetch })) });
        } else {
          const steps: Array<() => void> = [];
          const hold = autoJoinHold({ root, hookName: 'user-prompt-submit', agent: 'claude-code', sessionId, mycoHome, now: Date.now(), spawn: joinStart, later: (step) => steps.push(step) });
          if (hold === null || hold === 'left' || hold.spool === null) throw new Error('the repository held nothing');
          const event = promptEvent({ agent: 'claude-code', sessionId, stage: hold.spool.stagerFor(sessionId), version: 't' }, { promptId: mintId(), text: `${sessionId} ${h}` });
          sent.push(event.envelope.eventId);
          appendPending(hold.repo, sessionId, [event], undefined, { login: {}, mycoHome, now: Date.now() });
          // The join is asked for once the hook's capture is appended.
          for (const step of steps) step();
        }
        await sleep(Math.floor(Math.random() * 30));
      }
    }));
    for (let settled = 0; settled < runs.length;) {
      const batch = runs.slice(settled);
      await Promise.all(batch);
      settled += batch.length;
    }
    // Held capture the last moves left in the project's spool is its helper's: one more kick, as the next hook makes.
    const entry = readRegistryEntry(root, mycoHome)!;
    kickHelper({ projectId: entry.projectId, serverUrl: 'https://s', mycoHome, spawn: startFor(entry.projectId, helperPass({ projectId: entry.projectId, serverUrl: SERVER_URL }, mycoHome, { fetch: rig.fetch })) });
    for (let settled = 0; settled < runs.length;) {
      const batch = runs.slice(settled);
      await Promise.all(batch);
      settled += batch.length;
    }
    joins = (rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM projects WHERE name = 'widget'`).get() as { n: number }).n;
    expect({ overlaps, joins, requested: requested(), pending: listPending({ mycoHome, now: Date.now() }) }).toEqual({ overlaps: 0, joins: 1, requested: [], pending: [] });
    const delivered = (rig.env.sqlite.query(`SELECT event_id FROM events WHERE kind = 'prompt'`).all() as Array<{ event_id: string }>).map((r) => r.event_id);
    expect(delivered.sort()).toEqual([...sent].sort());
  });
});

describe('myco member auto-join', () => {
  it('joins the project its remote names, or one created for it, moves the held capture there and delivers it', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    await runHook('session-start', { session_id: 'sess-j', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-j'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    const [result] = await join(['--root', root]);
    expect(result).toMatchObject({ result: 'joined', moved: 1 });
    const projectId = (result as { projectId: string }).projectId;
    expect(readRegistryEntry(root, mycoHome)).toMatchObject({ projectId, serverUrl: SERVER_URL, token: rig.token });
    expect(rig.env.sqlite.query(`SELECT name FROM projects WHERE project_id = ?`).get(projectId)).toEqual({ name: 'widget' });
    expect(rig.env.sqlite.query(`SELECT project_id, kind FROM events WHERE session_id = 'sess-j'`).all()).toEqual([{ project_id: projectId, kind: 'session.start' }, { project_id: projectId, kind: 'transcript.segment' }]);
    expect(fs.existsSync(pendingDir(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL))).toBe(false);
    expect(readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)).toMatchObject({ outcome: 'joined', projectId });

    // A second clone of the same repository joins the same project.
    const clone = repository(path.join(base, 'Repos', 'forks'), 'widget', 'git@github.com:acme/widget.git');
    expect((await join(['--root', clone]))[0]).toMatchObject({ result: 'joined', projectId });
  });

  it('links a session that a tool starts in a fresh clone with its work, once the machine has joined a folder since the plugin was added', async () => {
    const work = '7f9c2ba4-e88f-4d2c-9a51-3f0f4b7c6d10/T-';
    const begin = async (task: number) => {
      const root = repository(path.join(base, 'Repos', `T-${task}`), 'work', 'https://github.com/acme/widget.git');
      await runHook('session-start', { session_id: `sess-t${task}`, hook_event_name: 'SessionStart', transcript_path: transcript(root, `sess-t${task}`), cwd: root },
        { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn, env: { ...process.env, BAGGAGE: `tenant=secret,hypha.task=${encodeURIComponent(work + task)}` } });
      expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined' });
    };
    await begin(1);
    await addPlugins(rig.env.db, HYPHA);
    await begin(2);
    await begin(3);
    const uid = `${work}3`, now = Date.now();
    for (const event of [
      { eventId: uuid(1), sessionId: 'lead', kind: 'session.start', createdAt: now, payload: { agent: 'claude-code', startedAt: now } },
      { eventId: uuid(2), sessionId: 'lead', kind: 'tool.use', createdAt: now, payload: { toolCallId: uuid(3), toolName: 'mcp__hypha__create_task', input: {}, output: JSON.stringify({ task: { uid } }), success: true } },
    ]) expect(await (await rig.fetch(memberPost(rig.token, envelope(event)))).json()).toMatchObject({ persisted: true });
    await publishFixture(rig.env, now);
    const family = await (await worker.fetch(await asOwner(rig.env.db, `/api/projects/${TEST_PROJECT_ID}/sessions/lead/family`), { ...rig.env.env, ...OWNER_ENV })).json() as SessionFamily;
    expect(family.workedWith?.rows.map(({ session }) => session.sessionId)).toEqual(['sess-t3']);
  });

  it('does not create a project for a member while the Deployment keeps creation with admins, and says so', async () => {
    rig.env.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('capture.auto_create_projects', 'false', 1, 'mem_admin')`);
    rig.env.sqlite.run(`UPDATE members SET role = 'member' WHERE id = ?`, [`mem_${TEST_MACHINE_ID}`]);
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'missed', reason: 'auto_create_off' });
    expect(rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM projects WHERE name = 'widget'`).get()).toEqual({ n: 0 });
    const told = await runHook('user-prompt-submit', { session_id: 'sess-x', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(told.stdout).toContain('creates projects only on its dashboard');
  });

  it('keeps what it holds of a repository whose project its person is not in, says whom to ask, and joins once they are added', async () => {
    rig.env.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/widget','proj_1',1)");
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    rig.env.sqlite.run(`UPDATE members SET role='member' WHERE id='mem_${TEST_MACHINE_ID}'`);
    await runHook('session-start', { session_id: 'sess-k', hook_event_name: 'SessionStart', cwd: root, transcript_path: transcript(root, 'sess-k') }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    const held = listPending({ mycoHome, now: Date.now() }).map((p) => p.records);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'missed', reason: 'repository_held' });
    const told = await runHook('user-prompt-submit', { session_id: 'sess-k', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(told.stdout).toContain(REPOSITORY_HELD);
    expect(captureHealthChecks(mycoHome, [], Date.now(), new Set())[0]!.summary).toContain(REPOSITORY_HELD);
    expect(renderSetupStatus(await observeSetupStatus(mycoHome, {})).join('\n')).toContain(REPOSITORY_HELD);
    expect(readAutoJoinState(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL)!.nextAttemptAt).toBeGreaterThan(Date.now());
    expect([held[0]! > 0, listPending({ mycoHome, now: Date.now() })[0]!.records >= held[0]!, uncaptured()]).toEqual([true, true, []]);
    await enterProjects(rig.env.db, `mem_${TEST_MACHINE_ID}`, 'proj_1');
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined', projectId: 'proj_1' });
  });
});

describe('a clone outside the folders the machine captures', () => {
  const REMOTE = 'https://github.com/acme/widget.git';
  const clone = (name = 'work') => repository(path.join(base, 'tasks', name), 'work', REMOTE);
  const start = (root: string, session: string) => runHook('session-start', { session_id: session, hook_event_name: 'SessionStart', transcript_path: transcript(root, session), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
  const pass = (at = Date.now()) => joinPass(mycoHome, { fetch: rig.fetch, spawn, now: () => at })(at + 60_000, { force: false });
  const later = () => Date.now() + 7 * 60 * 60_000;
  const sessions = () => rig.env.sqlite.query('SELECT session_id AS id, project_id AS project FROM sessions ORDER BY session_id').all();
  const held = () => listPending({ mycoHome, now: Date.now() }).map((p) => p.sessions);
  const holds = () => rig.env.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/widget','proj_1',1)");
  const setting = (leaf: string, value: unknown) => {
    rig.env.sqlite.run('INSERT OR REPLACE INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, ?, ?, 1, ?)', [TEST_MACHINE_ID, leaf, JSON.stringify(value), `mem_${TEST_MACHINE_ID}`]);
  };

  it.each(['there', 'gone', 'emptied of it'])('sends its session to the Project that holds its remote, with its folder %s by the time it is asked', async (folder) => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    if (folder !== 'there') fs.rmSync(folder === 'gone' ? root : path.join(root, '.git'), { recursive: true });
    await pass();
    expect([sessions(), held(), uncaptured()]).toEqual([[{ id: 'sess-a', project: 'proj_1' }], [], []]);
    expect(readRegistryEntry(root, mycoHome)?.projectId).toBe(folder === 'there' ? 'proj_1' : undefined);
  });

  it.each(['there', 'gone'])('creates no Project where none holds its remote, and keeps what it holds, with its folder %s', async (folder) => {
    const root = clone();
    await start(root, 'sess-a');
    if (folder === 'gone') fs.rmSync(root, { recursive: true });
    await pass();
    expect([sessions(), held(), rig.env.sqlite.query("SELECT COUNT(*) AS n FROM project_remotes WHERE remote='github.com/acme/widget'").get()]).toEqual([[], [1], { n: 0 }]);
  });

  it.each(['there', 'gone'])('sends nothing to a Project its person is not in until they are added, with its folder %s', async (folder) => {
    holds();
    rig.env.sqlite.run(`UPDATE members SET role='member' WHERE id='mem_${TEST_MACHINE_ID}'`);
    const root = clone();
    await start(root, 'sess-a');
    if (folder === 'gone') fs.rmSync(root, { recursive: true });
    await pass();
    expect([sessions(), held()]).toEqual([[], [1]]);
    await enterProjects(rig.env.db, `mem_${TEST_MACHINE_ID}`, 'proj_1');
    if (folder === 'there') await join(['--root', root]); else await pass(later());
    expect([sessions(), held()]).toEqual([[{ id: 'sess-a', project: 'proj_1' }], []]);
  });

  it.each([['there', 'dismissed'], ['gone', 'dismissed'], ['there', 'never asked about'], ['gone', 'never asked about'], ['gone', 'left'], ['gone', 'connected to another Project']])('sends nothing with its folder %s and %s', async (folder, choice) => {
    holds();
    const root = clone();
    const key = rootKeyFor(root, mycoHome);
    await start(root, 'sess-a');
    if (choice === 'dismissed') setting('capture.dismissed_roots', { [key]: 'work' });
    else if (choice === 'never asked about') setting('capture.quiet_roots', [path.join(base, 'tasks')]);
    else if (choice === 'left') markLeft(key, mycoHome, Date.now());
    else {
      rig.env.sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_other','other',1)");
      setting('capture.connect_roots', { [key]: 'proj_other' });
    }
    if (folder === 'gone') fs.rmSync(root, { recursive: true });
    await pass();
    expect([sessions(), held()]).toEqual([[], [1]]);
  });

  it('asks once for many folders of one repository, and again after a Deployment that could not answer', async () => {
    holds();
    const roots = ['one', 'two', 'three'].map(clone);
    for (const [n, root] of roots.entries()) await start(root, `sess-${n}`);
    for (const root of roots) fs.rmSync(root, { recursive: true });
    const looked: string[] = [];
    let down = true;
    const fetch: typeof rig.fetch = async (input, init) => {
      if (!String(input).endsWith('/members/projects/by-remote')) return rig.fetch(input, init);
      looked.push(String(input));
      return down ? new Response('unavailable', { status: 503 }) : rig.fetch(input, init);
    };
    const now = Date.now(), after = now + 60 * 60_000;
    await joinPass(mycoHome, { fetch, spawn, now: () => now })(now + 60_000, { force: false });
    expect([looked.length, sessions(), held()]).toEqual([1, [], [1, 1, 1]]);
    down = false;
    await joinPass(mycoHome, { fetch, spawn, now: () => after })(after + 60_000, { force: false });
    expect([looked.length, sessions()]).toEqual([2, [0, 1, 2].map((n) => ({ id: `sess-${n}`, project: 'proj_1' }))]);
  });

  it.each(['there', 'gone'])('sends of a folder that held one repository after another only what is of the one its Project holds, with that one %s', async (folder) => {
    holds();
    const root = repository(path.join(base, 'tasks', 'work'), 'work', 'https://github.com/acme/secret.git');
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    clone();
    await start(root, 'sess-b');
    if (folder === 'gone') fs.rmSync(root, { recursive: true });
    await pass();
    expect([sessions(), held(), uncaptured()]).toEqual([[{ id: 'sess-b', project: 'proj_1' }], [1], [{ root_key: expect.any(String), label: 'secret', reason: 'folder_gone', misses: 1 }]]);
    rig.env.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/secret','proj_1',1)");
    await pass(later());
    expect([sessions(), held(), uncaptured()]).toEqual([['sess-a', 'sess-b'].map((id) => ({ id, project: 'proj_1' })), [], []]);
  });

  it('asks its person once about a repository whose folders are gone and no Project holds, and sends every session once one does', async () => {
    const roots = ['one', 'two', 'three'].map(clone), spy = recordingFetch(rig.fetch), at = Date.now();
    for (const [n, root] of roots.entries()) await start(root, `sess-${n}`);
    for (const root of roots) fs.rmSync(root, { recursive: true });
    const look = (now: number) => joinPass(mycoHome, { fetch: spy.fetch, spawn, now: () => now })(now + 60_000, { force: false });
    await look(at);
    await look(at + 2 * 60 * 60_000);
    expect(uncaptured()).toEqual([{ root_key: expect.any(String), label: 'widget', reason: 'folder_gone', misses: 3 }]);
    expect(spy.requests.filter((request) => request.path === '/members/uncaptured')).toHaveLength(1);
    holds();
    await look(at + 4 * 60 * 60_000);
    expect([sessions(), held(), uncaptured()]).toEqual([[0, 1, 2].map((n) => ({ id: `sess-${n}`, project: 'proj_1' })), [], []]);
  });

  it('asks about each address the Deployment tells apart of a repository with no folder left, so that an answer to one sends its own', async () => {
    const roots = ['gitlab.com', 'altssh.gitlab.com'].map((host, n) => repository(path.join(base, 'tasks', String(n)), 'work', `https://${host}/acme/widget.git`));
    for (const [n, root] of roots.entries()) await start(root, `sess-${n}`);
    for (const root of roots) fs.rmSync(root, { recursive: true });
    await pass();
    expect(uncaptured().map((row) => row.reason)).toEqual(['folder_gone', 'folder_gone']);
  });

  it('sends at once a session with no folder left that holds only its transcript', async () => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    const journals = (fs.readdirSync(mycoHome, { recursive: true }) as string[]).filter((file) => path.basename(file) === 'sess-a.jsonl');
    expect(journals).toHaveLength(1);
    fs.rmSync(path.join(mycoHome, journals[0]!));
    fs.rmSync(root, { recursive: true });
    await pass();
    expect(rig.env.sqlite.query(`SELECT project_id, kind FROM events WHERE session_id = 'sess-a'`).all()).toEqual([{ project_id: 'proj_1', kind: 'transcript.segment' }]);
  });

  it('asks nothing more about a repository with no folder left once its person dismissed it, and sends nothing of it', async () => {
    const root = clone();
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    await pass();
    const doctor = () => captureHealthChecks(mycoHome, [], Date.now(), new Set())[0]!.summary!.includes(root);
    expect(doctor()).toBe(true);
    setting('capture.dismissed_roots', { [uncaptured()[0]!.root_key]: 'widget' });
    rig.env.sqlite.run('DELETE FROM uncaptured_roots');
    await pass(Date.now() + 25 * 60 * 60_000);
    expect([held(), uncaptured(), doctor()]).toEqual([[1], [], false]);
    holds();
    await pass(Date.now() + 50 * 60 * 60_000);
    expect([sessions(), held()]).toEqual([[], [1]]);
  });

  it.each(['is there already', 'works there already', 'comes later'])('never takes what was chosen for a folder for the next repository there, which %s', async (next) => {
    const root = clone();
    await start(root, 'sess-a');
    await pass(Date.now() - 7 * 60 * 60_000);
    expect([sessions(), uncaptured()]).toMatchObject([[], [{ label: 'work', reason: 'outside_folders' }]]);
    setting('capture.connect_roots', { [rootKeyFor(root, mycoHome)]: 'proj_1' });
    holds();
    const other = () => repository(path.join(base, 'tasks', 'work'), 'work', 'https://github.com/acme/other.git');
    fs.rmSync(root, { recursive: true });
    if (next !== 'comes later') other();
    if (next === 'works there already') await start(root, 'sess-b');
    await pass();
    if (next === 'works there already') expect(uncaptured()).toMatchObject([{ label: 'work', reason: 'outside_folders' }]);
    if (next === 'comes later') other();
    if (next !== 'works there already') await start(root, 'sess-b');
    await pass(later());
    expect(sessions()).toEqual([{ id: 'sess-a', project: 'proj_1' }]);
    expect([readRegistryEntry(root, mycoHome), held(), uncaptured()]).toMatchObject([null, [1], [{ label: 'work', reason: 'outside_folders' }]]);
  });

  it.each(['held', 'over'])('never joins a repository that was left, moved to a folder another one was chosen a Project for, with what that one held %s', async (kept) => {
    const root = clone(), left = repository(path.join(base, 'tasks', 'other'), 'other', 'https://github.com/acme/other.git');
    await start(root, 'sess-a');
    await pass(Date.now() - 7 * 60 * 60_000);
    setting('capture.connect_roots', { [rootKeyFor(root, mycoHome)]: 'proj_1' });
    holds();
    markLeft(rootKeyFor(left, mycoHome), mycoHome, Date.now(), { repository: { root: left, serverUrl: SERVER_URL } });
    if (kept === 'over') fs.rmSync(pendingDir(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL), { recursive: true });
    fs.rmSync(root, { recursive: true });
    fs.renameSync(left, root);
    if (kept === 'held') await pass();
    await start(root, 'sess-b');
    await pass();
    await start(root, 'sess-c');
    await pass(later());
    expect([sessions(), readRegistryEntry(root, mycoHome), held()]).toEqual([kept === 'held' ? [{ id: 'sess-a', project: 'proj_1' }] : [], null, []]);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'left' });
  });

  it('leaves what one person holds of a repository with no folder left for them while another is signed in', async () => {
    const other = await rig.otherMachine(), at = Date.now();
    const signIn = (token: string, tokenId: string, memberId: string) =>
      writeDeploymentMembership({ serverUrl: SERVER_URL, token, tokenId, memberId, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome });
    const root = clone();
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    await pass(at);
    const asked = uncaptured();
    holds();
    signIn(other.token, other.tokenId, 'mem_machine_2');
    await pass(at + 2 * 60 * 60_000);
    expect(asked).toMatchObject([{ label: 'widget', reason: 'folder_gone' }]);
    expect([sessions(), uncaptured()]).toEqual([[], asked]);
    signIn(rig.token, rig.tokenId, `mem_${TEST_MACHINE_ID}`);
    await pass(at + 4 * 60 * 60_000);
    expect([sessions(), held()]).toEqual([[{ id: 'sess-a', project: 'proj_1' }], []]);
  });

  it('tells nobody of a repository one person holds where another signs in while it is being reported', async () => {
    const other = await rig.otherMachine(), root = clone();
    rig.env.sqlite.run("INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('machine_2', 'mem_machine_2', 1)");
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    const signIn = (token: string, tokenId: string, memberId: string) =>
      writeDeploymentMembership({ serverUrl: SERVER_URL, token, tokenId, memberId, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome });
    let refused = 0;
    const fetch: typeof rig.fetch = async (input, init) => {
      if (!String(input).endsWith('/members/uncaptured') || refused > 0) return rig.fetch(input, init);
      refused += 1;
      signIn(other.token, other.tokenId, 'mem_machine_2');
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    };
    await joinPass(mycoHome, { fetch, spawn })(Date.now() + 60_000, { force: false });
    signIn(rig.token, rig.tokenId, `mem_${TEST_MACHINE_ID}`);
    expect([refused, uncaptured(), held()]).toEqual([1, [], [1]]);
  });

  it.each(['waits for its Project', 'was connected, and the Deployment could not be told'])('withdraws what one person was asked about a folder once they are back, where another repository took it while it %s', async (standing) => {
    const other = await rig.otherMachine(), at = Date.now(), hour = 60 * 60_000, beside = repository(path.join(base, 'Elsewhere'), 'widget', 'https://github.com/acme/widget.git');
    rig.env.sqlite.run("INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('machine_2', 'mem_machine_2', 1)");
    const root = repository(path.join(base, 'tasks', 'work'), 'work', standing === 'waits for its Project' ? 'https://github.com/acme/widget.git' : beside);
    const signIn = (token: string, tokenId: string, memberId: string) =>
      writeDeploymentMembership({ serverUrl: SERVER_URL, token, tokenId, memberId, machineId: TEST_MACHINE_ID, joinedAt: at, updatedAt: at }, { mycoHome });
    await start(root, 'sess-a');
    await pass(at);
    const key = rootKeyFor(root, mycoHome), asked = () => uncaptured().filter((row) => row.root_key === key).length;
    expect(asked()).toBe(1);
    if (standing !== 'waits for its Project') {
      // The clone it was made from is connected, so it follows that one and the Deployment is told afterwards.
      writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token, tokenId: rig.tokenId, root: beside, machineId: TEST_MACHINE_ID, joinedAt: at, updatedAt: at }, { mycoHome });
      await start(root, 'sess-more');
      const fetch: typeof rig.fetch = async (input, init) => String(input).includes('/members/uncaptured') ? new Response('unavailable', { status: 503 }) : rig.fetch(input, init);
      await joinPass(mycoHome, { fetch, spawn, now: () => at + 7 * hour })(at + 7 * hour + 60_000, { force: false });
      expect([readRegistryEntry(root, mycoHome)?.projectId, asked()]).toEqual(['proj_1', 1]);
    }
    signIn(other.token, other.tokenId, 'mem_machine_2');
    fs.rmSync(root, { recursive: true });
    repository(path.join(base, 'tasks', 'work'), 'work', 'https://github.com/acme/other.git');
    await start(root, 'sess-b');
    await pass(at + 8 * hour);
    const between = asked();
    signIn(rig.token, rig.tokenId, `mem_${TEST_MACHINE_ID}`);
    await pass(at + 9 * hour);
    expect([between, asked()]).toEqual([1, 0]);
  });

  it('keeps what one person holds past the time it was answered for, with its folder gone while another is signed in', async () => {
    const other = await rig.otherMachine(), at = Date.now(), hour = 60 * 60_000;
    const signIn = (token: string, tokenId: string, memberId: string) =>
      writeDeploymentMembership({ serverUrl: SERVER_URL, token, tokenId, memberId, machineId: TEST_MACHINE_ID, joinedAt: at, updatedAt: at }, { mycoHome });
    const root = clone();
    await start(root, 'sess-a');
    await pass(at);
    await pass(at + 167 * hour);
    fs.rmSync(root, { recursive: true });
    signIn(other.token, other.tokenId, 'mem_machine_2');
    await pass(at + 167.5 * hour);
    holds();
    signIn(rig.token, rig.tokenId, `mem_${TEST_MACHINE_ID}`);
    await pass(at + 190 * hour);
    expect([sessions(), held()]).toEqual([[{ id: 'sess-a', project: 'proj_1' }], []]);
  });

  it('asks about every other repository where what was chosen for one cannot be read', async () => {
    const roots = [clone(), repository(path.join(base, 'tasks', 'two'), 'work', 'https://github.com/acme/other.git')];
    for (const [n, root] of roots.entries()) await start(root, `sess-${n}`);
    markLeft(rootKeyFor(roots[0]!, mycoHome), mycoHome, Date.now());
    fs.writeFileSync(path.join(mycoHome, 'member', 'auto-join', 'left', `${rootKeyFor(roots[0]!, mycoHome)}.json`), '{');
    for (const root of roots) fs.rmSync(root, { recursive: true });
    await pass();
    expect([held(), uncaptured()]).toMatchObject([[1, 1], [{ label: 'other', reason: 'folder_gone' }]]);
  });

  it.each([
    ['takes no such report', { persisted: false, code: 'invalid_field', reason: 'reason must be outside_folders or no_remote' }],
    ['was told never to ask about it', { persisted: false }],
  ])('keeps the sessions, and asks again the next day, on a Deployment that %s', async (_case, answer) => {
    const root = clone(), at = Date.now();
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    let asked = 0;
    const fetch: typeof rig.fetch = async (input, init) => {
      if (!String(input).endsWith('/members/uncaptured')) return rig.fetch(input, init);
      asked += 1;
      return Response.json(answer);
    };
    const counts: number[] = [];
    for (const hours of [0, 2, 25]) {
      await joinPass(mycoHome, { fetch, spawn, now: () => at + hours * 60 * 60_000 })(at + hours * 60 * 60_000 + 60_000, { force: false });
      counts.push(asked);
    }
    expect([counts, held()]).toEqual([[1, 1, 2], [1]]);
  });

  it('asks about a repository by its remote once its folder is there without it', async () => {
    const root = clone();
    await start(root, 'sess-a');
    await pass();
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    await pass(later());
    expect(uncaptured()).toMatchObject([{ label: 'widget', reason: 'folder_gone' }]);
  });

  it('sends nothing of one person’s where another signs in while the repository before it is looked at', async () => {
    const other = await rig.otherMachine();
    for (const [n, name] of ['one', 'two'].entries()) {
      const root = repository(path.join(base, 'tasks', name), 'work', `https://github.com/acme/${name}.git`);
      await start(root, `sess-${n}`);
      fs.rmSync(root, { recursive: true });
      rig.env.sqlite.run('INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES(?,?,1)', [`github.com/acme/${name}`, 'proj_1']);
    }
    const signIn = (token: string, tokenId: string, memberId: string) =>
      writeDeploymentMembership({ serverUrl: SERVER_URL, token, tokenId, memberId, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome });
    let looked = 0;
    const fetch: typeof rig.fetch = async (input, init) => {
      if (String(input).endsWith('/members/projects/by-remote') && ++looked === 1) {
        signIn(other.token, other.tokenId, 'mem_machine_2');
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      return rig.fetch(input, init);
    };
    await joinPass(mycoHome, { fetch, spawn })(Date.now() + 60_000, { force: false });
    signIn(rig.token, rig.tokenId, `mem_${TEST_MACHINE_ID}`);
    expect([looked > 0, sessions(), held()]).toEqual([true, [], [1, 1]]);
    await pass(later());
    expect([sessions(), held()]).toEqual([[0, 1].map((n) => ({ id: `sess-${n}`, project: 'proj_1' })), []]);
  });

  it('withdraws what was asked about a folder once another repository is in it', async () => {
    const root = clone();
    await start(root, 'sess-a');
    await pass();
    expect(uncaptured()).toMatchObject([{ label: 'work', reason: 'outside_folders' }]);
    fs.rmSync(root, { recursive: true });
    repository(path.join(base, 'tasks', 'work'), 'work', 'https://github.com/acme/other.git');
    await start(root, 'sess-b');
    await pass(later());
    expect(uncaptured()).toMatchObject([{ label: 'widget', reason: 'folder_gone', misses: 1 }, { label: 'work', reason: 'outside_folders' }]);
  });

  it('sends the sessions of one clone after another of the same repository in one folder, however its address is written', async () => {
    holds();
    const root = repository(path.join(base, 'tasks', 'work'), 'work', 'git@github.com:Acme/Widget.git');
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    clone();
    await start(root, 'sess-b');
    fs.rmSync(root, { recursive: true });
    await pass();
    expect([sessions(), held()]).toEqual([['sess-a', 'sess-b'].map((id) => ({ id, project: 'proj_1' })), []]);
  });

  it.each(['a pass', 'no pass'])('still sends what was held for a folder that was answered before it went, past the time an answer keeps it, with %s between', async (between) => {
    const root = clone();
    await start(root, 'sess-a');
    await pass();
    fs.rmSync(root, { recursive: true });
    if (between === 'a pass') await pass();
    holds();
    await pass(Date.now() + PENDING_TTL_MS + 60_000);
    expect([sessions(), held()]).toEqual([[{ id: 'sess-a', project: 'proj_1' }], []]);
  });

  it('sends what a hook appends after its folder went and the rest was sent', async () => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    const hold = autoJoinHold({ root, hookName: 'stop', agent: 'claude-code', sessionId: 'sess-a', mycoHome, now: Date.now(), later: () => {}, spawn });
    if (hold === null || hold === 'left' || hold.spool === null) throw new Error('the repository held nothing');
    const event = sessionStartEvent({ agent: 'claude-code', sessionId: 'sess-late', stage: hold.spool.stagerFor('sess-late') }, { startedAt: Date.now(), originPath: root });
    fs.rmSync(root, { recursive: true });
    await pass();
    appendPending(hold.repo, 'sess-late', [event], undefined, { login: { memberId: `mem_${TEST_MACHINE_ID}` }, mycoHome, now: Date.now() });
    await pass();
    expect([sessions(), held()]).toEqual([['sess-a', 'sess-late'].map((id) => ({ id, project: 'proj_1' })), []]);
  });

  it.each(['dismissed', 'connected to another Project'])('does not join by its remote a clone that is %s while its Project is asked for', async (choice) => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    const key = rootKeyFor(root, mycoHome);
    const leaves = { 'capture.auto_join_roots': [path.join(base, 'Repos')], 'capture.connect_roots': choice === 'dismissed' ? {} : { [key]: 'proj_other' }, 'capture.dismissed_roots': choice === 'dismissed' ? { [key]: 'work' } : {} };
    const fetch: typeof rig.fetch = async (input, init) => {
      if (String(input).endsWith('/members/projects/by-remote')) cacheMachineSettings(SERVER_URL, { leaves }, mycoHome);
      return rig.fetch(input, init);
    };
    await joinPass(mycoHome, { fetch, spawn })(Date.now() + 60_000, { force: false });
    expect([readRegistryEntry(root, mycoHome), sessions(), held()]).toEqual([null, [], [1]]);
  });

  it.each(['left', 'connected to another Project'])('sends nothing by its remote of a repository that is %s in the folder it was moved to', async (choice) => {
    holds();
    const root = clone(), away = `${root}-away`;
    await start(root, 'sess-a');
    fs.renameSync(root, away);
    if (choice === 'left') await runMemberCli(['leave', '--root', away], { mycoHome, cwd: base, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    else {
      rig.env.sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_other','other',1)");
      writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_other', serverUrl: SERVER_URL, token: rig.token, tokenId: rig.tokenId, memberId: `mem_${TEST_MACHINE_ID}`, root: away, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
    }
    await pass();
    expect([sessions(), held()]).toEqual([[], [1]]);
  });

  it('waits before it asks again for a clone whose folder is gone, where the server cannot say', async () => {
    holds();
    const root = clone(), at = Date.now();
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    const fetch: typeof rig.fetch = async (input, init) => String(input).endsWith('/members/projects/by-remote') ? new Response('unavailable', { status: 503 }) : rig.fetch(input, init);
    const { nextLook } = await joinPass(mycoHome, { fetch, spawn, now: () => at })(at + 60_000, { force: false }) as HelperPassResult;
    expect(nextLook!()).toBeGreaterThan(at);
    await pass(at + 60 * 60_000);
    expect(sessions()).toEqual([{ id: 'sess-a', project: 'proj_1' }]);
  });

  it('leaves to its person what an earlier release held, which does not say where it came from', async () => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    const file = path.join(pendingDir(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL), 'pending.json');
    const { from: _from, ...earlier } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify(earlier), { mode: 0o600 });
    await pass();
    expect([sessions(), held(), uncaptured().map((row) => row.reason)]).toEqual([[], [1], ['outside_folders']]);
  });

  it('joins a folder that comes back while its Project is asked for', async () => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    const fetch: typeof rig.fetch = async (input, init) => {
      if (String(input).endsWith('/members/projects/by-remote') && !fs.existsSync(root)) clone();
      return rig.fetch(input, init);
    };
    await joinPass(mycoHome, { fetch, spawn })(Date.now() + 60_000, { force: false });
    expect([sessions(), held()]).toEqual([[], [1]]);
    await pass(Date.now() + 60_000);
    expect([sessions(), held(), readRegistryEntry(root, mycoHome)?.projectId]).toEqual([[{ id: 'sess-a', project: 'proj_1' }], [], 'proj_1']);
  });

  it('finds the Project of a host that tells names apart by case', async () => {
    rig.env.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('gitlab.com/Acme/Widget','proj_1',1)");
    const root = repository(path.join(base, 'tasks'), 'work', 'https://gitlab.com/Acme/Widget.git');
    await start(root, 'sess-a');
    fs.rmSync(root, { recursive: true });
    await pass();
    expect([sessions(), held()]).toEqual([[{ id: 'sess-a', project: 'proj_1' }], []]);
  });

  it('reports a clone for "Needs you" on a Deployment that cannot say which Project holds a remote', async () => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    const fetch: typeof rig.fetch = async (input, init) => {
      if (!String(input).endsWith('/members/projects/by-remote')) return rig.fetch(input, init);
      return rig.fetch(String(input).replace('by-remote', 'no-such-route'), init);
    };
    await joinPass(mycoHome, { fetch, spawn })(Date.now() + 60_000, { force: false });
    expect([sessions(), held(), uncaptured().map((row) => row.reason)]).toEqual([[], [1], ['outside_folders']]);
  });

  it('goes by the remote its repository had last', async () => {
    holds();
    const root = clone();
    await start(root, 'sess-a');
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/acme/other.git'], { cwd: root });
    await start(root, 'sess-b');
    fs.rmSync(root, { recursive: true });
    await pass();
    expect([sessions(), held()]).toEqual([[], [2]]);
  });
});

describe('held capture reaches the project however the repository is connected', () => {
  const tx = (sessionId: string, lines: unknown[]): string => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-auto-join-tx-')), `${sessionId}.jsonl`);
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return file;
  };
  const kindsOf = (sessionId: string) => (rig.env.sqlite.query(`SELECT kind FROM events WHERE session_id = ? AND producer_adapter <> 'transcript-parse' ORDER BY received_at, rowid`).all(sessionId) as Array<{ kind: string }>).map((r) => r.kind);

  it('a whole claude-code session held before the join ships its transcript once it joins, and the parse reads its turn', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    cacheDeploymentFeatures(SERVER_URL, [GIT_AT_TURN_END_FEATURE], mycoHome);
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'held', '--allow-empty'], { cwd: root });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(root, 'pending.txt'), 'pending');
    const file = tx('sess-t', [
      { type: 'user', cwd: root, promptId: 'p1', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'held prompt' } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'held reply' }], stop_reason: 'end_turn' } },
    ]);
    const raw = (hook: string) => ({ session_id: 'sess-t', hook_event_name: hook, transcript_path: file, cwd: root, prompt: 'held prompt', last_assistant_message: 'held reply' });
    for (const [hook, name] of [['session-start', 'SessionStart'], ['user-prompt-submit', 'UserPromptSubmit'], ['stop', 'Stop'], ['session-end', 'SessionEnd']] as const) {
      await runHook(hook, raw(name), { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    }
    expect(kindsOf('sess-t')).toEqual([]);
    execFileSync('git', ['add', 'pending.txt'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'after'], { cwd: root });
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined' });
    expect(kindsOf('sess-t')).toEqual(expect.arrayContaining(['session.start', 'session.end', 'transcript.segment']));
    expect(rig.env.sqlite.query("SELECT capture_point, head_sha, is_dirty FROM knowledge_git_provenance WHERE session_id='sess-t' AND capture_point IN ('turn_end','session_end') ORDER BY capture_point").all())
      .toEqual([{ capture_point: 'session_end', head_sha: head, is_dirty: 1 }, { capture_point: 'turn_end', head_sha: head, is_dirty: 1 }]);
    await publishFixtureDocuments(rig.env.serverEnv, Date.now());
    expect(rig.env.sqlite.query(`SELECT preview AS text FROM session_prompts WHERE session_id = 'sess-t'`).all()).toEqual([{ text: 'held prompt' }]);
  });

  it('records nothing for the end of a session that never ran, and connects nothing for it', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const unwritten = path.join(path.dirname(tx('sess-other', [])), 'sess-none.jsonl');
    const end = () => runHook('session-end', { session_id: 'sess-none', hook_event_name: 'SessionEnd', transcript_path: unwritten, cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    await end();
    expect({ spawned, requested: requested(), held: listPending({ mycoHome, now: Date.now() }).map((p) => p.records) }).toEqual({ spawned: [], requested: [], held: [0] });
    const left = (fs.readdirSync(mycoHome, { recursive: true }) as string[]).filter((file) => file.includes('sess-none'));
    expect({ left, counted: unreportedSessions(rootKeyFor(root, mycoHome), mycoHome, SERVER_URL, { memberId: `mem_${TEST_MACHINE_ID}` }) }).toEqual({ left: [], counted: 0 });
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined' });
    await end();
    expect(rig.rows('sessions')).toBe(0);
  });

  it.each(['a drain', 'the next hook there'])('a join that stopped after writing the connection leaves nothing stranded: %s moves and delivers it', async (by) => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const hook = (name: Parameters<typeof runHook>[0], event: string, file: string, more = {}) => runHook(name, { session_id: 'sess-c', hook_event_name: event, transcript_path: transcript(root, file), cwd: root, ...more }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    await hook('session-start', 'SessionStart', 'sess-c');
    // The connection is written, and the process dies before it moves what was held.
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER_URL, token: rig.token, root, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
    if (by === 'a drain') await runMemberCli(['drain', '--all'], { mycoHome, fetch: rig.fetch, spawn, stdout: () => {}, stderr: () => {} });
    else for (const [name, event, file, more] of [['user-prompt-submit', 'UserPromptSubmit', 'sess-c2', { prompt: 'hi' }], ['stop', 'Stop', 'sess-c3', { last_assistant_message: 'x' }]] as const) await hook(name, event, file, more);
    expect(listPending({ mycoHome, now: Date.now() })).toEqual([]);
    expect(kindsOf('sess-c')).toEqual(expect.arrayContaining(by === 'a drain' ? ['session.start', 'transcript.segment'] : ['session.start']));
  });
});

describe('what a machine sends about a repository', () => {
  it('carries a key, a folder name, a remote with no credentials, a reason, its hold and a session count, and nothing naming a path', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://deploy:ghp_secret@github.com:8443/acme/widget.git');
    const outside = repository(path.join(base, 'elsewhere'), 'gadget', 'git@github.com:acme/gadget.git');
    const spy = recordingFetch(rig.fetch);
    for (const r of [root, outside]) await runAutoJoin(['--root', r], { mycoHome, fetch: spy.fetch, stdout: () => {}, stderr: () => {} });
    const sent = spy.requests.filter((r) => r.path.startsWith('/members/projects/resolve') || r.path.startsWith('/members/uncaptured')).map((r) => JSON.parse(r.body!) as Record<string, unknown>);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent.map((body) => body.folders)).toEqual([[], [{ key: rootKeyFor(path.join(base, 'elsewhere'), mycoHome), name: 'elsewhere' }]]);
    for (const body of sent) {
      expect(Object.keys(body).every((k) => ['rootKey', 'label', 'remote', 'reason', 'state', 'held', 'sessions', 'folders', 'asked'].includes(k))).toBe(true);
      const { rootKey, ...metadata } = body;
      expect(rootKey).toMatch(/^[0-9a-f]{32}$/);
      if (typeof body.remote === 'string') {
        expect(['https://github.com/acme/widget', 'https://github.com/acme/gadget']).toContain(body.remote);
      }
      const text = JSON.stringify(metadata);
      for (const forbidden of [base, os.homedir(), 'ghp_secret', 'deploy:', '8443']) expect(text).not.toContain(forbidden);
    }
    expect(rig.env.sqlite.query(`SELECT remote FROM project_remotes ORDER BY remote`).all()).toEqual([{ remote: 'github.com/acme/widget' }]);
  });
});

describe('a repository left with myco member leave', () => {
  it('captures, holds and says nothing until it is joined or connected again, and the Deployment forgets it', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const key = rootKeyFor(root, mycoHome);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined' });
    await runHook('session-start', { session_id: 'sess-0', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-0'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    // It had been connected from "Needs you": leaving forgets that too, here and on the Deployment.
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify({ [key]: '' }), `mem_${TEST_MACHINE_ID}`]);
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [path.join(base, 'Repos')], 'capture.connect_roots': { [key]: '' } } }, mycoHome);
    await runMemberCli(['leave', '--root', root], { mycoHome, cwd: root, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    // The Deployment is told without waiting; give it the moment it takes.
    const told = () => (rig.env.sqlite.query(`SELECT value FROM machine_settings WHERE leaf = 'capture.connect_roots'`).get() as { value: string }).value;
    for (let i = 0; i < 100 && told() !== '{}'; i += 1) await Bun.sleep(10);
    expect(told()).toBe('{}');
    const hook = await runHook('user-prompt-submit', { session_id: 'sess-1', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, 'sess-1') }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect({ spawned, pending: listPending({ mycoHome, now: Date.now() }), notice: hook.stdout.includes('not capturing'), stderr: hook.stderr, missed: readMissingMembership(root, mycoHome) })
      .toEqual({ spawned: [], pending: [], notice: false, stderr: '', missed: null });
    // Connected again from "Needs you": captured again.
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [path.join(base, 'Repos')], 'capture.connect_roots': { [key]: '' } } }, mycoHome);
    await runHook('user-prompt-submit', { session_id: 'sess-2', hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, 'sess-2') }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(spawned).toHaveLength(1);
  });
});

describe('the pending spool', () => {
  it('discards held capture once the Deployment has answered for the TTL that its repository does not join, and refuses more past the record cap', () => {
    const root = repository(path.join(base, 'Repos'), 'widget', null);
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    const at = Date.now();
    const ctx = { agent: 'claude-code', sessionId: 'sess-p', stage: pendingSpool(repo, { login: {}, mycoHome, now: at })!.stagerFor('sess-p'), now: () => at };
    expect(appendPending(repo, 'sess-p', [sessionStartEvent(ctx, { startedAt: at, originPath: root })], undefined, { login: {}, mycoHome, now: at })).toBe('pending');
    const answered = () => recordJoinEvidence([repo.rootKey], SERVER_URL, 'answered', readDeploymentMembership(SERVER_URL, mycoHome), { mycoHome, now: at });
    answered();
    expect(expirePending(repo.rootKey, { serverUrl: SERVER_URL, mycoHome, now: at + PENDING_TTL_MS - 1 })).toBe(false);
    expect(listPending({ mycoHome, now: at + PENDING_TTL_MS - 1 })).toHaveLength(1);
    expect(listPending({ mycoHome, now: at + PENDING_TTL_MS })).toEqual([]);
    expect(fs.existsSync(pendingDir(repo.rootKey, mycoHome, SERVER_URL))).toBe(false);

    const many = Array.from({ length: PENDING_MAX_RECORDS }, () => sessionStartEvent(ctx, { startedAt: at, originPath: root }));
    expect(appendPending(repo, 'sess-p', many, undefined, { login: {}, mycoHome, now: at })).toBe('pending');
    answered();
    expect(pendingSpool(repo, { login: {}, mycoHome, now: at })).toBeNull();
  });

  it('keeps a repository\'s capture past the TTL and the cap while the Deployment cannot answer its join, and joins by itself once it can', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
    await runHook('session-start', { session_id: 'sess-h', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-h'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    let now = Date.now();
    let full = true;
    const store = async (input: string | URL | Request, init?: RequestInit) => full
      ? Response.json({ resolved: false, code: 'unavailable', reason: 'unavailable', reasonCode: 'store_size' }, { status: 503, headers: { 'retry-after': '60', 'x-myco-protocol': '1' } })
      : rig.fetch(input, init);
    const pass = () => joinPass(mycoHome, { fetch: store, now: () => now, spawn })(now + 60_000, { force: false });
    let next = (await pass() as HelperPassResult).nextLook?.();
    expect(next).toBeGreaterThan(now);
    // A pass that comes before the retry is due leaves it due.
    expect((await pass() as HelperPassResult).nextLook?.()).toBe(next);
    now += 2 * PENDING_TTL_MS;
    const ctx = { agent: 'claude-code', sessionId: 'sess-h', stage: pendingSpool(repo, { login: {}, mycoHome, now })!.stagerFor('sess-h'), now: () => now };
    const many = Array.from({ length: PENDING_MAX_RECORDS }, () => sessionStartEvent(ctx, { startedAt: now, originPath: root }));
    expect([many, many.slice(0, 1)].map(events => appendPending(repo, 'sess-h', events, undefined, { login: {}, mycoHome, now }))).toEqual(['pending', 'pending']);
    await runHook('session-start', { session_id: 'sess-h', hook_event_name: 'SessionStart', transcript_path: transcript(root, 'sess-h'), cwd: root }, { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
    expect(listPending({ mycoHome, now })).toMatchObject([{ records: PENDING_MAX_RECORDS + 3, discardAfter: null }]);
    // Another Deployment holds a session of the same folder, and nothing of it waits on this one.
    appendPending({ ...repo, serverUrl: 'https://other.invalid' }, 'sess-other', many.slice(0, 1), undefined, { login: {}, mycoHome, now });
    next = (await pass() as HelperPassResult).nextLook?.();
    expect(captureHealthChecks(mycoHome, [], now, new Set())[0]).toMatchObject({ name: 'Capture waiting', status: 'warn',
      lines: { short: expect.arrayContaining([expect.stringContaining(`1 session waits on this machine in ${root}: ${SERVER_URL} has no room left in its database. Nothing is lost`)]) } });
    // Overdue, it is started by the folder's next hook: no drain reaches a folder with no Project.
    expect(captureHealthChecks(mycoHome, [], next! + 1, new Set())[0]!.lines!.short.join('\n')).toContain('the next agent activity there starts it.');
    const status: string[] = [];
    await runMemberCli(['status', '--all'], { mycoHome, stdout: (l) => status.push(l), stderr: () => {} });
    expect(status.find((line) => line.startsWith(`not joined: ${root}`))).toContain('has no room left in its database; tried again by itself');
    full = false;
    now = next!;
    await pass();
    expect({ joined: readRegistryEntry(root, mycoHome) !== null, held: listPending({ mycoHome, now }).filter((held) => held.serverUrl === SERVER_URL), requested: requested() }).toEqual({ joined: true, held: [], requested: [] });
  });

  it('delivers what a person captured as them alone, whoever signs in between, by a hook, the join and a drain', async () => {
    const root = repository(path.join(base, 'Repos'), 'widget', 'https://github.com/acme/widget.git');
    const other = await rig.otherMachine();
    const as = new Map([[rig.token, 'first'], [other.token, 'second']]);
    const sent: string[] = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/events') {
        sent.push(`${as.get(request.headers.get('authorization')!.slice('Bearer '.length))} sent ${(await request.clone().json() as { sessionId: string }).sessionId}`);
      }
      return rig.fetch(request);
    };
    const signIn = (token: string, tokenId: string, memberId: string) =>
      writeDeploymentMembership({ serverUrl: SERVER_URL, token, tokenId, memberId, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome });
    const hook = (session: string) => runHook('session-start', { session_id: session, hook_event_name: 'SessionStart', transcript_path: transcript(root, session), cwd: root }, { helpers: 'run', fetch, helperSpawn: spawn });
    const member = async (verb: string[]) => {
      const lines: string[] = [];
      await runMemberCli(verb, { mycoHome, cwd: root, fetch, spawn, stdout: (l) => lines.push(l), stderr: () => {} });
      return lines;
    };
    await hook('of-first');
    signIn(other.token, other.tokenId, 'mem_machine_2');
    expect((await runAutoJoin(['--root', root], { mycoHome, fetch, spawn, stdout: () => {}, stderr: () => {} }))[0]).toMatchObject({ result: 'joined' });
    await hook('of-second');
    const waits = `1 session waits on this machine for another person who uses this computer to sign in to ${SERVER_URL}. Myco sends it then.`;
    expect((await member(['drain', '--all'])).some((line) => line.startsWith(waits))).toBe(true);
    const status = await member(['status', '--all']);
    expect(status.some((line) => line.startsWith(`waiting:    ${waits} Nothing is lost until `))).toBe(true);
    expect(status.join('\n')).not.toMatch(/of-first|mem_/);
    const checks = [...captureHealthChecks(mycoHome, [readRegistryEntry(root, mycoHome)!], Date.now(), new Set()), ...waitingMemberChecks(mycoHome, Date.now())];
    expect(checks.find((check) => check.name === 'Capture waiting')?.status).toBe('ok');
    expect(checks.at(-1)).toMatchObject({ status: 'info', detail: expect.stringContaining(waits) });
    expect(new Set(sent)).toEqual(new Set(['second sent of-second']));
    signIn(rig.token, rig.tokenId, `mem_${TEST_MACHINE_ID}`);
    await member(['drain', '--all']);
    expect(new Set(sent.filter((line) => line.endsWith('of-first')))).toEqual(new Set(['first sent of-first']));
    expect(waitingMemberChecks(mycoHome, Date.now())).toEqual([]);
  });
});

describe('a repository whose folder is renamed or moved', () => {
  const prompt = (root: string, sessionId: string) => runHook('user-prompt-submit', { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, sessionId) },
    { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
  const moveTo = (root: string, name: string): string => { const next = path.join(base, 'Repos', name); fs.renameSync(root, next); return next; };

  it('stays kept out, also when it is moved again, and a copy of it is another repository', async () => {
    const root = repository(path.join(base, 'Repos'), 'diary', null);
    await runMemberCli(['leave', '--root', root], { mycoHome, cwd: root, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    const journal = moveTo(root, 'journal');
    // A new clone under the old name stays out as well.
    repository(path.join(base, 'Repos'), 'diary', null);
    await prompt(journal, 'sess-1');
    await prompt(root, 'sess-1b');
    const notes = moveTo(journal, 'notes');
    await prompt(notes, 'sess-2');
    expect([requested(), listPending({ mycoHome, now: Date.now() })]).toEqual([[], []]);
    const copy = path.join(base, 'Repos', 'copy');
    fs.cpSync(notes, copy, { recursive: true });
    await prompt(copy, 'sess-3');
    expect(requested()).toEqual([copy]);
  });

  it('goes on sending to the server and the Project it was connected to, also one connected before Myco noted its folder', async () => {
    const OTHER = 'https://other.invalid';
    const root = repository(path.join(base, 'Repos'), 'home', null);
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_home', serverUrl: OTHER, token: 'T'.repeat(43), root, machineId: TEST_MACHINE_ID, joinedAt: 5, updatedAt: 5 }, { mycoHome });
    fs.rmSync(path.join(mycoHome, 'member', 'git-folders.json'));
    noteRepositoryFolders(mycoHome);
    const moved = moveTo(root, 'house');
    await prompt(moved, 'sess-1');
    expect(requested()).toEqual([]);
    expect(readRegistryEntry(moved, mycoHome)).toMatchObject({ serverUrl: OTHER, projectId: 'proj_home', joinedAt: 5 });
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
  });

  const OTHER = 'https://other.invalid';
  const connect = (root: string, projectId = 'proj_home') => writeRegistryEntry({ version: REGISTRY_VERSION, projectId, serverUrl: OTHER, token: 'T'.repeat(43), root, machineId: TEST_MACHINE_ID, joinedAt: 5, updatedAt: 5 }, { mycoHome });
  const member = async (...args: string[]): Promise<string> => {
    const lines: string[] = [], say = (line: string) => { lines.push(line); };
    const prior = process.exitCode;
    try { await runMemberCli(args, { mycoHome, cwd: base, fetch: rig.fetch, stdout: say, stderr: say }); } finally { process.exitCode = prior ?? 0; }
    return lines.join('\n');
  };
  /** Whether a hook at `root` captures nothing, asks for no join and leaves it unconnected. */
  const untouched = async (root: string, sessionId: string): Promise<boolean> => {
    await prompt(root, sessionId);
    return !requested().includes(root) && listPending({ mycoHome, now: Date.now() }).length === 0 && readRegistryEntry(root, mycoHome) === null;
  };
  const repos = (name: string) => path.join(base, 'Repos', name);

  it('is kept out whatever is decided for another repository at its old place', async () => {
    const root = repository(repos(''), 'diary', null);
    await member('leave', '--root', root);
    const journal = moveTo(root, 'journal');
    repository(repos(''), 'diary', null);
    connect(root);
    expect((await join(['--root', journal]))[0]).toMatchObject({ result: 'left' });
    expect(await untouched(journal, 'sess-1')).toBe(true);
    expect(readRegistryEntry(root, mycoHome)).toMatchObject({ projectId: 'proj_home' });
  });

  it('stays out in a folder that was kept out, and after the next move', async () => {
    const vault = repository(repos(''), 'vault', null), work = repository(repos(''), 'work', null);
    await member('leave', '--root', vault);
    connect(work);
    moveTo(vault, 'elsewhere');
    expect(await untouched(moveTo(work, 'vault'), 'sess-1')).toBe(true);
    expect(await untouched(moveTo(vault, 'cellar'), 'sess-2')).toBe(true);
  });

  it('takes its own decision along where two repositories change places', async () => {
    const swap = (one: string, two: string): void => { fs.renameSync(one, `${one}~`); fs.renameSync(two, one); fs.renameSync(`${one}~`, two); };
    const at = (root: string) => readRegistryEntry(root, mycoHome)?.projectId ?? null;
    const [diary, work, home, shed] = ['diary', 'work', 'home', 'shed'].map((name) => repository(repos(''), name, null)) as [string, string, string, string];
    await member('leave', '--root', diary);
    connect(work, 'proj_work');
    connect(home, 'proj_home');
    connect(shed, 'proj_shed');
    swap(diary, work);
    swap(home, shed);
    // The kept-out one is where the connected one was, and the other way round: the opt-out holds in both folders.
    expect(await untouched(work, 'sess-1')).toBe(true);
    expect(() => memberTranscriptRoutingKey('registry', work, mycoHome, process.env)).toThrow('kept out');
    expect(await untouched(diary, 'sess-2')).toBe(true);
    // Each goes on to its own Project, whichever an agent works in first.
    await prompt(home, 'sess-3');
    expect(at(home)).toBe('proj_shed');
    await prompt(shed, 'sess-4');
    expect([at(home), at(shed)]).toEqual(['proj_shed', 'proj_home']);
    expect(requested()).toEqual([]);
  });

  it('is noted once what was decided for it can be read again', async () => {
    const root = repository(repos(''), 'diary', null), left = path.join(mycoHome, 'member', 'auto-join', 'left');
    await member('leave', '--root', root);
    fs.rmSync(path.join(mycoHome, 'member', 'git-folders.json'));
    const mark = path.join(left, fs.readdirSync(left)[0]!), held = fs.readFileSync(mark, 'utf8');
    fs.writeFileSync(mark, '{');
    noteRepositoryFolders(mycoHome);
    fs.writeFileSync(mark, held);
    noteRepositoryFolders(mycoHome);
    expect(await untouched(moveTo(root, 'journal'), 'sess-1')).toBe(true);
  });

  it('is left where the folder it was in is left, or its server is signed out of, before it is met again', async () => {
    const home = repository(repos(''), 'home', null), shed = repository(repos(''), 'shed', null);
    connect(home);
    connect(shed, 'proj_shed');
    const house = moveTo(home, 'house'), barn = moveTo(shed, 'barn');
    await member('leave', '--root', home);
    expect(await untouched(house, 'sess-1')).toBe(true);
    expect(await logout([OTHER], { mycoHome, cwd: base, fetch: rig.fetch, stdout: () => {}, stderr: () => {} })).toBe(true);
    expect(readDeploymentMembership(OTHER, mycoHome)).toBeNull();
    writeDeploymentMembership({ serverUrl: OTHER, token: 'U'.repeat(43), machineId: TEST_MACHINE_ID, joinedAt: 6, updatedAt: 6 }, { mycoHome });
    expect(await untouched(barn, 'sess-2')).toBe(true);
  });

  it('is kept out where it was left before Myco noted any folder, and where its git folder is elsewhere', async () => {
    const root = repository(repos(''), 'diary', null), apart = repos('apart');
    execFileSync('git', ['init', '-q', '--separate-git-dir', path.join(base, 'apart.git'), apart]);
    for (const one of [root, apart]) await member('leave', '--root', one);
    fs.rmSync(path.join(mycoHome, 'member', 'git-folders.json'));
    // Any work after the update notes them.
    await prompt(repository(repos(''), 'other', null), 'sess-0');
    const captured = listPending({ mycoHome, now: Date.now() }).length;
    for (const [one, name] of [[root, 'journal'], [apart, 'aside']] as const) {
      const moved = moveTo(one, name);
      await prompt(moved, `sess-${name}`);
      expect([requested().includes(moved), listPending({ mycoHome, now: Date.now() }).length]).toEqual([false, captured]);
    }
  });

  it('does not hold up a hook while a sign-in refresh has the connections', async () => {
    const root = repository(repos(''), 'diary', null);
    await member('leave', '--root', root);
    fs.rmSync(path.join(mycoHome, 'member', 'git-folders.json'));
    const refresh = acquireRegistryLock(mycoHome);
    if (!refresh.acquired) throw new Error('the registry is not free');
    // It would wait here for good: this process holds what it would wait for.
    try { noteRepositoryFolders(mycoHome); } finally { refresh.lock.release(); }
    noteRepositoryFolders(mycoHome);
    expect(await prompt(moveTo(root, 'journal'), 'sess-1').then(() => listPending({ mycoHome, now: Date.now() }).length)).toBe(0);
  });

  it('is not given what was held for the repository that was at its new place', async () => {
    const work = repository(repos(''), 'work', null), diary = repository(repos(''), 'diary', null);
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: TEST_PROJECT_ID, serverUrl: SERVER_URL, token: rig.token, tokenId: rig.tokenId, memberId: `mem_${TEST_MACHINE_ID}`, root: work, machineId: TEST_MACHINE_ID, joinedAt: 5, updatedAt: 5 }, { mycoHome });
    await prompt(diary, 'sess-diary');
    expect(listPending({ mycoHome, now: Date.now() })).toHaveLength(1);
    moveTo(diary, 'elsewhere');
    await prompt(moveTo(work, 'diary'), 'sess-work');
    expect(readRegistryEntry(diary, mycoHome)).toMatchObject({ projectId: TEST_PROJECT_ID });
    await join(['--root', diary]);
    expect(listPending({ mycoHome, now: Date.now() })).toMatchObject([{ root: diary, sessions: 1 }]);
    expect(rig.env.sqlite.query(`SELECT session_id FROM events WHERE session_id = 'sess-diary'`).all()).toEqual([]);
    // Nothing can ask about it any more, so it ends as other held capture does.
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 10_000, { force: false });
    const [held] = listPending({ mycoHome, now: Date.now() });
    expect(held!.discardAfter).toBeGreaterThan(Date.now());
    expect(listPending({ mycoHome, now: held!.discardAfter! })).toEqual([]);
  });

  it('is captured while something else has the connections, and one kept out is not', async () => {
    const home = repository(repos(''), 'home', null), diary = repository(repos(''), 'diary', null);
    connect(home);
    await member('leave', '--root', diary);
    const house = moveTo(home, 'house'), journal = moveTo(diary, 'journal');
    const refresh = acquireRegistryLock(mycoHome);
    if (!refresh.acquired) throw new Error('the registry is not free');
    try {
      expect(resolveCredential('registry', { cwd: house, mycoHome })).toMatchObject({ serverUrl: OTHER, projectId: 'proj_home', root: house });
      expect(resolveCredential('registry', { cwd: journal, mycoHome })).toBeNull();
    } finally { refresh.lock.release(); }
    expect(await untouched(journal, 'sess-1')).toBe(true);
  });

  it('is not connected by the answer to a join asked for the repository that was there before', async () => {
    const work = repository(repos(''), 'work', 'https://github.com/acme/work.git'), diary = repository(repos(''), 'diary', null);
    await member('leave', '--root', diary);
    const direct = rig.fetch;
    let swapped = false;
    rig = { ...rig, fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const answer = await direct(input, init);
      if (!swapped && String(input instanceof Request ? input.url : input).includes('resolve')) { swapped = true; moveTo(work, 'elsewhere'); moveTo(diary, 'work'); }
      return answer;
    }) as typeof rig.fetch };
    await join(['--root', work]);
    expect(swapped).toBe(true);
    expect(readRegistryEntry(work, mycoHome)).toBeNull();
    expect(await untouched(work, 'sess-1')).toBe(true);
  });

  it('is kept out where it was left by a release that noted no folder', async () => {
    const root = repository(repos(''), 'diary', null), record = path.join(mycoHome, 'member', 'git-folders.json');
    connect(root);
    connect(repository(repos(''), 'other', null));
    const noted = fs.readFileSync(record, 'utf8');
    await member('leave', '--root', root);
    fs.writeFileSync(record, noted);
    expect(await untouched(moveTo(root, 'journal'), 'sess-1')).toBe(true);
  });

  it('is neither captured, joined nor left while what was decided for it cannot be read', async () => {
    const root = repository(repos(''), 'diary', null), record = path.join(mycoHome, 'member', 'git-folders.json');
    await member('leave', '--root', root);
    const journal = moveTo(root, 'journal');
    const other = repository(repos(''), 'other', null);
    connect(other);
    const held = fs.readFileSync(record, 'utf8');
    fs.writeFileSync(record, '{');
    expect(await untouched(journal, 'sess-1')).toBe(true);
    const told = recordingFetch(rig.fetch);
    rig = { ...rig, fetch: told.fetch };
    for (const verb of ['join', 'leave']) expect(await member(verb, '--root', journal)).toContain(record);
    expect(await member('join', OTHER, '--new', '--root', journal)).toContain(record);
    expect(() => memberTranscriptRoutingKey('registry', journal, mycoHome, process.env)).toThrow(record);
    // Nor can another one be left, or connected elsewhere: the record would still hold what was decided before.
    expect(() => connect(other, 'proj_new')).toThrow(record);
    connect(other);
    expect(await member('leave', '--root', other)).toContain(record);
    expect(await logout([OTHER], { mycoHome, cwd: base, fetch: rig.fetch, stdout: () => {}, stderr: () => {} }).catch(() => false)).toBe(false);
    // Refused before any server was told: the sign-in still works.
    expect(told.requests).toEqual([]);
    expect(readRegistryEntry(other, mycoHome)).toMatchObject({ projectId: 'proj_home' });
    expect(fs.readFileSync(record, 'utf8')).toBe('{');
    fs.writeFileSync(record, held);
    expect(await untouched(journal, 'sess-2')).toBe(true);
  });
});

describe('another repository in the folder of a connected one', () => {
  const prompt = (root: string, sessionId: string) => runHook('user-prompt-submit', { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd: root, transcript_path: transcript(root, sessionId) },
    { helpers: 'run', fetch: rig.fetch, helperSpawn: spawn });
  const repos = () => path.join(base, 'Repos');
  const connect = (root: string) => writeRegistryEntry({ version: REGISTRY_VERSION, projectId: TEST_PROJECT_ID, serverUrl: SERVER_URL, token: rig.token, tokenId: rig.tokenId, memberId: `mem_${TEST_MACHINE_ID}`, root, machineId: TEST_MACHINE_ID, joinedAt: 5, updatedAt: 5 }, { mycoHome });
  /** A connected repository deleted, and one made in its folder. */
  const replace = (remote: string | null, next: string | null): string => {
    const root = repository(repos(), 'work', remote);
    connect(root);
    fs.rmSync(root, { recursive: true });
    return repository(repos(), 'work', next);
  };
  const project = (root: string) => readRegistryEntry(root, mycoHome)?.projectId ?? null;
  const sentTo = (sessionId: string) => (rig.env.sqlite.query('SELECT DISTINCT project_id FROM events WHERE session_id = ?').all(sessionId) as Array<{ project_id: string }>).map((row) => row.project_id);

  it('sends nothing to its Project, also where a person had chosen it under "Needs you"', async () => {
    const root = replace('https://github.com/acme/work.git', 'https://github.com/me/diary.git'), key = rootKeyFor(root, mycoHome), choice = { [key]: TEST_PROJECT_ID };
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify(choice), `mem_${TEST_MACHINE_ID}`]);
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [repos()], 'capture.connect_roots': choice } }, mycoHome);
    await prompt(root, 'sess-new');
    expect([project(root), requested(), sentTo('sess-new')]).toEqual([null, [root], []]);
    expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined', moved: 1 });
    expect(project(root)).not.toBe(TEST_PROJECT_ID);
    expect(sentTo('sess-new')).toEqual([project(root)!]);
  });

  it('sends nothing to its Project where that one was moved and is met first', async () => {
    for (const [name, remote, kept] of [['diary', 'https://github.com/me/diary.git', false], ['clone', 'https://github.com/acme/work.git', true]] as const) {
      const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), away = path.join(repos(), `work-${name}`);
      connect(root);
      fs.renameSync(root, away);
      repository(repos(), 'work', remote);
      await prompt(away, `sess-away-${name}`);
      await prompt(root, `sess-${name}`);
      expect([project(away), project(root), sentTo(`sess-${name}`)]).toEqual([TEST_PROJECT_ID, kept ? TEST_PROJECT_ID : null, kept ? [TEST_PROJECT_ID] : []]);
      fs.rmSync(root, { recursive: true });
      disconnectRootBindings(root, mycoHome);
    }
  });

  it('gets nothing of one that was moved on before it was made, nor does the one after it', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), away = path.join(repos(), 'away'), choice = { [rootKeyFor(root, mycoHome)]: TEST_PROJECT_ID };
    connect(root);
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, 1, ?)`, [TEST_MACHINE_ID, JSON.stringify(choice), `mem_${TEST_MACHINE_ID}`]);
    cacheMachineSettings(SERVER_URL, { leaves: { 'capture.auto_join_roots': [repos()], 'capture.connect_roots': choice } }, mycoHome);
    fs.renameSync(root, away);
    await prompt(away, 'sess-away');
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-diary');
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/letters.git');
    await prompt(root, 'sess-letters');
    await join(['--root', root]);
    expect([project(away), project(root) === TEST_PROJECT_ID, sentTo('sess-letters'), sentTo('sess-diary')]).toEqual([TEST_PROJECT_ID, false, [project(root)!], []]);
  });

  it.each([['another repository', 'https://github.com/me/diary.git', []], ['one without a remote', null, []], ['a new clone of it', 'https://github.com/acme/work.git', ['sess-old']]] as const)(
    'gives %s only its own of what is held for one that never joined', async (_next, remote, also) => {
      const root = repository(repos(), 'work', 'https://github.com/acme/work.git');
      await prompt(root, 'sess-old');
      expect(project(root)).toBeNull();
      fs.rmSync(root, { recursive: true });
      repository(repos(), 'work', remote);
      await prompt(root, 'sess-new');
      if (remote === null) connect(root);
      await join(['--root', root]);
      await prompt(root, 'sess-new');
      expect(project(root)).not.toBeNull();
      expect([sentTo('sess-new'), sentTo('sess-old')]).toEqual([[project(root)!], also.map(() => project(root)!)]);
    });

  it.each(['has no remote', 'names it where Myco does not read'])('gives one that %s nothing that is held for the one before it, whoever is there next', async (which) => {
    const reads = which === 'has no remote', root = repository(repos(), 'work', reads ? null : 'https://github.com/me/secret.git');
    await prompt(root, 'sess-old');
    fs.renameSync(root, path.join(base, 'aside'));
    repository(repos(), 'work', reads ? null : 'https://github.com/acme/work.git');
    if (!reads) execFileSync('git', ['config', 'include.path', 'extra'], { cwd: root });
    await prompt(root, 'sess-new');
    if (reads) execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/work.git'], { cwd: root });
    await join(['--root', root]);
    expect([sentTo('sess-new'), sentTo('sess-old')]).toEqual([[project(root)!], []]);
  });

  it('holds apart what is done in it while the connections are in use', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git');
    await prompt(root, 'sess-old');
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    const lease = acquireRegistryLock(mycoHome);
    if (!lease.acquired) throw new Error('the connections are in use already');
    try { await prompt(root, 'sess-new'); } finally { lease.lock.release(); }
    await join(['--root', root]);
    expect([sentTo('sess-new'), sentTo('sess-old')]).toEqual([[project(root)!], []]);
  });

  it('goes on being held where what is kept beside it cannot be read', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), states = path.join(mycoHome, 'member', 'auto-join', 'states');
    fs.mkdirSync(path.dirname(states), { recursive: true });
    fs.rmSync(states, { recursive: true, force: true });
    fs.writeFileSync(states, '');
    await prompt(root, 'sess-old');
    expect(listPending({ mycoHome, now: Date.now() })).toMatchObject([{ sessions: 1 }]);
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-new');
    fs.rmSync(states);
    await prompt(root, 'sess-new');
    await join(['--root', root]);
    expect([sentTo('sess-new'), sentTo('sess-old')]).toEqual([[project(root)!], []]);
  });

  it('sends nothing that is held for one that is left where it was moved to, also with a new clone of it connected in its place', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), away = path.join(repos(), 'away');
    await prompt(root, 'sess-old');
    fs.renameSync(root, away);
    await runMemberCli(['leave', '--root', away], { mycoHome, cwd: base, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    connect(repository(repos(), 'work', 'https://github.com/acme/work.git'));
    await prompt(root, 'sess-new');
    expect([sentTo('sess-new'), sentTo('sess-old')]).toEqual([[TEST_PROJECT_ID], []]);
  });

  it('sends to its Project nothing that is held for the one before it, also once a third one is there', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git');
    await prompt(root, 'sess-old');
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    connect(root);
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/letters.git');
    await prompt(root, 'sess-third');
    await join(['--root', root]);
    const spools = fs.readdirSync(path.join(mycoHome, 'member', 'spool'), { recursive: true }).filter((file) => String(file).includes('sess-old'));
    expect([sentTo('sess-third'), sentTo('sess-old'), spools]).toEqual([[project(root)!], [], []]);
  });

  it('gives one that is connected before any work in it nothing that is held for the one before it', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git');
    await prompt(root, 'sess-old');
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    connect(root);
    await prompt(root, 'sess-new');
    expect([project(root), sentTo('sess-new'), sentTo('sess-old')]).toEqual([TEST_PROJECT_ID, [TEST_PROJECT_ID], []]);
  });

  it.each(['is there', 'is gone again'])('gives one that is connected and %s nothing of a hook that began in the one before it', async (which) => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git');
    const hold = autoJoinHold({ root, hookName: 'stop', agent: 'claude-code', sessionId: 'sess-late', mycoHome, now: Date.now(), later: () => {}, spawn });
    if (hold === null || hold === 'left' || hold.spool === null) throw new Error('the repository held nothing');
    const event = sessionStartEvent({ agent: 'claude-code', sessionId: 'sess-late', stage: hold.spool.stagerFor('sess-late') }, { startedAt: Date.now(), originPath: root });
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    connect(root);
    if (which === 'is gone again') fs.renameSync(root, path.join(base, 'aside'));
    appendPending(hold.repo, 'sess-late', [event], undefined, { mycoHome, now: Date.now(), login: { memberId: `mem_${TEST_MACHINE_ID}` } });
    if (which === 'is gone again') fs.renameSync(path.join(base, 'aside'), root);
    await prompt(root, 'sess-own');
    expect([sentTo('sess-own'), sentTo('sess-late')]).toEqual([[TEST_PROJECT_ID], []]);
    expect(listPending({ mycoHome, now: Date.now() })).toMatchObject([{ sessions: 1 }]);
  });

  it('sends nothing to its Project where that one was moved to a folder that is kept out', async () => {
    const vault = repository(repos(), 'vault', null), root = repository(repos(), 'work', 'https://github.com/acme/work.git');
    connect(root);
    markLeft(rootKeyFor(vault, mycoHome), mycoHome, Date.now(), { explicitJoinOnly: true, repository: { root: vault } });
    fs.rmSync(vault, { recursive: true });
    fs.renameSync(root, vault);
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(vault, 'sess-vault');
    await prompt(root, 'sess-new');
    expect([project(vault), project(root), sentTo('sess-vault'), sentTo('sess-new')]).toEqual([null, null, [], []]);
  });

  it('sends nothing to its Project before it is a repository, and git taken out of a folder ends nothing', async () => {
    // Away from this checkout, which a folder without git in it would be taken for a part of.
    const root = repository(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-auto-join-away-')), 'work', 'https://github.com/acme/work.git');
    connect(root);
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    await prompt(root, 'sess-same');
    expect(project(root)).toBe(TEST_PROJECT_ID);
    fs.rmSync(root, { recursive: true });
    fs.mkdirSync(root);
    await prompt(root, 'sess-new');
    expect([project(root), sentTo('sess-new')]).toEqual([null, []]);
  });

  it('shares nothing it holds with the next one there, also where that is the first one again', async () => {
    const first = repository(repos(), 'work', 'https://github.com/acme/work.git'), away = path.join(repos(), 'away');
    connect(first);
    fs.renameSync(first, away);
    const root = repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-diary');
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/letters.git');
    await prompt(root, 'sess-letters');
    await join(['--root', root]);
    expect([sentTo('sess-diary'), sentTo('sess-letters')]).toEqual([[], [project(root)!]]);
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/notes.git');
    await prompt(root, 'sess-notes');
    fs.rmSync(root, { recursive: true });
    fs.renameSync(away, first);
    await prompt(root, 'sess-first');
    await join(['--root', root]);
    expect([project(root), sentTo('sess-first'), sentTo('sess-diary'), sentTo('sess-notes')]).toEqual([TEST_PROJECT_ID, [TEST_PROJECT_ID], [], []]);
  });

  it('sends nothing to the Project of another folder it is moved into before it joins, nor to the next one in its own', async () => {
    const first = repository(repos(), 'work', 'https://github.com/acme/work.git'), away = path.join(repos(), 'away');
    connect(first);
    fs.renameSync(first, away);
    await prompt(away, 'sess-away');
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    const other = repository(repos(), 'other', 'https://github.com/acme/other.git');
    await prompt(first, 'sess-held');
    connect(other);
    fs.rmSync(other, { recursive: true });
    fs.renameSync(first, other);
    await prompt(other, 'sess-moved');
    expect([project(other), sentTo('sess-moved')]).toEqual([null, []]);
    repository(repos(), 'work', 'https://github.com/me/letters.git');
    await prompt(first, 'sess-letters');
    await join(['--root', first]);
    expect([sentTo('sess-letters'), sentTo('sess-held')]).toEqual([[project(first)!], []]);
  });

  it('delivers what it held where its remote is renamed and it is cloned again before it joins', async () => {
    const root = replace('https://github.com/acme/work.git', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-held');
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/me/journal.git'], { cwd: root });
    await prompt(root, 'sess-renamed');
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/journal.git');
    await prompt(root, 'sess-cloned');
    await join(['--root', root]);
    expect(['sess-held', 'sess-renamed', 'sess-cloned'].map(sentTo)).toEqual(Array(3).fill([project(root)!]));
  });

  it('keeps what it holds where its remote is renamed before the one that was moved away is met', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), away = path.join(repos(), 'away');
    connect(root);
    fs.renameSync(root, away);
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-held');
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/me/journal.git'], { cwd: root });
    await prompt(away, 'sess-away');
    await prompt(root, 'sess-renamed');
    await join(['--root', root]);
    expect(['sess-away', 'sess-held', 'sess-renamed'].map(sentTo)).toEqual([[TEST_PROJECT_ID], [project(root)!], [project(root)!]]);
  });

  it('is left alone, without the one that was moved away before', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), aside = path.join(base, 'aside');
    connect(root);
    fs.renameSync(root, aside);
    connect(repository(repos(), 'work', 'https://github.com/me/diary.git'));
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    await runMemberCli(['leave', '--root', root], { mycoHome, cwd: base, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
    repository(repos(), 'work', 'https://github.com/me/letters.git');
    fs.renameSync(aside, path.join(repos(), 'back'));
    await prompt(path.join(repos(), 'back'), 'sess-back');
    expect(project(path.join(repos(), 'back'))).toBe(TEST_PROJECT_ID);
  });

  it('keeps apart what three of them hold that take turns in one folder, wherever each one joins', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), aside = path.join(base, 'Aside'), other = path.join(repos(), 'other');
    connect(root);
    fs.mkdirSync(aside);
    fs.renameSync(root, path.join(repos(), 'away'));
    await prompt(path.join(repos(), 'away'), 'sess-away');
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-diary');
    fs.renameSync(root, path.join(aside, 'diary'));
    repository(repos(), 'work', 'https://github.com/me/letters.git');
    await prompt(root, 'sess-letters');
    // The one that was put aside is met elsewhere, and joins there.
    fs.renameSync(path.join(aside, 'diary'), other);
    await prompt(other, 'sess-other');
    await join(['--root', other]);
    await join(['--root', root]);
    expect(sentTo('sess-letters')).toEqual([project(root)!]);
    // Back in its first folder, with the third one connected there meanwhile.
    fs.renameSync(root, path.join(aside, 'letters'));
    repository(repos(), 'work', 'https://github.com/me/notes.git');
    await prompt(root, 'sess-notes');
    fs.renameSync(root, path.join(aside, 'notes'));
    fs.renameSync(path.join(aside, 'letters'), root);
    await prompt(root, 'sess-letters-2');
    fs.renameSync(root, path.join(aside, 'letters'));
    fs.renameSync(path.join(aside, 'notes'), root);
    await prompt(root, 'sess-notes-2');
    expect([sentTo('sess-diary'), sentTo('sess-other'), sentTo('sess-letters-2'), sentTo('sess-notes'), sentTo('sess-notes-2')])
      .toEqual([[], [project(other)!], sentTo('sess-letters'), [], []]);
  });

  it.each([['was deleted', false], ['was moved', true]] as const)('is not connected when the Project of the one before, which %s, is there again', async (_, moved) => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), away = path.join(repos(), 'away');
    connect(root);
    markLeft(rootKeyFor(root, mycoHome), mycoHome, Date.now(), { explicitJoinOnly: true, projectGone: true, repository: { root, serverUrl: SERVER_URL, projectId: TEST_PROJECT_ID } });
    disconnectRootBindings(root, mycoHome);
    if (moved) fs.renameSync(root, away); else fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    if (moved) await prompt(away, 'sess-away');
    await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 10_000, { force: false });
    expect([project(root), project(away)]).toEqual([null, moved ? TEST_PROJECT_ID : null]);
    await prompt(root, 'sess-new');
    await join(['--root', root]);
    expect([project(root) === TEST_PROJECT_ID, sentTo('sess-new')]).toEqual([false, [project(root)!]]);
  });

  it('is told apart by its remote, and a new clone of the same one goes on as before', async () => {
    const cases: Array<[string | null, string | null, boolean]> = [
      ['https://github.com/acme/work.git', 'git@github.com:Acme/work', true],
      ['https://github.com/acme/work.git', 'work-account:acme/work.git', true],
      ['https://github.com/acme/work.git', 'https://github.com/me/work.git', false],
      ['https://git.example.com/acme/Work.git', 'https://git.example.com/acme/work.git', false],
      ['C:\\repos\\team\\work', 'C:\\repos\\private\\work', false],
      ['https://git.example.com/team/work;shared.git', 'https://git.example.com/team/work;private.git', false],
      ['https://github.com/acme/work.git', 'file:///srv/work.git', false],
      ['file:///srv/acme/work.git', 'file:///srv/me/work.git', false],
      ['https://dev.azure.com/org/proj/_git/repo', 'git@ssh.dev.azure.com:v3/org/proj/repo', true],
      ['https://git.example.com/scm/team/work.git', 'https://git.example.com/team/work.git', false],
      ['https://github.com/acme/work.git', null, false],
      [null, 'https://github.com/acme/work.git', false],
      // Nothing tells these two apart.
      [null, null, true],
    ];
    for (const [before, after, kept] of cases) {
      const root = replace(before, after);
      await prompt(root, 'sess');
      expect(project(root), `${before} then ${after}`).toBe(kept ? TEST_PROJECT_ID : null);
      fs.rmSync(root, { recursive: true });
    }
    // Without an `origin`, the one a join goes by: the first by name.
    const team = replace('https://github.com/acme/work.git', null);
    for (const [name, url] of [['z-mine', 'https://github.com/acme/work.git'], ['a-other', 'https://github.com/me/work.git']] as const) execFileSync('git', ['remote', 'add', name, url], { cwd: team });
    await prompt(team, 'sess');
    expect(project(team)).toBeNull();
    fs.rmSync(team, { recursive: true });
    // Git reads this older way to write a remote too.
    const root = replace(null, null), config = path.join(root, '.git', 'config');
    fs.appendFileSync(config, '[remote.origin]\n\turl = https://github.com/me/work.git\n');
    expect(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim()).toBe('https://github.com/me/work.git');
    await prompt(root, 'sess');
    expect(project(root)).toBeNull();
  });

  it('is known by the remote the repository had last, and stays connected where Myco never noted one', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), notes = path.join(mycoHome, 'member', 'git-folders.json');
    connect(root);
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/acme/renamed.git'], { cwd: root });
    await prompt(root, 'sess-1');
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/acme/renamed.git');
    await prompt(root, 'sess-2');
    expect(project(root)).toBe(TEST_PROJECT_ID);
    // As noted by an earlier release.
    fs.writeFileSync(notes, fs.readFileSync(notes, 'utf8').replaceAll(/,"remote":"[^"]*"/g, ''));
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-3');
    expect(project(root)).toBe(TEST_PROJECT_ID);
  });

  it('sends nothing to its Project where that one was noted by a release that did not note its remote', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), notes = path.join(mycoHome, 'member', 'git-folders.json');
    connect(root);
    const { folders } = JSON.parse(fs.readFileSync(notes, 'utf8')) as { folders: Record<string, Record<string, unknown>> };
    for (const one of Object.values(folders)) { delete one.remote; delete one.within; }
    fs.writeFileSync(notes, JSON.stringify({ earlier: true, folders }));
    noteRepositoryFolders(mycoHome);
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-new');
    expect([project(root), sentTo('sess-new')]).toEqual([null, []]);
  });

  it('is not captured for the one before while something else has the connections', async () => {
    const root = replace('https://github.com/acme/work.git', 'https://github.com/me/diary.git'), refresh = acquireRegistryLock(mycoHome);
    if (!refresh.acquired) throw new Error('the registry is not free');
    try { expect(resolveCredential('registry', { cwd: root, mycoHome })).toBeNull(); } finally { refresh.lock.release(); }
    await prompt(root, 'sess-new');
    expect([project(root), requested(), sentTo('sess-new')]).toEqual([null, [root], []]);
  });

  it('leaves the connection to the repository that was moved out of it', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git');
    connect(root);
    const moved = path.join(repos(), 'work-old');
    fs.renameSync(root, moved);
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-new');
    await prompt(moved, 'sess-old');
    expect([project(root), project(moved)]).toEqual([null, TEST_PROJECT_ID]);
  });

  it('takes the connection of the one before no further once that one is back', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git'), aside = path.join(repos(), 'aside');
    connect(root);
    await prompt(root, 'sess-1');
    fs.renameSync(root, aside);
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-2');
    await join(['--root', root]);
    const diary = project(root)!;
    fs.rmSync(root, { recursive: true });
    // Nothing ran in it while it was away.
    fs.renameSync(aside, root);
    await prompt(root, 'sess-3');
    expect([project(root), sentTo('sess-2')]).toEqual([TEST_PROJECT_ID, [diary]]);
  });

  it('is held and sent on its own where something of the one before is still held', async () => {
    for (const elsewhere of [false, true]) {
      const name = `work-${elsewhere}`, root = repository(repos(), name, 'https://github.com/acme/work.git');
      await prompt(root, `sess-old-${elsewhere}`);
      // A join that stopped before it moved what was held, or one by hand to another server.
      if (elsewhere) writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_home', serverUrl: 'https://other.invalid', token: 'T'.repeat(43), root, machineId: TEST_MACHINE_ID, joinedAt: 5, updatedAt: 5 }, { mycoHome });
      else connect(root);
      fs.rmSync(root, { recursive: true });
      repository(repos(), name, `https://github.com/me/diary-${elsewhere}.git`);
      await prompt(root, `sess-new-${elsewhere}`);
      expect((await join(['--root', root]))[0]).toMatchObject({ result: 'joined', moved: 1 });
      expect(sentTo(`sess-new-${elsewhere}`)).toEqual([project(root)!]);
      expect(sentTo(`sess-old-${elsewhere}`)).not.toContain(project(root)!);
      // Nothing can be asked about what is left of the one before, so it ends as the capture of a folder that is gone.
      await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 20_000, { force: false });
      expect(listPending({ mycoHome, now: Date.now() }).map((one) => one.discardAfter !== null)).toEqual(elsewhere ? [true] : []);
    }
  });

  it('leaves the helper nothing to ask about the one before, also where this one does not join', async () => {
    const root = repository(repos(), 'work', 'https://github.com/acme/work.git');
    await prompt(root, 'sess-old');
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_home', serverUrl: 'https://other.invalid', token: 'T'.repeat(43), root, machineId: TEST_MACHINE_ID, joinedAt: 5, updatedAt: 5 }, { mycoHome });
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    captureFolders([path.join(base, 'Elsewhere')]);
    await prompt(root, 'sess-new');
    const pass = await joinPass(mycoHome, { fetch: rig.fetch, spawn })(Date.now() + 20_000, { force: false }) as { nextLook: () => number | undefined };
    expect([listPending({ mycoHome, now: Date.now() }).map((one) => one.discardAfter !== null), pass.nextLook()]).toEqual([[true, true], undefined]);
  });

  it('leaves its past sessions to nobody where a connected one is moved into its folder, cloned again or not', async () => {
    const shed = repository(repos(), 'shed', null), work = repository(repos(), 'work', 'https://github.com/acme/work.git'), store = fs.mkdtempSync(path.join(temporary, 'store-'));
    fs.writeFileSync(path.join(store, 'before.jsonl'), `${JSON.stringify({ type: 'user', cwd: shed, sessionId: 'before', message: { role: 'user', content: 'before' } })}\n`);
    connect(work);
    await Bun.sleep(5);
    fs.rmSync(shed, { recursive: true });
    fs.renameSync(work, shed);
    await prompt(shed, 'sess-moved');
    const found = () => collectCandidates(['claude-code'], [shed], TEST_MACHINE_ID, mycoHome, Date.now() + 86_400_000,
      { discovery: () => ({ roots: [store], patterns: ['{sessionId}.jsonl'], sessionIdPattern: '[a-z]+', transcriptCwdPath: 'cwd', retention: 'harness' as const }) }).candidates.length;
    expect([project(shed), found()]).toEqual([TEST_PROJECT_ID, 0]);
    fs.rmSync(path.join(shed, '.git'), { recursive: true });
    expect(found()).toBe(0);
    fs.rmSync(shed, { recursive: true });
    repository(repos(), 'shed', 'https://github.com/acme/work.git');
    expect(found()).toBe(0);
    await prompt(shed, 'sess-cloned');
    expect([project(shed), found()]).toEqual([TEST_PROJECT_ID, 0]);
  });

  it.each([['was deleted', false], ['was moved and used there first', true]] as const)('is never given the past sessions of the one before, which %s', async (_, moved) => {
    const root = path.join(repos(), 'work'), away = path.join(repos(), 'away');
    connect(repository(repos(), 'work', 'https://github.com/acme/work.git'));
    const store = fs.mkdtempSync(path.join(temporary, 'store-'));
    const past = (name: string, at: number): void => {
      const file = path.join(store, `${name}.jsonl`);
      fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: root, sessionId: name, message: { role: 'user', content: name } })}\n`);
      fs.utimesSync(file, at / 1000, at / 1000);
    };
    const now = Date.now(), discovery = () => ({ roots: [store], patterns: ['{sessionId}.jsonl'], sessionIdPattern: '[a-z]+', transcriptCwdPath: 'cwd', retention: 'harness' as const });
    past('before', now - 86_400_000);
    past('resumed', now + 60_000);
    // Begun before the folder is met again; not every disk lets a test say so.
    // The one before was there for longer than an instant after its last conversation began.
    await Bun.sleep(5);
    if (moved) { fs.renameSync(root, away); await prompt(away, 'sess-away'); } else fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    // Asked for before any hook met the new repository.
    await runImport({ serverUrl: SERVER_URL }, { fetch: rig.fetch, cwd: root, mycoHome, machineId: TEST_MACHINE_ID, discovery });
    expect([project(root), sentTo('before')]).toEqual([null, []]);
    await prompt(root, 'sess-new');
    past('after', now + 60_000);
    // A conversation begun with the one before still tells of it, whenever it goes on.
    past('resumed', now + 60_000);
    await join(['--root', root]);
    const found = () => collectCandidates(['claude-code'], [root], TEST_MACHINE_ID, mycoHome, now + 86_400_000, { discovery }).candidates.map((one) => path.basename(one.filePath, '.jsonl'));
    expect(found()).toEqual(['after']);
    fs.rmSync(root, { recursive: true });
    repository(repos(), 'work', 'https://github.com/me/diary.git');
    await prompt(root, 'sess-newer');
    expect([project(root) === null, found()]).toEqual([false, ['after']]);
    // Nor while the folder has no repository.
    fs.rmSync(root, { recursive: true });
    expect(found()).toEqual(['after']);
  });
});
